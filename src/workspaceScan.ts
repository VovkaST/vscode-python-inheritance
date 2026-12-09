import * as vscode from 'vscode';
import { FileData, InheritanceStore } from './inheritanceStore';
import { LocalResolver, LocalResolution } from './localResolver';
import { InheritanceView } from './inheritanceView';
import { getConfiguration, findPythonFiles } from './workspaceFiles';
import { limitConcurrency } from './concurrency';

/**
 * Создаёт последовательный запуск полного сканирования рабочей области.
 * Зависимости передаются координатором, чтобы сканирование использовало общий индекс и ревизии.
 */
export function createWorkspaceScan(options: {
  store: InheritanceStore; outputChannel: vscode.LogOutputChannel; localResolver: LocalResolver;
  recordLocal(result: LocalResolution): void; flushChanges(): Promise<void>;
  invalidateTargets(key: string): void; epoch(key: string): number;
  openDocument(uri: vscode.Uri): vscode.TextDocument | undefined;
  analyzeFile(uri: vscode.Uri, disk?: boolean): Promise<FileData | undefined>;
  commitAnalysis(uri: vscode.Uri, data: FileData): boolean;
  codeLensProvider: InheritanceView; updateDecorations(editor: vscode.TextEditor): Promise<void>;
  resolvePendingBases(token: vscode.CancellationToken, progress: vscode.Progress<{ message?: string, increment?: number }>): Promise<void>;
  setEligible(files: Set<string>): void;
}) {
  const { store, outputChannel, localResolver, recordLocal, flushChanges, invalidateTargets, epoch,
    openDocument, analyzeFile, commitAnalysis, codeLensProvider, updateDecorations, resolvePendingBases, setEligible } = options;
  let indexingRun: Promise<void> = Promise.resolve();
  /** Ставит сканирование в очередь. `force` запрашивает повторный анализ всех найденных файлов. */
  async function runIndexing(force: boolean = false) {
    const previous = indexingRun;
    const current = previous.catch(() => { }).then(() => runIndexingNow(force));
    indexingRun = current;
    return current;
  }

  /**
   * Сверяет файлы с индексом, проверяет `mtime` и файловые события, затем обновляет связи и кэш.
   * Учитывает отмену и не сохраняет данные изменённых открытых документов.
   */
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
      setEligible(eligible);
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
        ? localResolver.rebuild(store.entries(), vscode.workspace.workspaceFolders || [], eligible)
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
  return runIndexing;
}
