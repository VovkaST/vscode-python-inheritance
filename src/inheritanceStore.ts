import * as vscode from 'vscode';
import type { PythonBinding } from './pythonParser';
import { IndexPersistence } from './indexPersistence';

export interface SerializedRange {
  startLine: number;
  startChar: number;
  endLine: number;
  endChar: number;
}

export interface ClassBase {
  name: string;
  uri: string;
  range: SerializedRange;
  resolvePos?: { line: number, character: number };
  fullName?: string;
  originalName?: string;
  resolution?: 'local' | 'semantic';
  targetId?: string;
}

export interface ClassNode {
  uri: string;
  className: string;
  range: SerializedRange;
  selectionRange: SerializedRange;
  members: { name: string, kind: number, range: SerializedRange, selectionRange: SerializedRange }[];
  bases: ClassBase[];
}

/** Формирует идентификатор объявления по имени и позиции внутри файла. */
export function classId(node: ClassNode): string {
  return JSON.stringify([node.className, node.selectionRange.startLine, node.selectionRange.startChar]);
}

export interface FileData {
  mtime: number;
  classes: ClassNode[];
  bindings?: PythonBinding[];
  hasErrors?: boolean;
  workspaceIndexed?: boolean;
}

export class InheritanceStore {
  private cache = new Map<string, FileData>();
  private previews = new Map<string, FileData>();
  private reverse = new Map<string, Set<ClassNode>>();
  private fileEdges = new Map<string, { key: string; node: ClassNode }[]>();
  private incoming = new Map<string, Set<string>>();
  private committedTargets = new Map<string, Set<string>>();
  private previewBases = new WeakMap<ClassBase, FileData>();
  private classIndexes = new WeakMap<FileData, { ids: Map<string, ClassNode>; names: Map<string, ClassNode[]> }>();
  private reverseOrder = new WeakMap<ClassNode, number>();
  private nextReverseOrder = 0;
  private dirty = new Map<string, number>();
  private generation = 0;
  private flushRun: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private disabled = false;
  private persistenceAvailable = true;
  /** Показывает, доступны ли обновления графа. */
  public get isActive(): boolean { return !this.disabled; }
  private readonly persistence: IndexPersistence;
  public readonly version: string;

  /** Создаёт хранилище индекса для контекста расширения. */
  constructor(context: vscode.ExtensionContext) {
    this.version = context.extension.packageJSON.version;
    this.persistence = new IndexPersistence(context);
  }

  /** Загружает сохранённые данные и восстанавливает обратные индексы. При ошибке отключает последующее сохранение. */
  public async load(): Promise<void> {
    try {
      this.cache = await this.persistence.load();
      for (const uri of this.cache.keys()) { this.reindexIncoming(uri); this.reindex(uri); }
    } catch (error) {
      this.persistenceAvailable = false;
      throw error;
    }
  }

  /** Формирует ключ связи по URI и точному идентификатору либо имени класса. */
  private edgeKey(uri: string, value: string, exact: boolean): string {
    return JSON.stringify([uri, exact ? 'id' : 'name', value]);
  }

  /** Перестраивает обратные связи файла по его текущим данным с учётом черновика. */
  private reindex(uri: string): void {
    for (const edge of this.fileEdges.get(uri) || []) {
      const nodes = this.reverse.get(edge.key);
      nodes?.delete(edge.node);
      if (!nodes?.size) this.reverse.delete(edge.key);
    }
    const edges: { key: string; node: ClassNode }[] = [];
    const effective = this.effective(uri);
    if (effective) this.classIndexes.delete(effective);
    for (const node of effective?.classes || []) {
      this.reverseOrder.set(node, this.nextReverseOrder++);
      for (const base of node.bases) {
        if (effective && this.previews.has(uri)) this.previewBases.set(base, effective);
        if (!base.uri) continue;
        const key = this.edgeKey(base.uri, base.targetId || base.name, !!base.targetId);
        let nodes = this.reverse.get(key);
        if (!nodes) this.reverse.set(key, nodes = new Set());
        nodes.add(node);
        edges.push({ key, node });
      }
    }
    if (edges.length) this.fileEdges.set(uri, edges);
    else this.fileEdges.delete(uri);
  }

  /** Перестраивает индекс ссылок из сохранённых данных файла. */
  private reindexIncoming(uri: string): void {
    for (const target of this.committedTargets.get(uri) || []) {
      const sources = this.incoming.get(target);
      sources?.delete(uri);
      if (!sources?.size) this.incoming.delete(target);
    }
    const targets = new Set<string>();
    for (const node of this.cache.get(uri)?.classes || []) for (const base of node.bases) {
      if (base.uri) targets.add(base.uri);
    }
    for (const target of targets) {
      let sources = this.incoming.get(target);
      if (!sources) this.incoming.set(target, sources = new Set());
      sources.add(uri);
    }
    if (targets.size) this.committedTargets.set(uri, targets);
    else this.committedTargets.delete(uri);
  }

