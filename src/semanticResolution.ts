import * as vscode from 'vscode';
import { classId, ClassBase, ClassNode, FileData, InheritanceStore } from './inheritanceStore';
import { limitConcurrency } from './concurrency';
import { getConfiguration, targetVisible } from './workspaceFiles';

type PendingBase = { uri: string, data: FileData, cls: ClassNode, base: ClassBase, revision: number };

class Semaphore {
  private queue: (() => void)[] = [];
  private activeCount = 0;

  /** Создаёт семафор с максимальным числом одновременных запросов. */
  constructor(private readonly maxConcurrency: number) { }

  /** Ожидает свободный слот и занимает его. */
  async acquire(): Promise<void> {
    if (this.activeCount < this.maxConcurrency) {
      this.activeCount++;
      return;
    }
    return new Promise(resolve => this.queue.push(resolve));
  }

  /** Освобождает слот или передаёт его следующему ожидающему запросу. */
  release(): void {
    this.activeCount--;
    if (this.queue.length > 0) {
      this.activeCount++;
      const next = this.queue.shift();
      if (next) next();
    }
  }

  /** Выполняет запрос в занятом слоте и освобождает его даже при ошибке. */
  async run<T>(task: () => Thenable<T>): Promise<T> {
    await this.acquire();
    try {
      return await task();
    } finally {
      this.release();
    }
  }
}

export class SemanticResolution {
  private readonly pylanceSemaphore = new Semaphore(10);
  private readonly pendingBases = new Map<ClassBase, PendingBase>();
  private readonly pendingByUri = new Map<string, Set<ClassBase>>();
  private readonly symbolRequests = new Map<string, Promise<vscode.DocumentSymbol[] | undefined>>();
  private resolutionRun: Promise<void> = Promise.resolve();

  /** Создаёт очередь семантического разрешения с доступом к данным и операциям рабочего пространства. */
  constructor(private readonly options: {
    store: InheritanceStore;
    output: vscode.LogOutputChannel;
    /** Анализирует файл цели. Возвращает `undefined`, если актуальный снимок получить не удалось. */
    analyzeFile(uri: vscode.Uri): Promise<FileData | undefined>;
    /** Возвращает открытый документ для проверки несохранённых изменений. */
    openDocument(uri: vscode.Uri): vscode.TextDocument | undefined;
    /** Возвращает текущую ревизию файла, в том числе после закрытия документа. */
    revision(uri: vscode.Uri): number;
    /** Публикует анализ цели в графе и возвращает признак успешной записи. */
    commitTargetAnalysis(uri: vscode.Uri, data: FileData): boolean;
  }) {}

  /** Удаляет ожидающие базы файла из очереди и вспомогательного индекса по URI. */
  removeFile(uri: string): void {
    for (const base of this.pendingByUri.get(uri) || []) this.pendingBases.delete(base);
    this.pendingByUri.delete(uri);
  }

  /** Заменяет ожидающие базы файла неразрешёнными базами переданного снимка и его ревизии. */
  indexFile(uri: string, data: FileData, revision: number): void {
    this.removeFile(uri);
    const bases = new Set<ClassBase>();
    for (const cls of data.classes) for (const base of cls.bases) if (!base.uri && base.resolvePos) {
      this.pendingBases.set(base, { uri, data, cls, base, revision });
      bases.add(base);
    }
    if (bases.size) this.pendingByUri.set(uri, bases);
  }

