import * as vscode from 'vscode';
import { FileData, InheritanceStore } from './inheritanceStore';
import { parsePython } from './pythonParser';
import { LocalResolver, LocalResolution } from './localResolver';
import { InheritanceView } from './inheritanceView';
import { SemanticResolution } from './semanticResolution';
import { DocumentAnalysis } from './documentAnalysis';
import { getConfiguration, eligibleFiles } from './workspaceFiles';
import { limitConcurrency } from './concurrency';
import { createWorkspaceScan } from './workspaceScan';

/**
 * Создаёт координатор индекса на время активации с подписками и обработкой сохранений,
 * черновиков и файловых событий. Координатор также запускает полное сканирование.
 */
export function createWorkspaceIndex(context: vscode.ExtensionContext, store: InheritanceStore, outputChannel: vscode.LogOutputChannel, codeLensProvider: InheritanceView) {
  const analysis = new DocumentAnalysis();
  const { revision, openDocument } = analysis;
  const analyzeFile = analysis.analyzeFile.bind(analysis);
  let eligibleWorkspaceFiles: Set<string> | undefined;
  const localResolver = new LocalResolver(vscode.workspace.workspaceFolders || []);
  const previews = new Map<string, NodeJS.Timeout>();
  const deferredWatch = new Set<string>();
  const epochs = new Map<string, number>();
  /** Увеличивает поколение файловых событий для URI. */
  const bump = (key: string) => epochs.set(key, (epochs.get(key) || 0) + 1);
  /** Возвращает поколение файловых событий для URI или ноль. */
  const epoch = (key: string) => epochs.get(key) || 0;
  /** Обновляет очередь неразрешённых базовых классов файла для его ревизии. */
  const indexPending = (uri: string, data: FileData) => semantic.indexFile(uri, data, analysis.dataRevision(data));
  /** Обновляет очередь базовых классов по сохранённым данным затронутых файлов. */
  function refreshPending(uris: Iterable<string>) {
    for (const uri of uris) {
      const data = store.getSaved(vscode.Uri.parse(uri));
      if (data) indexPending(uri, data); else semantic.removeFile(uri);
    }
  }
  /** При необходимости анализирует файл и обновляет декорации редактора из индекса. */
  const updateDecorations = async (editor: vscode.TextEditor) => {
    if (editor.document.languageId !== 'python') return;
    if (!store.get(editor.document.uri)) {
      outputChannel.debug(`No cache for ${editor.document.uri.toString()}, triggering fast indexing...`);
      const data = await analyzeFile(editor.document.uri);
      if (data && !store.get(editor.document.uri) && !commitAnalysis(editor.document.uri, data)) return;
    }
    codeLensProvider.render(editor);
  };
  /** Сохраняет индекс и записывает ошибку сохранения в журнал. */
  async function flushChanges() {
    try { await store.save(); }
    catch (error) { outputChannel.error(`Failed to save inheritance cache: ${error}`); }
  }
  /** Отмечает изменённые локальные связи и обновляет очередь семантического разрешения. */
  function recordLocal(result: LocalResolution) {
    for (const uri of result.changedUris) store.changed(uri);
    refreshPending(result.affectedUris);
  }
  context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(event => {
    if (event.document.languageId !== 'python') return;
    const doc = event.document, key = doc.uri.toString();
    if (!doc.isDirty) {
      const timer = previews.get(key); if (timer) clearTimeout(timer); previews.delete(key);
      if (store.clearPreview(doc.uri)) {
        codeLensProvider.refresh();
        for (const editor of vscode.window.visibleTextEditors) if (editor.document === doc) void updateDecorations(editor);
      }
    }
    if (event.contentChanges.length === 0) return;
    analysis.markChanged(doc.uri);
    const old = previews.get(key); if (old) clearTimeout(old);
    if (getConfiguration().get<string>('indexingStrategy', 'onSave') !== 'onType') return;
    const version = revision(doc.uri);
    previews.set(key, setTimeout(() => {
      previews.delete(key);
      if (!store.isActive || openDocument(doc.uri) !== doc || revision(doc.uri) !== version || !doc.isDirty) return;
      try {
        const parsed = parsePython(doc.getText(), key);
        const data: FileData = { mtime: 0, classes: parsed.classes, bindings: parsed.bindings, hasErrors: parsed.hasErrors };
        localResolver.preview(key, data);
        store.setPreview(doc.uri, data);
      } catch (error) { outputChannel.error(`Failed to preview inheritance: ${error}`); return; }
      codeLensProvider.refresh();
      for (const editor of vscode.window.visibleTextEditors) if (editor.document === doc) void updateDecorations(editor);
    }, 250));
  }));
  context.subscriptions.push(vscode.workspace.onDidOpenTextDocument(doc => analysis.markOpened(doc)));
  context.subscriptions.push(vscode.workspace.onDidCloseTextDocument(doc => {
    const key = doc.uri.toString(); analysis.markClosed(doc);
    const timer = previews.get(key); if (timer) clearTimeout(timer); previews.delete(key);
    store.clearPreview(doc.uri);
    const saved = store.getSaved(doc.uri);
    if (saved) { analysis.markCurrent(saved, doc.uri); indexPending(key, saved); }
    codeLensProvider.refresh();
    if (deferredWatch.delete(key) && getConfiguration().get<string>('indexingStrategy', 'onSave') !== 'manual') queueWatch(doc.uri);
  }));
  /** Записывает только актуальный результат анализа в активный индекс и обновляет очередь базовых классов. */
  function commitAnalysis(uri: vscode.Uri, data: FileData): boolean {
    if (!store.isActive) return false;
    if (!analysis.isCurrent(data)) return false;
    const uriStr = uri.toString();
    data.workspaceIndexed ||= store.get(uri)?.workspaceIndexed;
    store.set(uri, data);
    indexPending(uriStr, data);
    return true;
  }
  const semantic = new SemanticResolution({
    store, output: outputChannel, analyzeFile, openDocument, revision,
    /** Сбрасывает устаревшие ссылки на цель и применяет её актуальные данные и локальные связи. */
    commitTargetAnalysis: (uri: vscode.Uri, data: FileData) => {
      invalidateTargets(uri.toString());
      if (!commitAnalysis(uri, data)) return false;
      recordLocal(localResolver.applyChanges([[uri.toString(), data]]));
      return true;
    }
  });
  /** Запускает семантическое разрешение ожидающих базовых классов с заданной отменой и прогрессом. */
  const resolvePendingBases = (token: vscode.CancellationToken, progress: vscode.Progress<{ message?: string, increment?: number }>) => semantic.resolve(token, progress);
  // Build once from the persisted cache; later updates touch only affected files.
  for (const [uri, data] of store.entries()) indexPending(uri, data);
  recordLocal(localResolver.rebuild(store.entries(), vscode.workspace.workspaceFolders || []));
  /** Сбрасывает семантические ссылки на изменившуюся цель и возвращает их в очередь разрешения. */
  function invalidateTargets(key: string) {
    for (const source of store.getReferencingFiles(key)) {
      const data = store.getSaved(vscode.Uri.parse(source));
      if (!data) continue;
      let changed = false;
      for (const cls of data.classes) for (const base of cls.bases) {
        if (base.uri === key && base.resolution === 'semantic') {
          base.uri = ''; base.name = base.originalName || base.name;
          base.resolution = undefined; base.targetId = undefined; changed = true;
        }
      }
      if (changed) { store.changed(source); indexPending(source, data); }
    }
  }
  const watchPending = new Map<string, vscode.Uri>();
  let watchTimer: NodeJS.Timeout | undefined;
  let watchRun: Promise<void> = Promise.resolve();
  /** Группирует события Python-файла и запускает последовательную обработку после задержки. */
  function queueWatch(uri: vscode.Uri) {
    if (!uri.fsPath.endsWith('.py')) return;
    const key = uri.toString(); bump(key); watchPending.set(key, uri);
    if (watchTimer) clearTimeout(watchTimer);
    watchTimer = setTimeout(() => {
      watchTimer = undefined;
      const batch = [...watchPending.values()]; watchPending.clear();
      watchRun = watchRun.catch(() => { }).then(() => processWatch(batch));
      void watchRun.catch(error => outputChannel.error(`Failed to update watched files: ${error}`));
    }, 200);
  }
  /**
   * Обрабатывает пакет файловых событий, откладывая изменённые открытые документы.
   * Перед записью повторно проверяет поколение события и время изменения файла.
   */
  async function processWatch(batch: vscode.Uri[]) {
    if (!store.isActive || getConfiguration().get<string>('indexingStrategy', 'onSave') === 'manual') return;
    const changes: [string, FileData | undefined][] = [];
    const candidates = batch.filter(uri => !store.getSaved(uri)?.workspaceIndexed);
    const eligibility = await eligibleFiles(candidates);
    const tasks = batch.map(uri => async () => {
      try {
        const key = uri.toString(), expected = epoch(key);
        if (openDocument(uri)?.isDirty) { deferredWatch.add(key); return; }
        let stat: vscode.FileStat | undefined;
        try { stat = await vscode.workspace.fs.stat(uri); } catch (error) {
          if (!(error instanceof vscode.FileSystemError) || error.code !== 'FileNotFound') return;
        }
        if (epoch(key) !== expected) return;
        const old = store.getSaved(uri);
        if (!stat) {
          if (old?.workspaceIndexed) { invalidateTargets(key); store.delete(uri); eligibleWorkspaceFiles?.delete(key); changes.push([key, undefined]); }
          return;
        }
        if (old?.mtime === stat.mtime && old.workspaceIndexed) return;
        if (!old?.workspaceIndexed && !eligibility.has(key) || epoch(key) !== expected) return;
        eligibleWorkspaceFiles?.add(key);
        const data = await analyzeFile(uri, true);
        if (!data || openDocument(uri)?.isDirty || epoch(key) !== expected) return;
        let after: vscode.FileStat;
        try { after = await vscode.workspace.fs.stat(uri); } catch { return; }
        if (after.mtime !== stat.mtime || epoch(key) !== expected) return;
        data.mtime = stat.mtime; data.workspaceIndexed = true;
        invalidateTargets(key);
        if (commitAnalysis(uri, data)) changes.push([key, data]);
      } catch (error) { outputChannel.error(`Failed to update watched file ${uri.toString()}: ${error}`); }
    });
    await limitConcurrency(tasks, getConfiguration().get<number>('indexingConcurrency', 6));
    if (!changes.length) return;
    recordLocal(localResolver.applyChanges(changes.map(([uri]) => [uri, store.getSaved(vscode.Uri.parse(uri))])));
    store.scheduleSave(); codeLensProvider.refresh();
    for (const editor of vscode.window.visibleTextEditors) void updateDecorations(editor);
    void Promise.resolve(vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Resolving...' },
      (progress, token) => resolvePendingBases(token, progress))).then(() => {
        codeLensProvider.refresh();
        for (const editor of vscode.window.visibleTextEditors) void updateDecorations(editor);
      }).catch(error => outputChannel.error(`Failed to resolve watched files: ${error}`));
  }
  const watcher = vscode.workspace.createFileSystemWatcher('**/*.py');
  context.subscriptions.push(watcher, watcher.onDidCreate(queueWatch), watcher.onDidChange(queueWatch), watcher.onDidDelete(queueWatch));
  /** Ставит в очередь индексированные файлы удалённого каталога или указанный файл. */
  function queueIndexedChildren(uri: vscode.Uri) {
    const prefix = uri.toString().replace(/\/$/, '') + '/';
    for (const [key, data] of store.entries()) if (data.workspaceIndexed && (key === uri.toString() || key.startsWith(prefix))) queueWatch(vscode.Uri.parse(key));
  }
  context.subscriptions.push(vscode.workspace.onDidDeleteFiles(event => {
    for (const uri of event.files) { if (uri.fsPath.endsWith('.py')) queueWatch(uri); else queueIndexedChildren(uri); }
  }), vscode.workspace.onDidRenameFiles(event => {
    for (const file of event.files) {
      if (file.oldUri.fsPath.endsWith('.py')) { queueWatch(file.oldUri); queueWatch(file.newUri); continue; }
      const prefix = file.oldUri.toString().replace(/\/$/, '') + '/';
      const target = file.newUri.toString().replace(/\/$/, '') + '/';
      for (const [key, data] of store.entries()) if (data.workspaceIndexed && key.startsWith(prefix)) {
        queueWatch(vscode.Uri.parse(key)); queueWatch(vscode.Uri.parse(target + key.slice(prefix.length)));
      }
      if (file.newUri.fsPath.endsWith('.py')) queueWatch(file.newUri);
    }
  }));

  /** Запускает последовательное сканирование рабочей области. */
  const runIndexing = createWorkspaceScan({
    store, outputChannel, localResolver, recordLocal, flushChanges,
    invalidateTargets, epoch, openDocument, analyzeFile, commitAnalysis, codeLensProvider, updateDecorations,
    resolvePendingBases,
    /** Сохраняет найденный при сканировании набор допустимых файлов. */
    setEligible: files => { eligibleWorkspaceFiles = files; }
  });

  if (getConfiguration().get<boolean>('indexOnStartup', true)) {
    runIndexing().catch(error => outputChannel.error(`Indexing failed: ${error}`));
  }

  /** Добавляет открытый Python-файл рабочей области в существующий набор допустимых файлов. */
  function includeOnDemand(uri: vscode.Uri) {
    if (eligibleWorkspaceFiles && vscode.workspace.getWorkspaceFolder(uri) && uri.fsPath.endsWith('.py')) {
      eligibleWorkspaceFiles.add(uri.toString());
    }
  }

  /** При необходимости анализирует файл открытого Python-редактора, обновляет представление и разрешает его связи. */
  function resolveOpenEditor(editor: vscode.TextEditor) {
    if (!store.isActive) return;
    if (editor.document.languageId !== 'python') return;
    const before = store.getSaved(editor.document.uri);
    includeOnDemand(editor.document.uri);
    void updateDecorations(editor).then(() => {
      if (!store.isActive) return;
      const cached = store.getSaved(editor.document.uri);
      if (cached && cached !== before) recordLocal(localResolver.applyChanges([[editor.document.uri.toString(), cached]]));
      store.scheduleSave();
      codeLensProvider.refresh();
      void updateDecorations(editor);
      return vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: "Resolving..." },
        (progress, token) => resolvePendingBases(token, progress));
    }).then(() => {
      codeLensProvider.refresh();
      return updateDecorations(editor);
    }).catch(error => outputChannel.error(`Failed to resolve open file: ${error}`));
  }

  if (vscode.window.activeTextEditor) resolveOpenEditor(vscode.window.activeTextEditor);

  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => { void runIndexing(true); }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('pythonInheritance.indexingStrategy')) {
        for (const timer of previews.values()) clearTimeout(timer); previews.clear();
        for (const doc of analysis.documents()) store.clearPreview(doc.uri);
        codeLensProvider.refresh();
      }
      if (event.affectsConfiguration('pythonInheritance.exclude') || event.affectsConfiguration('search.exclude') || event.affectsConfiguration('files.exclude')) void runIndexing(true);
    }));
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument(async (doc: vscode.TextDocument) => {
      if (!store.isActive || doc.languageId !== 'python') return;
      if (getConfiguration().get<string>('indexingStrategy', 'onSave') === 'manual') return;
      const key = doc.uri.toString();
      const timer = previews.get(key); if (timer) clearTimeout(timer); previews.delete(key);
      store.clearPreview(doc.uri);
      bump(key); const expected = epoch(key);

      try {
        const data = await analyzeFile(doc.uri);
        if (!data || doc.isDirty || epoch(key) !== expected) return;
        const stat = await vscode.workspace.fs.stat(doc.uri);
        if (doc.isDirty || epoch(key) !== expected) return;
        data.mtime = doc.isDirty ? 0 : stat.mtime;
        data.workspaceIndexed = store.get(doc.uri)?.workspaceIndexed;
        includeOnDemand(doc.uri);
        if (!commitAnalysis(doc.uri, data)) return;
        invalidateTargets(key);
        recordLocal(localResolver.applyChanges([[key, data]]));
        store.scheduleSave();
        codeLensProvider.refresh();
        if (vscode.window.activeTextEditor?.document === doc) void updateDecorations(vscode.window.activeTextEditor);
        void Promise.resolve(vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: "Resolving..." },
          (progress, token) => resolvePendingBases(token, progress))).then(async () => {
            codeLensProvider.refresh();
            if (vscode.window.activeTextEditor?.document === doc) await updateDecorations(vscode.window.activeTextEditor);
          }).catch(error => outputChannel.error(`Failed to update inheritance after save: ${error}`));
      } catch (error) {
        outputChannel.error(`Failed to update inheritance after save: ${error}`);
      }
    }),
    vscode.window.onDidChangeActiveTextEditor((editor: vscode.TextEditor | undefined) => {
      if (editor) resolveOpenEditor(editor);
    }),
  );
  return {
    runIndexing,
    /** Отменяет ожидающие таймеры черновиков и файловых событий. */
    dispose: () => { for (const timer of previews.values()) clearTimeout(timer); previews.clear(); if (watchTimer) clearTimeout(watchTimer); }
  };
}
