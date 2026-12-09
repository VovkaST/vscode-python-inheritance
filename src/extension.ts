import * as path from 'path';
import * as vscode from 'vscode';
import { ClassBase, ClassNode, FileData, InheritanceStore } from './inheritanceStore';
import { parsePython } from './pythonParser';
import { resolveLocal } from './localResolver';

let store: InheritanceStore;
let outputChannel: vscode.LogOutputChannel;
let changeTimeout: NodeJS.Timeout | undefined;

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
function visibleMRO(uri: string, name: string): ClassNode[] {
  const allowExternal = vscode.workspace.getConfiguration('pythonInheritance').get<boolean>('analyzeExternalLibraries', true);
  return allowExternal ? store.getFullMRO(uri, name) : store.getFullMRO(uri, name, target => targetVisible(target, false));
}
function visibleSubclasses(uri: string, name: string): ClassNode[] {
  const subclasses = store.getSubclasses(uri, name);
  const allowExternal = vscode.workspace.getConfiguration('pythonInheritance').get<boolean>('analyzeExternalLibraries', true);
  return allowExternal ? subclasses : subclasses.filter(node => targetVisible(node.uri, false));
}

function visibleDescendants(uri: string, name: string): ClassNode[] {
  const allowExternal = vscode.workspace.getConfiguration('pythonInheritance').get<boolean>('analyzeExternalLibraries', true);
  return store.getDescendants(uri, name, target => allowExternal || targetVisible(target, false));
}