  /**
   * Переиспользует выполняющийся запрос символов для одного URI и ревизии. После завершения результат не сохраняется.
   */
  private async symbolsFor(uri: vscode.Uri, version: number | undefined): Promise<vscode.DocumentSymbol[] | undefined> {
    const key = `${uri.toString()}#${version}`;
    let request = this.symbolRequests.get(key);
    if (!request) {
      request = Promise.resolve(this.pylanceSemaphore.run(() => vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
        'vscode.executeDocumentSymbolProvider', uri
      )));
      this.symbolRequests.set(key, request);
      request.finally(() => { if (this.symbolRequests.get(key) === request) this.symbolRequests.delete(key); }).catch(() => { });
    }
    return request;
  }

  /**
   * Следует по определениям до класса с ограничением глубины. Проверяет актуальность источника и цели и при
   * необходимости индексирует цель.
   */
  private async resolveSymbolDeeply(uri: vscode.Uri, position: vscode.Position, isCurrent: () => boolean, depth: number = 0): Promise<{ uri: vscode.Uri, range: vscode.Range } | undefined> {
    const { store, analyzeFile, openDocument, revision, commitTargetAnalysis } = this.options;
    if (depth > 4 || !isCurrent()) return undefined;

    const definitions = await this.pylanceSemaphore.run(() =>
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

    if (!targetVisible(targetUri.toString())) return undefined;
    const cached = store.getSaved(targetUri);
    const targetVersion = revision(targetUri);
    const opened = openDocument(targetUri);
    if (opened?.isDirty) return undefined;
    if (cached && cached.mtime && !opened?.isDirty) {
      try {
        const stat = await vscode.workspace.fs.stat(targetUri);
        if (!isCurrent() || !this.targetIsCurrent(targetUri, targetVersion) || store.getSaved(targetUri) !== cached) return undefined;
        if (stat.mtime === cached.mtime && cached.classes.some(cls => InheritanceStore.toRange(cls.range).contains(targetSelectionRange.start))) {
          return { uri: targetUri, range: targetSelectionRange };
        }
      } catch { /* Retry through the provider. */ }
    }
    if (!isCurrent()) return undefined;
    const symbols = await this.symbolsFor(targetUri, targetVersion);

    if (!isCurrent()) return undefined;
    if (symbols) {
      /** Рекурсивно проверяет, находится ли позиция внутри символа класса или интерфейса. */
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
        if (!this.targetIsCurrent(targetUri, targetVersion)) return undefined;
        if (store.getSaved(targetUri) === cached && targetVisible(targetUri.toString())) {
          if (!isCurrent()) return undefined;
          const data = await analyzeFile(targetUri);
          if (!isCurrent() || !this.targetIsCurrent(targetUri, targetVersion) || !data) return undefined;
          if (store.getSaved(targetUri) === cached) {
            try { data.mtime = openDocument(targetUri)?.isDirty ? 0 : (await vscode.workspace.fs.stat(targetUri)).mtime; } catch { /* External file may be virtual. */ }
            if (!isCurrent() || !this.targetIsCurrent(targetUri, targetVersion)) return undefined;
            if (store.getSaved(targetUri) === cached) {
              if (!commitTargetAnalysis(targetUri, data)) return undefined;
            }
          }
        }
        if (!isCurrent() || !this.targetIsCurrent(targetUri, targetVersion)) return undefined;
        const current = store.getSaved(targetUri);
        if (!current || !current.classes.some(cls => InheritanceStore.toRange(cls.range).contains(targetSelectionRange.start))) return undefined;
        return { uri: targetUri, range: targetSelectionRange };
      }
    }

    return this.resolveSymbolDeeply(targetUri, targetSelectionRange.start, isCurrent, depth + 1);
  }

  /** Запускает разрешение последовательно в порядке поступления запросов. Отмена проверяется во время обработки очереди. */
  async resolve(token: vscode.CancellationToken, progress: vscode.Progress<{ message?: string, increment?: number }>) {
    const previous = this.resolutionRun;
    const current = previous.catch(() => { }).then(() => this.resolvePendingBasesNow(token, progress));
    this.resolutionRun = current;
    return current;
  }

  /**
   * В режиме `background` обрабатывает все ожидающие базы, иначе — только базы, достижимые из видимых редакторов.
   * Каждую базу обрабатывает не более одного раза за запуск и планирует сохранение изменений.
   */
  private async resolvePendingBasesNow(token: vscode.CancellationToken, progress: vscode.Progress<{ message?: string, increment?: number }>) {
    const { store } = this.options;
    const attempted = new Set<ClassBase>();
    const background = getConfiguration().get<string>('semanticResolution', 'onOpen') === 'background';
    while (store.isActive && this.pendingBases.size && !token.isCancellationRequested) {
      const unique = new Map<ClassBase, PendingBase>();
      const candidates = background ? this.pendingBases.values() : this.scopedPending();
      for (const item of candidates) if (!attempted.has(item.base)) unique.set(item.base, item);
      if (!unique.size) break;
      for (const key of unique.keys()) attempted.add(key);
      try {
        await this.resolveBatch([...unique.values()], token, progress);
      } catch (error) {
        store.scheduleSave();
        throw error;
      }
    }
    store.scheduleSave();
  }

  /** Собирает классы видимых Python-редакторов и доступные по разрешённым базам классы-предки. */
  private reachableClasses(): Set<ClassNode> {
    const { store } = this.options;
    const reached = new Set<ClassNode>();
    const queue: ClassNode[] = [];
    for (const editor of vscode.window.visibleTextEditors) {
      if (editor.document.languageId !== 'python') continue;
      queue.push(...(store.get(editor.document.uri)?.classes || []));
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

  /** Перечисляет ожидающие базы классов, достижимых из видимых редакторов. */
  private *scopedPending(): IterableIterator<PendingBase> {
    for (const cls of this.reachableClasses()) {
      for (const base of this.pendingByUri.get(cls.uri) || []) {
        const item = this.pendingBases.get(base);
        if (item?.cls === cls) yield item;
      }
    }
  }

  /** Проверяет неизменность сохранённого источника, ревизию, отсутствие несохранённых правок и отмену. */
  private sourceIsCurrent(item: PendingBase, uri: vscode.Uri, token: vscode.CancellationToken): boolean {
    const { store, openDocument, revision } = this.options;
    return store.isActive && !token.isCancellationRequested && store.getSaved(uri) === item.data &&
      !openDocument(uri)?.isDirty && revision(uri) === item.revision;
  }

  /** Проверяет ревизию цели и отсутствие несохранённых правок. */
  private targetIsCurrent(uri: vscode.Uri, version: number): boolean {
    return !this.options.openDocument(uri)?.isDirty && this.options.revision(uri) === version;
  }

  /** Ищет класс по позиции, предпочитая диапазон имени, затем самый вложенный содержащий класс. */
  private classAtLocation(uri: vscode.Uri, position: vscode.Position): ClassNode | undefined {
    const classes = this.options.store.getSaved(uri)?.classes || [];
    return classes.find(cls => InheritanceStore.toRange(cls.selectionRange).contains(position)) ||
      classes.filter(cls => InheritanceStore.toRange(cls.range).contains(position))
        .sort((a, b) => b.range.startLine - a.range.startLine || b.range.startChar - a.range.startChar)[0];
  }

  /** Параллельно разрешает пакет баз, обновляет их ссылки и помечает изменённые файлы для сохранения. */
  private async resolveBatch(pendingList: PendingBase[], token: vscode.CancellationToken, progress: vscode.Progress<{ message?: string, increment?: number }>) {
    const { store, output: outputChannel, openDocument } = this.options;
    const total = pendingList.length;
    if (total === 0) return;

    outputChannel.info(`Starting background resolution for ${total} bases...`);

    const changedUris = new Set<string>();
    const tasks = pendingList.map(item => async () => {
      if (token.isCancellationRequested || !store.isActive) return;

      const sourceBase = item.base;
      const itemUri = vscode.Uri.parse(item.uri);
      if (!this.sourceIsCurrent(item, itemUri, token) || sourceBase.uri || !sourceBase.resolvePos) return;
      /** Проверяет актуальность текущего источника на протяжении асинхронного разрешения. */
      const isCurrent = () => this.sourceIsCurrent(item, itemUri, token);
      const deepDef = await this.resolveSymbolDeeply(itemUri, new vscode.Position(sourceBase.resolvePos.line, sourceBase.resolvePos.character), isCurrent);
      if (deepDef && targetVisible(deepDef.uri.toString()) && isCurrent()) {
        if (openDocument(deepDef.uri)?.isDirty) return;
        const target = this.classAtLocation(deepDef.uri, deepDef.range.start);
        if (!target) return;
        sourceBase.originalName ||= sourceBase.name;
        sourceBase.uri = deepDef.uri.toString();
        sourceBase.name = target.className;
        sourceBase.resolution = 'semantic';
        sourceBase.targetId = classId(target);
        changedUris.add(item.uri);
        this.pendingBases.delete(sourceBase); this.pendingByUri.get(item.uri)?.delete(sourceBase);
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
}
