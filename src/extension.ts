import * as path from 'path';
import * as vscode from 'vscode';
import { classId, ClassBase, ClassNode, FileData, InheritanceStore } from './inheritanceStore';
import { parsePython } from './pythonParser';
import { LocalResolver, LocalResolution } from './localResolver';

let store: InheritanceStore;
let outputChannel: vscode.LogOutputChannel;
let cancelRuntime: (() => void) | undefined;


// Tracking unresolved bases for background resolution
type PendingBase = { uri: string, data: FileData, cls: ClassNode, base: ClassBase, revision: number };
const pendingBases = new Map<ClassBase, PendingBase>();

const DEFAULT_EXCLUDES: Record<string, boolean> = {
  '**/.git/**': true, '**/node_modules/**': true, '**/.venv/**': true,
  '**/venv/**': true, '**/.tox/**': true, '**/.nox/**': true,
  '**/__pycache__/**': true
};

const BUILTIN_TYPES = new Set([
  'object', 'type', 'classmethod', 'staticmethod', 'property',
  'ABC', 'ABCMeta', 'dict', 'list', 'str', 'int', 'set', 'tuple', 'bool', 'None'
]);

/**
 * Simple semaphore to limit concurrent Pylance requests during background resolution
 */
class Semaphore {
  private queue: (() => void)[] = [];
  private activeCount = 0;

  constructor(private maxConcurrency: number) { }

  async acquire(): Promise<void> {
    if (this.activeCount < this.maxConcurrency) {
      this.activeCount++;
      return;
    }
    return new Promise(resolve => this.queue.push(resolve));
  }

  release(): void {
    this.activeCount--;
    if (this.queue.length > 0) {
      this.activeCount++;
      const next = this.queue.shift();
      if (next) next();
    }
  }

  async run<T>(task: () => Thenable<T>): Promise<T> {
    await this.acquire();
    try {
      return await task();
    } finally {
      this.release();
    }
  }
}

const pylanceSemaphore = new Semaphore(10); // Slightly increased concurrency

function targetVisible(uri: string, allowExternal = vscode.workspace.getConfiguration('pythonInheritance').get<boolean>('analyzeExternalLibraries', true)): boolean {
  if (allowExternal) return true;
  const target = vscode.Uri.parse(uri);
  const root = vscode.workspace.getWorkspaceFolder(target);
  if (!root) return false;
  const config = vscode.workspace.getConfiguration('pythonInheritance', root.uri);
  const excludes = { ...DEFAULT_EXCLUDES, ...config.get<Record<string, boolean>>('exclude', {}) };
  const parts = path.relative(root.uri.fsPath, target.fsPath).replace(/\\/g, '/').split('/');
  return !['.venv', 'venv', '.tox', '.nox'].some(part => excludes[`**/${part}/**`] && parts.includes(part));
}
function visibleMRO(node: ClassNode): ClassNode[] {
  const allowExternal = vscode.workspace.getConfiguration('pythonInheritance').get<boolean>('analyzeExternalLibraries', true);
  return store.getFullMRO(node, target => allowExternal || targetVisible(target, false));
}
function visibleSubclasses(node: ClassNode): ClassNode[] {
  const allowExternal = vscode.workspace.getConfiguration('pythonInheritance').get<boolean>('analyzeExternalLibraries', true);
  return store.getSubclasses(node).filter(child => allowExternal || targetVisible(child.uri, false));
}
function visibleDescendants(node: ClassNode): ClassNode[] {
  const allowExternal = vscode.workspace.getConfiguration('pythonInheritance').get<boolean>('analyzeExternalLibraries', true);
  return store.getDescendants(node, target => allowExternal || targetVisible(target, false));
}
function containingClass(data: FileData, position: vscode.Position): ClassNode | undefined {
  return data.classes.filter(c => InheritanceStore.toRange(c.range).contains(position))
    .sort((a, b) => b.range.startLine - a.range.startLine || b.range.startChar - a.range.startChar || a.range.endLine - b.range.endLine || a.range.endChar - b.range.endChar)[0];
}

export async function deactivate() {
  cancelRuntime?.();
  if (store) {
    try { await store.save(); }
    catch (error) { outputChannel.error(`Failed to save inheritance cache during shutdown: ${error}`); }
  }
}