export async function deactivate() {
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
      const mro = visibleMRO(editor.document.uri.toString(), node.className);
      const subClasses = visibleDescendants(editor.document.uri.toString(), node.className);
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
  async function flushChanges() {
    try { await store.save(); }
    catch (error) { outputChannel.error(`Failed to save inheritance cache: ${error}`); }
  }
  function recordLocal(result: ReturnType<typeof resolveLocal>) {
    for (const uri of result.changedUris) store.changed(uri);
  }
  const analysisVersions = new WeakMap<FileData, { uri: vscode.Uri, revision: number }>();
  const revisions = new Map<string, number>();
  const revision = (uri: vscode.Uri) => revisions.get(uri.toString()) || 0;
  context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(event => {
    if (event.document.languageId !== 'python' || event.contentChanges.length === 0) return;
    const key = event.document.uri.toString();
    revisions.set(key, (revisions.get(key) || 0) + 1);
  }));
  const openDocuments = new Map((vscode.workspace.textDocuments || []).map(doc => [doc.uri.toString(), doc]));
  context.subscriptions.push(vscode.workspace.onDidOpenTextDocument(doc => openDocuments.set(doc.uri.toString(), doc)));
  context.subscriptions.push(vscode.workspace.onDidCloseTextDocument(doc => openDocuments.delete(doc.uri.toString())));
  function openDocument(uri: vscode.Uri): vscode.TextDocument | undefined {
    return openDocuments.get(uri.toString());
  }

  function commitAnalysis(uri: vscode.Uri, data: FileData): boolean {
    if (!store.isActive) return false;
    const source = analysisVersions.get(data);
    if (!source || revision(source.uri) !== source.revision) return false;
    const uriStr = uri.toString();
    for (const cls of data.classes) for (const base of cls.bases) if (!base.uri && base.resolvePos) {
      pendingBases.set(base, { uri: uriStr, data, cls, base, revision: source.revision });
    }
    data.workspaceIndexed ||= store.get(uri)?.workspaceIndexed;
    store.set(uri, data);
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
    const cached = store.get(targetUri);
    const opened = openDocument(targetUri);
    if (cached && cached.mtime && !opened?.isDirty) {
      try {
        const stat = await vscode.workspace.fs.stat(targetUri);
        if (!isCurrent()) return undefined;
        if (stat.mtime === cached.mtime && cached.classes.some(cls => InheritanceStore.toRange(cls.range).contains(targetSelectionRange.start))) {
          return { uri: targetUri, range: targetSelectionRange };
        }
      } catch { /* Retry through the provider. */ }
    }
    if (!isCurrent()) return undefined;
    const targetVersion = revision(targetUri);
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
        if (revision(targetUri) !== targetVersion) return undefined;
        if (store.get(targetUri) === cached && shouldAnalyzeTarget(targetUri)) {
          if (!isCurrent()) return undefined;
          const data = await analyzeFile(targetUri);
          if (!isCurrent() || revision(targetUri) !== targetVersion || !data) return undefined;
          if (store.get(targetUri) === cached) {
            try { data.mtime = openDocument(targetUri)?.isDirty ? 0 : (await vscode.workspace.fs.stat(targetUri)).mtime; } catch { /* External file may be virtual. */ }
            if (!isCurrent() || revision(targetUri) !== targetVersion) return undefined;
            if (store.get(targetUri) === cached && !commitAnalysis(targetUri, data)) return undefined;
          }
        }
        if (!isCurrent() || revision(targetUri) !== targetVersion) return undefined;
        const current = store.get(targetUri);
        if (!current || !current.classes.some(cls => InheritanceStore.toRange(cls.range).contains(targetSelectionRange.start))) return undefined;
        return { uri: targetUri, range: targetSelectionRange };
      }
    }

    return resolveSymbolDeeply(targetUri, targetSelectionRange.start, isCurrent, depth + 1);
  }

  async function analyzeFile(uri: vscode.Uri): Promise<FileData | undefined> {
    const version = revision(uri);
    const key = `${uri.toString()}#${version}`;
    let work = analyses.get(key);
    if (!work) {
      work = analyzeDocument(uri, version);
      analyses.set(key, work);
      work.finally(() => { if (analyses.get(key) === work) analyses.delete(key); }).catch(() => { });
    }
    return work;
  }

  async function analyzeDocument(uri: vscode.Uri, version: number): Promise<FileData | undefined> {
    const opened = openDocument(uri);
    let source: string;
    if (opened) source = opened.getText();
    else {
      const bytes = await vscode.workspace.fs.readFile(uri);
      try {
        source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        const cookie = source.split(/\r?\n/, 2).join('\n').match(/coding[:=]\s*([-\w.]+)/i);
        if (cookie && !/^utf[-_]?8$/i.test(cookie[1])) throw new Error('Non-UTF-8 source');
      } catch {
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

  // Restore unresolved persisted entries once; later commits add their own entries.
  function restorePending() {
    if (!store.isActive) { pendingBases.clear(); return; }
    for (const [base, item] of pendingBases) {
      if (store.get(vscode.Uri.parse(item.uri)) !== item.data || revision(vscode.Uri.parse(item.uri)) !== item.revision || base.uri) pendingBases.delete(base);
    }
    for (const [uri, data] of store.entries()) {
      for (const cls of data.classes) for (const base of cls.bases) {
        if (!base.uri && base.resolvePos) {
          const ver = analysisVersions.get(data)?.revision ?? 0;
          if (revision(vscode.Uri.parse(uri)) === ver) pendingBases.set(base, { uri, data, cls, base, revision: ver });
        }
      }
    }
  }
  restorePending();

  async function resolvePendingBases(token: vscode.CancellationToken, progress: vscode.Progress<{ message?: string, increment?: number }>) {
    const previous = resolutionRun;
    const current = previous.catch(() => { }).then(() => resolvePendingBasesNow(token, progress));
    resolutionRun = current;
    return current;
  }

  async function resolvePendingBasesNow(token: vscode.CancellationToken, progress: vscode.Progress<{ message?: string, increment?: number }>) {
    restorePending();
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
          const targets = store.get(vscode.Uri.parse(base.uri))?.classes.filter(c => c.className === base.name) || [];
          if (targets.length === 1) queue.push(targets[0]);
        }
      }
      return reached;
    }
    while (store.isActive && pendingBases.size && !token.isCancellationRequested) {
      const reachable = background ? undefined : reachableClasses();
      const unique = new Map<ClassBase, PendingBase>();
      for (const item of pendingBases.values()) {
        if (!attempted.has(item.base) && (background || reachable?.has(item.cls))) unique.set(item.base, item);
      }
      if (!unique.size) break;
      for (const item of unique.values()) pendingBases.delete(item.base);
      for (const key of unique.keys()) attempted.add(key);
      try {
        await resolveBatch([...unique.values()], token, progress);
        if (store.isActive && token.isCancellationRequested) for (const item of unique.values()) pendingBases.set(item.base, item);
      } catch (error) {
        if (store.isActive) for (const item of unique.values()) pendingBases.set(item.base, item);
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
      if (store.get(itemUri) !== sourceData || revision(itemUri) !== item.revision || sourceBase.uri || !sourceBase.resolvePos) return;
      const isCurrent = () => store.isActive && !token.isCancellationRequested && store.get(itemUri) === sourceData && revision(itemUri) === item.revision;
      const deepDef = await resolveSymbolDeeply(itemUri, new vscode.Position(sourceBase.resolvePos.line, sourceBase.resolvePos.character), isCurrent);
      if (deepDef && targetVisible(deepDef.uri.toString()) && isCurrent()) {
        const classes = store.get(deepDef.uri)?.classes || [];
        const target = classes.find(cls => InheritanceStore.toRange(cls.selectionRange).contains(deepDef.range.start)) ||
          classes.filter(cls => InheritanceStore.toRange(cls.range).contains(deepDef.range.start))
            .sort((a, b) => b.range.startLine - a.range.startLine || b.range.startChar - a.range.startChar)[0];
        if (!target || classes.filter(cls => cls.className === target.className).length !== 1) return;
        sourceBase.originalName ||= sourceBase.name;
        sourceBase.uri = deepDef.uri.toString();
        sourceBase.name = target.className;
        sourceBase.resolution = 'semantic';
        changedUris.add(item.uri);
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
    const combined: Record<string, boolean> = { ...DEFAULT_EXCLUDES, ...custom };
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
        const data = store.get(file);
        if (data && !data.workspaceIndexed) { data.workspaceIndexed = true; store.changed(file.toString()); }
      }
      const stale = new Set<string>();
      for (const [uri, data] of store.entries()) {
        if (data.workspaceIndexed && !eligible.has(uri)) stale.add(uri);
      }
      if (stale.size) {
        for (const uri of stale) store.delete(vscode.Uri.parse(uri));
        for (const [uri, data] of store.entries()) {
          let changed = false;
          for (const cls of data.classes) for (const base of cls.bases) {
            if (stale.has(base.uri)) {
              base.uri = ''; base.name = base.originalName || base.name; base.resolution = undefined; changed = true;
            }
          }
          if (changed) store.changed(uri);
        }
      }
      outputChannel.info(`Found ${allFiles.length} files. Starting discovery...`);

      const discoveryStart = Date.now();
      const filesToIndex: vscode.Uri[] = [];
      const fileStats = new Map<string, number>();

      const statTasks = allFiles.map(file => async () => {
        if (token.isCancellationRequested) return;
        try {
          const stat = await vscode.workspace.fs.stat(file);
          fileStats.set(file.toString(), stat.mtime);
          if (force || !store.get(file) || store.get(file)!.mtime !== stat.mtime) {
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
          if (token.isCancellationRequested) return;
          const data = await analyzeFile(file);
          if (data) {
            const after = await vscode.workspace.fs.stat(file);
            const before = fileStats.get(file.toString());
            if (after.mtime !== before) return;
            data.mtime = openDocument(file)?.isDirty ? 0 : before || 0;
            data.workspaceIndexed = true;
            commitAnalysis(file, data);
          }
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
      const localCount = resolveLocal(store.entries(), vscode.workspace.workspaceFolders || [], eligibleWorkspaceFiles);
      restorePending();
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
    includeOnDemand(editor.document.uri);
    void updateDecorations(editor).then(() => {
      if (!store.isActive) return;
      const local = resolveLocal(store.entries(), vscode.workspace.workspaceFolders || [], eligibleWorkspaceFiles);
      recordLocal(local);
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

  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument(async (doc: vscode.TextDocument) => {
      if (!store.isActive || doc.languageId !== 'python') return;
      if (getConfiguration().get<string>('indexingStrategy') !== 'onSave') return;

      try {
        const data = await analyzeFile(doc.uri);
        if (!data) return;
        const stat = await vscode.workspace.fs.stat(doc.uri);
        data.mtime = doc.isDirty ? 0 : stat.mtime;
        data.workspaceIndexed = store.get(doc.uri)?.workspaceIndexed;
        includeOnDemand(doc.uri);
        if (!commitAnalysis(doc.uri, data)) return;
        recordLocal(resolveLocal(store.entries(), vscode.workspace.workspaceFolders || [], eligibleWorkspaceFiles));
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
      const cls = fileData.classes.find(c => InheritanceStore.toRange(c.range).contains(cursor));
      if (!cls) return;

      const mro = visibleMRO(editor.document.uri.toString(), cls.className);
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
      const cls = fileData.classes.find(c => InheritanceStore.toRange(c.range).contains(cursor));
      if (!cls) return;

      const subs = visibleSubclasses(editor.document.uri.toString(), cls.className);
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
      const mro = visibleMRO(document.uri.toString(), node.className);
      const subClasses = visibleDescendants(document.uri.toString(), node.className);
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