  /** Отмечает изменение сохранённого файла, обновляет индексы и очередь записи. */
  public changed(uri: string): void {
    if (this.disabled) return;
    const saved = this.cache.get(uri);
    if (saved) this.classIndexes.delete(saved);
    this.reindexIncoming(uri);
    this.reindex(uri);
    this.dirty.set(uri, ++this.generation);
  }

  /** Обновляет обратные связи после изменения черновика без постановки его на сохранение. */
  public previewChanged(uri: string): void {
    if (!this.disabled) this.reindex(uri);
  }

  /** Откладывает сохранение и заменяет ранее запланированный таймер. */
  public scheduleSave(): void {
    if (this.disabled) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.save().catch(error => console.error('Failed to save inheritance cache:', error));
    }, 200);
  }

  /** Последовательно сохраняет ожидающие изменения. Повторные изменения во время записи остаются в очереди. */
  public async save(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    const work = this.flushRun.catch(() => { }).then(async () => {
      if (this.disabled || !this.persistenceAvailable) return;
      const versions = new Map(this.dirty);
      const changes = new Map<string, FileData | undefined>();
      for (const uri of versions.keys()) changes.set(uri, this.cache.get(uri));
      await this.persistence.save(this.cache, changes);
      for (const [uri, version] of versions) if (this.dirty.get(uri) === version) this.dirty.delete(uri);
    });
    this.flushRun = work;
    await work;
  }

  /** Отключает хранилище и очищает сохранённый индекс. При ошибке восстанавливает возможность работы. */
  public async clear(): Promise<void> {
    this.disabled = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    await this.flushRun.catch(() => { });
    try {
      await this.persistence.clear();
      this.cache.clear(); this.previews.clear(); this.reverse.clear(); this.fileEdges.clear(); this.incoming.clear(); this.committedTargets.clear(); this.dirty.clear();
    } catch (error) {
      this.disabled = false;
      if (this.dirty.size) this.scheduleSave();
      throw error;
    }
  }

  /** Возвращает черновик файла при его наличии, иначе сохранённые данные. */
  private effective(uri: string): FileData | undefined {
    return this.previews.get(uri) ?? this.cache.get(uri);
  }

  /** Перечисляет только сохранённые данные файлов. */
  public entries(): IterableIterator<[string, FileData]> { return this.cache.entries(); }
  /** Возвращает текущие данные файла, предпочитая черновик сохранённой версии. */
  public get(uri: vscode.Uri): FileData | undefined { return this.effective(uri.toString()); }
  /** Возвращает сохранённые данные файла без учёта черновика. */
  public getSaved(uri: vscode.Uri): FileData | undefined { return this.cache.get(uri.toString()); }
  /** Проверяет наличие черновика файла. */
  public hasPreview(uri: vscode.Uri): boolean { return this.previews.has(uri.toString()); }
  /** Устанавливает черновик и обновляет обратные связи без сохранения на диск. */
  public setPreview(uri: vscode.Uri, data: FileData): void {
    if (this.disabled) return;
    const key = uri.toString();
    this.previews.set(key, data);
    this.previewChanged(key);
  }
  /** Удаляет черновик, восстанавливает связи и сообщает, был ли он удалён. */
  public clearPreview(uri: vscode.Uri): boolean {
    if (this.disabled) return false;
    const key = uri.toString();
    const removed = this.previews.delete(key);
    if (removed) this.previewChanged(key);
    return removed;
  }
  /** Удаляет данные файла и его черновик из индекса, обновляя связи и очередь сохранения. */
  public delete(uri: vscode.Uri): void {
    if (this.disabled) return;
    const key = uri.toString();
    const previewRemoved = this.previews.delete(key);
    if (this.cache.delete(key)) this.changed(key);
    else if (previewRemoved) this.previewChanged(key);
  }
  /** Заменяет сохранённые данные файла, удаляет его черновик и отмечает изменение. */
  public set(uri: vscode.Uri, data: FileData): void {
    if (this.disabled) return;
    const key = uri.toString();
    this.previews.delete(key);
    this.cache.set(key, data); this.changed(key);
  }

  /** Возвращает URI сохранённых файлов, ссылающихся на указанный файл. */
  public getReferencingFiles(targetUri: string): readonly string[] {
    return [...(this.incoming.get(targetUri) || [])];
  }

  /** Получает или строит индекс классов снимка по идентификатору и имени. */
  private classIndex(data: FileData | undefined): { ids: Map<string, ClassNode>; names: Map<string, ClassNode[]> } {
    if (!data) return { ids: new Map(), names: new Map() };
    const existing = this.classIndexes.get(data);
    if (existing) return existing;
    const index = { ids: new Map<string, ClassNode>(), names: new Map<string, ClassNode[]>() };
    for (const node of data.classes) {
      index.ids.set(classId(node), node);
      const named = index.names.get(node.className) || [];
      named.push(node);
      index.names.set(node.className, named);
    }
    this.classIndexes.set(data, index);
    return index;
  }

  /**
   * Разрешает ссылку на базовый класс с учётом точной идентичности и неоднозначности черновика. При отсутствии
   * надёжного совпадения возвращает `undefined`.
   */
  public getClassForBase(base: ClassBase): ClassNode | undefined {
    const data = this.effective(base.uri);
    const index = this.classIndex(data);
    if (base.targetId) {
      if (this.previews.has(base.uri) && this.previewBases.get(base) !== data) {
        // Сохранённые ссылки можно перенести в черновик только при уникальном имени.
        const saved = this.classIndex(this.cache.get(base.uri)).names.get(base.name) || [];
        const matches = index.names.get(base.name) || [];
        return saved.length === 1 && classId(saved[0]) === base.targetId && matches.length === 1 ? matches[0] : undefined;
      }
      const exact = index.ids.get(base.targetId);
      return exact?.className === base.name ? exact : undefined;
    }
    const matches = index.names.get(base.name) || [];
    return matches.length === 1 ? matches[0] : undefined;
  }

  /**
   * Обходит доступных предков в ширину, исключая исходный класс и циклы. Невидимая вершина прерывает обход своей
   * ветви.
   */
  public getFullMRO(node: ClassNode, visible: (uri: string) => boolean = () => true): ClassNode[] {
    const result: ClassNode[] = [];
    /** Формирует ключ посещённой вершины с учётом файла и позиции объявления. */
    const key = (item: ClassNode) => JSON.stringify([item.uri, classId(item)]);
    const visited = new Set<string>();
    const queue = [node];
    for (let i = 0; i < queue.length; i++) {
      const current = queue[i];
      const id = key(current);
      if (visited.has(id)) continue;
      visited.add(id);
      if (!visible(current.uri)) continue;
      if (i !== 0) result.push(current);
      for (const base of current.bases) {
        const parent = this.getClassForBase(base);
        if (parent) queue.push(parent);
      }
    }
    return result;
  }

  /** Возвращает непосредственных наследников в порядке индекса, проверяя точное разрешение ссылки. */
  public getSubclasses(node: ClassNode): ClassNode[] {
    const ids = [classId(node)];
    if (this.previews.has(node.uri)) {
      const saved = this.classIndex(this.cache.get(node.uri)).names.get(node.className) || [];
      const current = this.classIndex(this.previews.get(node.uri)).names.get(node.className) || [];
      if (saved.length === 1 && current.length === 1) ids.push(classId(saved[0]));
    }
    const candidates = new Set<ClassNode>();
    for (const id of ids) for (const candidate of this.reverse.get(this.edgeKey(node.uri, id, true)) || []) candidates.add(candidate);
    for (const candidate of this.reverse.get(this.edgeKey(node.uri, node.className, false)) || []) candidates.add(candidate);
    const target = classId(node);
    return [...candidates].sort((a, b) => this.reverseOrder.get(a)! - this.reverseOrder.get(b)!).filter(candidate => candidate.bases.some(base => {
      if (base.uri !== node.uri || base.name !== node.className) return false;
      const resolved = this.getClassForBase(base);
      return resolved !== undefined && classId(resolved) === target;
    }));
  }

  /** Обходит видимых потомков в ширину без повторов. Невидимая вершина исключает свою ветвь. */
  public getDescendants(node: ClassNode, visible: (uri: string) => boolean = () => true): ClassNode[] {
    /** Формирует ключ посещённой вершины с учётом файла и позиции объявления. */
    const key = (item: ClassNode) => JSON.stringify([item.uri, classId(item)]);
    const visited = new Set([key(node)]);
    const result: ClassNode[] = [];
    const queue = [node];
    for (let i = 0; i < queue.length; i++) {
      for (const child of this.getSubclasses(queue[i])) {
        const id = key(child);
        if (visited.has(id) || !visible(child.uri)) continue;
        visited.add(id);
        result.push(child);
        queue.push(child);
      }
    }
    return result;
  }

  /** Преобразует сохранённый диапазон в диапазон VS Code. */
  public static toRange(sr: SerializedRange): vscode.Range {
    return new vscode.Range(sr.startLine, sr.startChar, sr.endLine, sr.endChar);
  }

  /** Преобразует диапазон VS Code в сериализуемый вид. */
  public static fromRange(r: vscode.Range): SerializedRange {
    return {
      startLine: r.start.line,
      startChar: r.start.character,
      endLine: r.end.line,
      endChar: r.end.character
    };
  }
}