export async function activate(context: vscode.ExtensionContext) {
  outputChannel = vscode.window.createOutputChannel('Python Inheritance', { log: true });
  outputChannel.info('Extension "vscode-python-inheritance" is now active!');
  store = new InheritanceStore(context);
  try { await store.load(); } catch (error) { outputChannel.error(`Failed to load inheritance cache: ${error}`); }
  outputChannel.info(`Version ${store.version} is now ready!`);

  const overridesDecorationType = vscode.window.createTextEditorDecorationType({
    gutterIconPath: context.asAbsolutePath(path.join('resources', 'overrides.svg')),
    gutterIconSize: 'contain'
  });

  const overriddenDecorationType = vscode.window.createTextEditorDecorationType({
    gutterIconPath: context.asAbsolutePath(path.join('resources', 'overridden.svg')),
    gutterIconSize: 'contain'
  });

  const bothDecorationType = vscode.window.createTextEditorDecorationType({
    gutterIconPath: context.asAbsolutePath(path.join('resources', 'both.svg')),
    gutterIconSize: 'contain'
  });

  const overridesVarDecorationType = vscode.window.createTextEditorDecorationType({
    gutterIconPath: context.asAbsolutePath(path.join('resources', 'overrides_var.svg')),
    gutterIconSize: 'contain'
  });

  const overriddenVarDecorationType = vscode.window.createTextEditorDecorationType({
    gutterIconPath: context.asAbsolutePath(path.join('resources', 'overridden_var.svg')),
    gutterIconSize: 'contain'
  });

  const bothVarDecorationType = vscode.window.createTextEditorDecorationType({
    gutterIconPath: context.asAbsolutePath(path.join('resources', 'both_var.svg')),
    gutterIconSize: 'contain'
  });

  function getConfiguration() {
    return vscode.workspace.getConfiguration('pythonInheritance');
  }

  function safeRegisterCommand(commandId: string, callback: (...args: any[]) => any) {
    return vscode.commands.registerCommand(commandId, async (...args: any[]) => {
      try {
        await callback(...args);
      } catch (err: any) {
        outputChannel.error(`Error executing command ${commandId}: ${err.message}`);
        if (err.stack) outputChannel.error(err.stack);
        vscode.window.showErrorMessage(`Python Inheritance error: ${err.message}`);
      }
    });
  }

  async function updateDecorations(editor: vscode.TextEditor) {
    if (editor.document.languageId !== 'python') return;

    const config = getConfiguration();
    const showVars = config.get<boolean>('visualizeClassVariables', true);
    const showMethods = config.get<boolean>('visualizeMethods', true);

    let fileData = store.get(editor.document.uri);
    if (!fileData) {
      outputChannel.debug(`No cache for ${editor.document.uri.toString()}, triggering fast indexing...`);
      fileData = await analyzeFile(editor.document.uri);
      if (fileData) {
        if (!store.get(editor.document.uri) && !commitAnalysis(editor.document.uri, fileData)) return;
        fileData = store.get(editor.document.uri);
      }
    }

    if (!fileData) return;

    const overrides: vscode.Range[] = [];
    const overridden: vscode.Range[] = [];
    const both: vscode.Range[] = [];
    const overridesVar: vscode.Range[] = [];
    const overriddenVar: vscode.Range[] = [];
    const bothVar: vscode.Range[] = [];

    for (const node of fileData.classes) {
      const mro = visibleMRO(node);
      const subClasses = visibleDescendants(node);
      const overriddenNames = new Set(subClasses.flatMap(s => (s.members || []).map(m => m.name)));

      for (const member of node.members || []) {
        const range = InheritanceStore.toRange(member.selectionRange);
        const isMethod = member.kind === vscode.SymbolKind.Method || member.kind === vscode.SymbolKind.Function;

        if (isMethod && !showMethods) continue;
        if (!isMethod && !showVars) continue;

        const isOverride = mro.some(p => p.members?.some(pm => pm.name === member.name));
        const isOverridden = overriddenNames.has(member.name);

        if (isOverride && isOverridden) {
          if (isMethod) both.push(range); else bothVar.push(range);
        } else if (isOverride) {
          if (isMethod) overrides.push(range); else overridesVar.push(range);
        } else if (isOverridden) {
          if (isMethod) overridden.push(range); else overriddenVar.push(range);
        }
      }
    }

    editor.setDecorations(overridesDecorationType, overrides);
    editor.setDecorations(overriddenDecorationType, overridden);
    editor.setDecorations(bothDecorationType, both);
    editor.setDecorations(overridesVarDecorationType, overridesVar);
    editor.setDecorations(overriddenVarDecorationType, overriddenVar);
    editor.setDecorations(bothVarDecorationType, bothVar);
  }

  // These maps hold only work in progress, never a permanent copy of document symbols.
  const symbolRequests = new Map<string, Promise<vscode.DocumentSymbol[] | undefined>>();
  const analyses = new Map<string, Promise<FileData | undefined>>();
  let resolutionRun: Promise<void> = Promise.resolve();
  let indexingRun: Promise<void> = Promise.resolve();
  let eligibleWorkspaceFiles: Set<string> | undefined;
  const localResolver = new LocalResolver(vscode.workspace.workspaceFolders || []);
  const previews = new Map<string, NodeJS.Timeout>();
  const deferredWatch = new Set<string>();
  cancelRuntime = () => { for (const timer of previews.values()) clearTimeout(timer); previews.clear(); if (watchTimer) clearTimeout(watchTimer); };
  const epochs = new Map<string, number>();
  const bump = (key: string) => epochs.set(key, (epochs.get(key) || 0) + 1);
  const epoch = (key: string) => epochs.get(key) || 0;
  const pendingByUri = new Map<string, Set<ClassBase>>();
  function removePending(uri: string) {
    for (const base of pendingByUri.get(uri) || []) pendingBases.delete(base);
    pendingByUri.delete(uri);
  }
  function indexPending(uri: string, data: FileData) {
    removePending(uri);
    const bases = new Set<ClassBase>();
    for (const cls of data.classes) for (const base of cls.bases) if (!base.uri && base.resolvePos) {
      pendingBases.set(base, { uri, data, cls, base, revision: analysisVersions.get(data)?.revision ?? 0 });
      bases.add(base);
    }
    if (bases.size) pendingByUri.set(uri, bases);
  }
  function refreshPending(uris: Iterable<string>) {
    for (const uri of uris) {
      const data = store.getSaved(vscode.Uri.parse(uri));
      if (data) indexPending(uri, data); else removePending(uri);
    }
  }
  async function flushChanges() {
    try { await store.save(); }
    catch (error) { outputChannel.error(`Failed to save inheritance cache: ${error}`); }
  }
  function recordLocal(result: LocalResolution) {
    for (const uri of result.changedUris) store.changed(uri);
    refreshPending(result.affectedUris);
  }
  const analysisVersions = new WeakMap<FileData, { uri: vscode.Uri, revision: number }>();
  const revisions = new Map<string, number>();
  const revision = (uri: vscode.Uri) => revisions.get(uri.toString()) || 0;
  const openDocuments = new Map((vscode.workspace.textDocuments || []).map(doc => [doc.uri.toString(), doc]));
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
    revisions.set(key, (revisions.get(key) || 0) + 1);
    const old = previews.get(key); if (old) clearTimeout(old);
    if (getConfiguration().get<string>('indexingStrategy', 'onSave') !== 'onType') return;
    const version = revision(doc.uri);
    previews.set(key, setTimeout(() => {
      previews.delete(key);
      if (!store.isActive || openDocuments.get(key) !== doc || revision(doc.uri) !== version || !doc.isDirty) return;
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
  context.subscriptions.push(vscode.workspace.onDidOpenTextDocument(doc => openDocuments.set(doc.uri.toString(), doc)));
  context.subscriptions.push(vscode.workspace.onDidCloseTextDocument(doc => {
    const key = doc.uri.toString(); openDocuments.delete(key);
    const timer = previews.get(key); if (timer) clearTimeout(timer); previews.delete(key);
    store.clearPreview(doc.uri);
    const saved = store.getSaved(doc.uri);
    if (saved) { analysisVersions.set(saved, { uri: doc.uri, revision: revision(doc.uri) }); indexPending(key, saved); }
    codeLensProvider.refresh();
    if (deferredWatch.delete(key) && getConfiguration().get<string>('indexingStrategy', 'onSave') !== 'manual') queueWatch(doc.uri);
  }));
  function openDocument(uri: vscode.Uri): vscode.TextDocument | undefined {
    return openDocuments.get(uri.toString());
  }

  function commitAnalysis(uri: vscode.Uri, data: FileData): boolean {
    if (!store.isActive) return false;
    const source = analysisVersions.get(data);
    if (!source || revision(source.uri) !== source.revision) return false;
    const uriStr = uri.toString();
    data.workspaceIndexed ||= store.get(uri)?.workspaceIndexed;
    store.set(uri, data);
    indexPending(uriStr, data);
    return true;
  }

  async function symbolsFor(uri: vscode.Uri, version: number | undefined): Promise<vscode.DocumentSymbol[] | undefined> {
    const key = `${uri.toString()}#${version}`;
    let request = symbolRequests.get(key);
    if (!request) {
      request = Promise.resolve(pylanceSemaphore.run(() => vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
        'vscode.executeDocumentSymbolProvider', uri
      )));
      symbolRequests.set(key, request);
      request.finally(() => { if (symbolRequests.get(key) === request) symbolRequests.delete(key); }).catch(() => { });
    }
    return request;
  }

  async function resolveSymbolDeeply(uri: vscode.Uri, position: vscode.Position, isCurrent: () => boolean, depth: number = 0): Promise<{ uri: vscode.Uri, range: vscode.Range } | undefined> {
    if (depth > 4 || !isCurrent()) return undefined;

    const definitions = await pylanceSemaphore.run(() =>
      isCurrent() ? vscode.commands.executeCommand<vscode.Location[] | vscode.LocationLink[]>(
        'vscode.executeDefinitionProvider',
        uri,
        position
      ) : Promise.resolve(undefined)
    );

    if (!isCurrent() || !definitions || definitions.length === 0) return undefined;

    const def = definitions[0];
    const targetUri = 'uri' in def ? def.uri : (def as vscode.LocationLink).targetUri;
    const targetRange = 'range' in def ? def.range : (def as vscode.LocationLink).targetRange;
    const targetSelectionRange = 'targetSelectionRange' in def ? (def as vscode.LocationLink).targetSelectionRange || targetRange : targetRange;

    if (!shouldAnalyzeTarget(targetUri)) return undefined;
    const cached = store.getSaved(targetUri);
    const targetVersion = revision(targetUri);
    const opened = openDocument(targetUri);
    if (opened?.isDirty) return undefined;
    if (cached && cached.mtime && !opened?.isDirty) {
      try {
        const stat = await vscode.workspace.fs.stat(targetUri);
        if (!isCurrent() || openDocument(targetUri)?.isDirty || revision(targetUri) !== targetVersion || store.getSaved(targetUri) !== cached) return undefined;
        if (stat.mtime === cached.mtime && cached.classes.some(cls => InheritanceStore.toRange(cls.range).contains(targetSelectionRange.start))) {
          return { uri: targetUri, range: targetSelectionRange };
        }
      } catch { /* Retry through the provider. */ }
    }
    if (!isCurrent()) return undefined;
    const symbols = await symbolsFor(targetUri, targetVersion);

    if (!isCurrent()) return undefined;
    if (symbols) {
      const isClassAtPosition = (syms: vscode.DocumentSymbol[]): boolean => {
        for (const s of syms) {
          if ((s.kind === vscode.SymbolKind.Class || s.kind === vscode.SymbolKind.Interface) && s.range.contains(targetSelectionRange.start)) {
            return true;
          }
          if (s.children && isClassAtPosition(s.children)) return true;
        }
        return false;
      };

      if (isClassAtPosition(symbols)) {
        if (openDocument(targetUri)?.isDirty || revision(targetUri) !== targetVersion) return undefined;
        if (store.getSaved(targetUri) === cached && shouldAnalyzeTarget(targetUri)) {
          if (!isCurrent()) return undefined;
          const data = await analyzeFile(targetUri);
          if (!isCurrent() || openDocument(targetUri)?.isDirty || revision(targetUri) !== targetVersion || !data) return undefined;
          if (store.getSaved(targetUri) === cached) {
            try { data.mtime = openDocument(targetUri)?.isDirty ? 0 : (await vscode.workspace.fs.stat(targetUri)).mtime; } catch { /* External file may be virtual. */ }
            if (!isCurrent() || openDocument(targetUri)?.isDirty || revision(targetUri) !== targetVersion) return undefined;
            if (store.getSaved(targetUri) === cached) {
              invalidateTargets(targetUri.toString());
              if (!commitAnalysis(targetUri, data)) return undefined;
              recordLocal(localResolver.applyChanges([[targetUri.toString(), data]]));
            }
          }
        }
        if (!isCurrent() || openDocument(targetUri)?.isDirty || revision(targetUri) !== targetVersion) return undefined;
        const current = store.getSaved(targetUri);
        if (!current || !current.classes.some(cls => InheritanceStore.toRange(cls.range).contains(targetSelectionRange.start))) return undefined;
        return { uri: targetUri, range: targetSelectionRange };
      }
    }

    return resolveSymbolDeeply(targetUri, targetSelectionRange.start, isCurrent, depth + 1);
  }

  async function analyzeFile(uri: vscode.Uri, disk = false): Promise<FileData | undefined> {
    const version = revision(uri);
    const key = `${uri.toString()}#${version}#${disk}`;
    let work = analyses.get(key);
    if (!work) {
      work = analyzeDocument(uri, version, disk);
      analyses.set(key, work);
      work.finally(() => { if (analyses.get(key) === work) analyses.delete(key); }).catch(() => { });
    }
    return work;
  }

  async function analyzeDocument(uri: vscode.Uri, version: number, disk: boolean): Promise<FileData | undefined> {
    const opened = openDocument(uri);
    let source: string;
    if (!disk && opened && !opened.isDirty) source = opened.getText();
    else {
      const bytes = await vscode.workspace.fs.readFile(uri);
      try {
        source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        const cookie = source.split(/\r?\n/, 2).join('\n').match(/coding[:=]\s*([-\w.]+)/i);
        if (cookie && !/^utf[-_]?8$/i.test(cookie[1])) throw new Error('Non-UTF-8 source');
      } catch {
        if (opened?.isDirty) return undefined;
        source = (await vscode.workspace.openTextDocument(uri)).getText();
      }
    }
    if (revision(uri) !== version) return undefined;
    const parsed = parsePython(source, uri.toString());
    const result: FileData = { mtime: 0, classes: parsed.classes, bindings: parsed.bindings, hasErrors: parsed.hasErrors };
    analysisVersions.set(result, { uri, revision: version });
    return result;
  }

  async function limitConcurrency(tasks: (() => Promise<void>)[], limit: number, progressCb?: (count: number) => void) {
    let active = 0;
    let index = 0;
    let completed = 0;
    let failure: unknown;

    return new Promise<void>((resolve, reject) => {
      const next = () => {
        if (index >= tasks.length && active === 0) {
          if (failure) reject(failure); else resolve();
          return;
        }

        while (active < limit && index < tasks.length) {
          active++;
          const taskIndex = index++;
          tasks[taskIndex]().then(() => {
            active--;
            completed++;
            if (progressCb) progressCb(completed);
            next();
          }).catch(err => {
            failure ||= err;
            active--;
            completed++;
            next();
          });
        }
      };
      next();
    });
  }

  // Build once from the persisted cache; later updates touch only affected files.
  for (const [uri, data] of store.entries()) indexPending(uri, data);
  recordLocal(localResolver.rebuild(store.entries(), vscode.workspace.workspaceFolders || []));

  async function resolvePendingBases(token: vscode.CancellationToken, progress: vscode.Progress<{ message?: string, increment?: number }>) {
    const previous = resolutionRun;
    const current = previous.catch(() => { }).then(() => resolvePendingBasesNow(token, progress));
    resolutionRun = current;
    return current;
  }

  async function resolvePendingBasesNow(token: vscode.CancellationToken, progress: vscode.Progress<{ message?: string, increment?: number }>) {
    const attempted = new Set<ClassBase>();
    const background = getConfiguration().get<string>('semanticResolution', 'onOpen') === 'background';
    function reachableClasses(): Set<ClassNode> {
      const reached = new Set<ClassNode>();
      const queue: ClassNode[] = [];
      for (const editor of vscode.window.visibleTextEditors) {
        if (editor.document.languageId !== 'python') continue;
        for (const cls of store.get(editor.document.uri)?.classes || []) queue.push(cls);
      }
      for (let i = 0; i < queue.length; i++) {
        const cls = queue[i];
        if (reached.has(cls)) continue;
        reached.add(cls);
        for (const base of cls.bases) {
          if (!base.uri || !targetVisible(base.uri)) continue;
          const target = store.getClassForBase(base);
          if (target) queue.push(target);
        }
      }
      return reached;
    }
    while (store.isActive && pendingBases.size && !token.isCancellationRequested) {
      const reachable = background ? undefined : reachableClasses();
      const unique = new Map<ClassBase, PendingBase>();
      const candidates = background ? pendingBases.values() : (function* () {
        for (const cls of reachable || []) for (const base of pendingByUri.get(cls.uri) || []) {
          const item = pendingBases.get(base); if (item?.cls === cls) yield item;
        }
      })();
      for (const item of candidates) if (!attempted.has(item.base)) unique.set(item.base, item);
      if (!unique.size) break;
      for (const key of unique.keys()) attempted.add(key);
      try {
        await resolveBatch([...unique.values()], token, progress);
      } catch (error) {
        store.scheduleSave();
        throw error;
      }
    }
    store.scheduleSave();
  }

  async function resolveBatch(pendingList: PendingBase[], token: vscode.CancellationToken, progress: vscode.Progress<{ message?: string, increment?: number }>) {
    const total = pendingList.length;
    if (total === 0) return;

    outputChannel.info(`Starting background resolution for ${total} bases...`);

    const changedUris = new Set<string>();
    const tasks = pendingList.map(item => async () => {
      if (token.isCancellationRequested || !store.isActive) return;

      const sourceData = item.data;
      const sourceBase = item.base;
      const itemUri = vscode.Uri.parse(item.uri);
      if (store.getSaved(itemUri) !== sourceData || openDocument(itemUri)?.isDirty || revision(itemUri) !== item.revision || sourceBase.uri || !sourceBase.resolvePos) return;
      const isCurrent = () => store.isActive && !token.isCancellationRequested && store.getSaved(itemUri) === sourceData && !openDocument(itemUri)?.isDirty && revision(itemUri) === item.revision;
      const deepDef = await resolveSymbolDeeply(itemUri, new vscode.Position(sourceBase.resolvePos.line, sourceBase.resolvePos.character), isCurrent);
      if (deepDef && targetVisible(deepDef.uri.toString()) && isCurrent()) {
        if (openDocument(deepDef.uri)?.isDirty) return;
        const classes = store.getSaved(deepDef.uri)?.classes || [];
        const target = classes.find(cls => InheritanceStore.toRange(cls.selectionRange).contains(deepDef.range.start)) ||
          classes.filter(cls => InheritanceStore.toRange(cls.range).contains(deepDef.range.start))
            .sort((a, b) => b.range.startLine - a.range.startLine || b.range.startChar - a.range.startChar)[0];
        if (!target) return;
        sourceBase.originalName ||= sourceBase.name;
        sourceBase.uri = deepDef.uri.toString();
        sourceBase.name = target.className;
        sourceBase.resolution = 'semantic';
        sourceBase.targetId = classId(target);
        changedUris.add(item.uri);
        pendingBases.delete(sourceBase); pendingByUri.get(item.uri)?.delete(sourceBase);
      }
    });

    try {
      await limitConcurrency(tasks, 16, (completed) => {
        if (completed % 250 === 0) {
          progress.report({ message: `Resolving: ${completed}/${total}` });
        }
      });
    } finally {
      for (const uri of changedUris) store.changed(uri);
    }

    if (!token.isCancellationRequested) outputChannel.info(`Background resolution batch completed.`);
  }

  function excludesFor(root: vscode.Uri): Record<string, boolean> {
    const config = vscode.workspace.getConfiguration('pythonInheritance', root);
    const custom = config.get<Record<string, boolean>>('exclude', {});
    const search = vscode.workspace.getConfiguration('search', root).get<Record<string, boolean | object>>('exclude', {});
    const files = vscode.workspace.getConfiguration('files', root).get<Record<string, boolean | object>>('exclude', {});
    const combined: Record<string, boolean> = { ...DEFAULT_EXCLUDES, ...custom };
    for (const [pattern, enabled] of Object.entries(files)) if (enabled === true) combined[pattern] = true;
    for (const [pattern, enabled] of Object.entries(search)) {
      if (enabled === true) combined[pattern] = true;
    }
    return combined;
  }

  function shouldAnalyzeTarget(uri: vscode.Uri): boolean {
    return targetVisible(uri.toString());
  }

  async function findPythonFiles(token: vscode.CancellationToken): Promise<vscode.Uri[]> {
    const roots = vscode.workspace.workspaceFolders || [];
    const files = await Promise.all(roots.map(root => {
      const patterns = Object.entries(excludesFor(root.uri)).filter(([, enabled]) => enabled).map(([pattern]) => pattern);
      const exclude = patterns.length ? `{${patterns.join(',')}}` : undefined;
      const include = new vscode.RelativePattern(root, '**/*.py');
      return vscode.workspace.findFiles(include, exclude, undefined, token).then(uris =>
        uris.filter(uri => vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() === root.uri.toString()));
    }));
    return [...new Map(files.flat().map(uri => [uri.toString(), uri])).values()];
  }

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
  async function eligibleFiles(uris: vscode.Uri[]): Promise<Set<string>> {
    const groups = new Map<string, { root: vscode.WorkspaceFolder, paths: string[] }>();
    for (const uri of uris) {
      const root = vscode.workspace.getWorkspaceFolder(uri);
      if (!root || !uri.fsPath.endsWith('.py')) continue;
      const key = root.uri.toString();
      let group = groups.get(key);
      if (!group) groups.set(key, group = { root, paths: [] });
      const relative = path.relative(root.uri.fsPath, uri.fsPath).replace(/\\/g, '/');
      group.paths.push(relative.replace(/[\[\]*?{},]/g, c => c === '[' ? '[[]' : c === ']' ? '[]]' : `[${c}]`));
    }
    const eligible = new Set<string>();
    await Promise.all([...groups.values()].map(async ({ root, paths }) => {
      // Bounded patterns prevent large Git checkouts from issuing one query per file.
      for (let i = 0; i < paths.length; i += 100) {
        const slice = paths.slice(i, i + 100);
        const include = new vscode.RelativePattern(root, slice.length === 1 ? slice[0] : `{${slice.join(',')}}`);
        const patterns = Object.entries(excludesFor(root.uri)).filter(([, enabled]) => enabled).map(([pattern]) => pattern);
        for (const file of await vscode.workspace.findFiles(include, patterns.length ? `{${patterns.join(',')}}` : undefined)) {
          if (vscode.workspace.getWorkspaceFolder(file)?.uri.toString() === root.uri.toString()) eligible.add(file.toString());
        }
      }
    }));
    return eligible;
  }
  const watchPending = new Map<string, vscode.Uri>();
  let watchTimer: NodeJS.Timeout | undefined;
  let watchRun: Promise<void> = Promise.resolve();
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

  async function runIndexing(force: boolean = false) {
    const previous = indexingRun;
    const current = previous.catch(() => { }).then(() => runIndexingNow(force));
    indexingRun = current;
    return current;
  }

  async function runIndexingNow(force: boolean = false) {
    if (!store.isActive) return;
    const config = getConfiguration();
    const concurrency = config.get<number>('indexingConcurrency', 6);

    await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: "Python Inheritance Indexing",
      cancellable: true
    }, async (progress, token) => {
      const startTime = Date.now();
      const allFiles = await findPythonFiles(token);
      if (token.isCancellationRequested || !store.isActive) return;
      const eligible = new Set(allFiles.map(file => file.toString()));
      eligibleWorkspaceFiles = eligible;
      for (const file of allFiles) {
        const data = store.getSaved(file);
        if (data && !data.workspaceIndexed) { data.workspaceIndexed = true; store.changed(file.toString()); }
      }
      const changedFiles = new Set<string>();
      const stale = new Set<string>();
      for (const [uri, data] of store.entries()) {
        if (data.workspaceIndexed && !eligible.has(uri)) stale.add(uri);
      }
      if (stale.size) {
        for (const uri of stale) { invalidateTargets(uri); store.delete(vscode.Uri.parse(uri)); changedFiles.add(uri); }
        for (const [uri, data] of store.entries()) {
          let changed = false;
          for (const cls of data.classes) for (const base of cls.bases) {
            if (stale.has(base.uri)) {
              base.uri = ''; base.name = base.originalName || base.name; base.resolution = undefined; base.targetId = undefined; changed = true;
            }
          }
          if (changed) store.changed(uri);
        }
      }
      outputChannel.info(`Found ${allFiles.length} files. Starting discovery...`);

      const discoveryStart = Date.now();
      const filesToIndex: vscode.Uri[] = [];
      const fileStats = new Map<string, number>();
      const fileEpochs = new Map<string, number>();

      const statTasks = allFiles.map(file => async () => {
        if (token.isCancellationRequested) return;
        try {
          const stat = await vscode.workspace.fs.stat(file);
          fileStats.set(file.toString(), stat.mtime);
          fileEpochs.set(file.toString(), epoch(file.toString()));
          if (force || !store.getSaved(file) || store.getSaved(file)!.mtime !== stat.mtime) {
            filesToIndex.push(file);
          }
        } catch (e) { }
      });

      await limitConcurrency(statTasks, 100);
      if (!store.isActive) return;
      const totalToIndex = filesToIndex.length;

      if (totalToIndex > 0) {
        outputChannel.info(`[1/2] Discovering ${totalToIndex} project files...`);
        const projectTasks = filesToIndex.map(file => async () => {
          if (token.isCancellationRequested || openDocument(file)?.isDirty) return;
          try {
            const data = await analyzeFile(file, true);
            if (data) {
              const after = await vscode.workspace.fs.stat(file);
              const before = fileStats.get(file.toString());
              if (after.mtime !== before || epoch(file.toString()) !== fileEpochs.get(file.toString()) || openDocument(file)?.isDirty) return;
              data.mtime = openDocument(file)?.isDirty ? 0 : before || 0;
              data.workspaceIndexed = true;
              invalidateTargets(file.toString());
              if (commitAnalysis(file, data)) changedFiles.add(file.toString());
            }
          } catch (error) { outputChannel.error(`Failed to index ${file.toString()}: ${error}`); }
        });

        let lastReportedProgress = 0;
        await limitConcurrency(projectTasks, concurrency, (completed) => {
          const currentProgress = Math.round((completed / totalToIndex) * 100);
          if (currentProgress > lastReportedProgress) {
            progress.report({
              message: `[1/2] Discovery: ${currentProgress}%`,
              increment: currentProgress - lastReportedProgress
            });
            lastReportedProgress = currentProgress;
          }
          if (completed % 500 === 0) {
            outputChannel.info(`Discovery: ${completed}/${totalToIndex} files.`);
          }
        });

        if (!token.isCancellationRequested) outputChannel.info(`[1/2] Discovery phase completed.`);
      }

      if (!store.isActive) return;
      outputChannel.info(`Discovery: ${totalToIndex} files in ${Date.now() - discoveryStart}ms.`);
      const localStart = Date.now();
      const localCount = force
        ? localResolver.rebuild(store.entries(), vscode.workspace.workspaceFolders || [], eligibleWorkspaceFiles)
        : localResolver.applyChanges([...changedFiles].map(uri => [uri, store.getSaved(vscode.Uri.parse(uri))]));
      recordLocal(localCount);
      outputChannel.info(`Local resolution: ${localCount.resolved} bases in ${Date.now() - localStart}ms.`);
      await flushChanges();
      if (!store.isActive) return;
      if (vscode.window.activeTextEditor) void updateDecorations(vscode.window.activeTextEditor);
      codeLensProvider.refresh();
      if (token.isCancellationRequested) {
        outputChannel.info(`Indexing cancelled after ${Date.now() - startTime}ms.`);
      } else if (getConfiguration().get<string>('semanticResolution', 'onOpen') === 'background') {
        try { await resolvePendingBases(token, progress); }
        finally { await flushChanges(); }
        if (token.isCancellationRequested) outputChannel.info(`Indexing cancelled after ${Date.now() - startTime}ms.`);
        else outputChannel.info(`Total indexing completed in ${Date.now() - startTime}ms.`);
      } else {
        outputChannel.info(`Total indexing completed in ${Date.now() - startTime}ms.`);
        void Promise.resolve(vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: "Resolving open files..." },
          (p, t) => resolvePendingBases(t, p))).then(() => {
            codeLensProvider.refresh();
            if (vscode.window.activeTextEditor) void updateDecorations(vscode.window.activeTextEditor);
          }).catch(error => outputChannel.error(`Failed to resolve open files: ${error}`));
      }
    });
  }

  const codeLensProvider = new InheritanceCodeLensProvider();
  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider({ language: 'python' }, codeLensProvider)
  );

  if (getConfiguration().get<boolean>('indexOnStartup', true)) {
    runIndexing().catch(error => outputChannel.error(`Indexing failed: ${error}`));
  }

  function includeOnDemand(uri: vscode.Uri) {
    if (eligibleWorkspaceFiles && vscode.workspace.getWorkspaceFolder(uri) && uri.fsPath.endsWith('.py')) {
      eligibleWorkspaceFiles.add(uri.toString());
    }
  }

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
        for (const doc of openDocuments.values()) store.clearPreview(doc.uri);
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

    safeRegisterCommand('pythonInheritance.resetCache', async () => {
      await store.clear();
      vscode.window.showInformationMessage('Inheritance Cache cleared. Reload window to re-index.');
    }),

    safeRegisterCommand('pythonInheritance.reindex', async () => {
      await runIndexing(true);
    }),

    safeRegisterCommand('pythonInheritance.showTargets', async (targets: any[], title: string) => {
      if (targets.length === 0) return;

      const formatPath = (uriStr: string) => {
        const uri = vscode.Uri.parse(uriStr);
        const relPath = vscode.workspace.asRelativePath(uri);

        if (uriStr.includes('site-packages')) {
          const parts = uriStr.split('site-packages');
          return parts[parts.length - 1].replace(/^[\\\/]/, '');
        } else if (uriStr.includes('dist-packages')) {
          const parts = uriStr.split('dist-packages');
          return parts[parts.length - 1].replace(/^[\\\/]/, '');
        } else if (uriStr.includes('lib/python')) {
          const parts = uriStr.split(/lib\/python\d\.\d+/);
          return parts[parts.length - 1].replace(/^[\\\/]/, '');
        }

        return relPath;
      };

      const jumpTo = async (target: any) => {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(target.uri));
        const range = InheritanceStore.toRange(target.range);

        await vscode.window.showTextDocument(doc, {
          selection: new vscode.Range(range.start, range.start),
          preview: true
        });
      };

      if (targets.length === 1) {
        return await jumpTo(targets[0]);
      }

      const items = targets.map(t => ({
        label: `${t.className}.${t.name}`,
        description: formatPath(t.uri),
        target: t
      }));

      const selected = await vscode.window.showQuickPick(items, { title });
      if (selected) {
        await jumpTo(selected.target);
      }
    }),

    safeRegisterCommand('pythonInheritance.goToSuper', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;

      const fileData = store.get(editor.document.uri);
      if (!fileData) return;

      const cursor = editor.selection.active;
      const cls = containingClass(fileData, cursor);
      if (!cls) return;

      const mro = visibleMRO(cls);
      if (mro.length > 0) {
        const target = mro[0];
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(target.uri));
        const range = InheritanceStore.toRange(target.selectionRange);
        await vscode.window.showTextDocument(doc, {
          selection: new vscode.Range(range.start, range.start)
        });
      }
    }),

    safeRegisterCommand('pythonInheritance.goToSub', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;

      const fileData = store.get(editor.document.uri);
      if (!fileData) return;

      const cursor = editor.selection.active;
      const cls = containingClass(fileData, cursor);
      if (!cls) return;

      const subs = visibleSubclasses(cls);
      if (subs.length > 0) {
        const target = subs[0];
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(target.uri));
        const range = InheritanceStore.toRange(target.selectionRange);
        await vscode.window.showTextDocument(doc, {
          selection: new vscode.Range(range.start, range.start)
        });
      }
    })
  );
}

class InheritanceCodeLensProvider implements vscode.CodeLensProvider {
  private _onDidChangeCodeLenses: vscode.EventEmitter<void> = new vscode.EventEmitter<void>();
  public readonly onDidChangeCodeLenses: vscode.Event<void> = this._onDidChangeCodeLenses.event;

  public refresh(): void {
    this._onDidChangeCodeLenses.fire();
  }

  async provideCodeLenses(document: vscode.TextDocument, token: vscode.CancellationToken): Promise<vscode.CodeLens[]> {
    const fileData = store.get(document.uri);
    if (!fileData) return [];

    const config = vscode.workspace.getConfiguration('pythonInheritance');
    const showVars = config.get<boolean>('visualizeClassVariables', true);
    const showMethods = config.get<boolean>('visualizeMethods', true);

    const lenses: vscode.CodeLens[] = [];
    for (const node of fileData.classes) {
      const mro = visibleMRO(node);
      const subClasses = visibleDescendants(node);
      const membersByName = new Map<string, { class: ClassNode; member: ClassNode['members'][number] }[]>();
      for (const child of subClasses) {
        const seen = new Set<string>();
        for (const childMember of child.members || []) {
          if (seen.has(childMember.name)) continue;
          seen.add(childMember.name);
          const list = membersByName.get(childMember.name) || [];
          list.push({ class: child, member: childMember });
          membersByName.set(childMember.name, list);
        }
      }

      for (const member of node.members || []) {
        const isMethod = member.kind === vscode.SymbolKind.Method || member.kind === vscode.SymbolKind.Function;
        if (isMethod && !showMethods) continue;
        if (!isMethod && !showVars) continue;

        const range = InheritanceStore.toRange(member.range);
        const supers = mro
          .map(p => ({ class: p, member: p.members?.find(m => m.name === member.name) }))
          .filter(x => x.member)
          .map(x => ({ ...x.member!, uri: x.class.uri, className: x.class.className }));

        if (supers.length > 0) {
          lenses.push(new vscode.CodeLens(range, {
            title: `↑ overrides ${supers.length} base definitions`,
            command: 'pythonInheritance.showTargets',
            arguments: [supers, 'Base implementations']
          }));
        }

        const subs = (membersByName.get(member.name) || [])
          .map(x => ({ ...x.member, uri: x.class.uri, className: x.class.className }));

        if (subs.length > 0) {
          lenses.push(new vscode.CodeLens(range, {
            title: `↓ overridden in ${subs.length} subclasses`,
            command: 'pythonInheritance.showTargets',
            arguments: [subs, 'Overridden in subclasses']
          }));
        }
      }
    }
    return lenses;
  }
}
