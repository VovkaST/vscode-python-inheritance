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
}

export interface ClassNode {
  uri: string;
  className: string;
  range: SerializedRange;
  selectionRange: SerializedRange;
  members: { name: string, kind: number, range: SerializedRange, selectionRange: SerializedRange }[];
  bases: ClassBase[];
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
  private reverse = new Map<string, Set<ClassNode>>();
  private fileEdges = new Map<string, { key: string; node: ClassNode }[]>();
  private dirty = new Map<string, number>();
  private generation = 0;
  private flushRun: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private disabled = false;
  private persistenceAvailable = true;
  public get isActive(): boolean { return !this.disabled; }
  private readonly persistence: IndexPersistence;
  public readonly version: string;

  constructor(context: vscode.ExtensionContext) {
    this.version = context.extension.packageJSON.version;
    this.persistence = new IndexPersistence(context);
  }

  public async load(): Promise<void> {
    try {
      this.cache = await this.persistence.load();
      for (const uri of this.cache.keys()) this.reindex(uri);
    } catch (error) {
      this.persistenceAvailable = false;
      throw error;
    }
  }

  private edgeKey(uri: string, name: string): string { return JSON.stringify([uri, name]); }

  private reindex(uri: string): void {
    for (const edge of this.fileEdges.get(uri) || []) {
      const nodes = this.reverse.get(edge.key);
      nodes?.delete(edge.node);
      if (!nodes?.size) this.reverse.delete(edge.key);
    }
    const edges: { key: string; node: ClassNode }[] = [];
    for (const node of this.cache.get(uri)?.classes || []) for (const base of node.bases) {
      if (!base.uri) continue;
      const key = this.edgeKey(base.uri, base.name);
      let nodes = this.reverse.get(key);
      if (!nodes) this.reverse.set(key, nodes = new Set());
      nodes.add(node);
      edges.push({ key, node });
    }
    if (edges.length) this.fileEdges.set(uri, edges);
    else this.fileEdges.delete(uri);
  }

  public changed(uri: string): void {
    if (this.disabled) return;
    this.reindex(uri);
    this.dirty.set(uri, ++this.generation);
  }

  public scheduleSave(): void {
    if (this.disabled) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.save().catch(error => console.error('Failed to save inheritance cache:', error));
    }, 200);
  }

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

  public async clear(): Promise<void> {
    this.disabled = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    await this.flushRun.catch(() => { });
    try {
      await this.persistence.clear();
      this.cache.clear(); this.reverse.clear(); this.fileEdges.clear(); this.dirty.clear();
    } catch (error) {
      this.disabled = false;
      if (this.dirty.size) this.scheduleSave();
      throw error;
    }
  }

  public entries(): IterableIterator<[string, FileData]> { return this.cache.entries(); }
  public get(uri: vscode.Uri): FileData | undefined { return this.cache.get(uri.toString()); }
  public delete(uri: vscode.Uri): void {
    if (this.disabled) return;
    const key = uri.toString();
    if (this.cache.delete(key)) this.changed(key);
  }
  public set(uri: vscode.Uri, data: FileData): void {
    if (this.disabled) return;
    const key = uri.toString();
    this.cache.set(key, data); this.changed(key);
  }

  /**
   * Finds all parents of a class (recursive)
   */
  public getFullMRO(uri: string, className: string, visible: (uri: string) => boolean = () => true): ClassNode[] {
    const mro: ClassNode[] = [];
    const visited = new Set<string>();
    const queue: { uri: string, name: string }[] = [{ uri, name: className }];

    while (queue.length > 0) {
      const current = queue.shift()!;
      const key = `${current.uri}#${current.name}`;
      if (visited.has(key)) continue;
      visited.add(key);

      if (!visible(current.uri)) continue;
      const fileData = this.cache.get(current.uri);
      if (fileData) {
        const node = fileData.classes.find(c => c.className === current.name);
        if (node) {
          if (key !== `${uri}#${className}`) {
            mro.push(node);
          }
          for (const base of node.bases) {
            queue.push({ uri: base.uri, name: base.name });
          }
        }
      }
    }
    return mro;
  }

  /**
   * Finds all direct subclasses of a class
   */
  public getSubclasses(uri: string, className: string): ClassNode[] {
    return [...(this.reverse.get(this.edgeKey(uri, className)) || [])];
  }

  public getDescendants(uri: string, className: string, visible: (uri: string) => boolean = () => true): ClassNode[] {
    const root = this.edgeKey(uri, className);
    const visited = new Set([root]);
    const emitted = new Set<ClassNode>();
    const result: ClassNode[] = [];
    const queue = [{ uri, name: className }];
    for (let i = 0; i < queue.length; i++) {
      for (const node of this.getSubclasses(queue[i].uri, queue[i].name)) {
        const key = this.edgeKey(node.uri, node.className);
        if (key === root || !visible(node.uri)) continue;
        if (!emitted.has(node)) { emitted.add(node); result.push(node); }
        if (!visited.has(key)) { visited.add(key); queue.push({ uri: node.uri, name: node.className }); }
      }
    }
    return result;
  }

  public static toRange(sr: SerializedRange): vscode.Range {
    return new vscode.Range(sr.startLine, sr.startChar, sr.endLine, sr.endChar);
  }

  public static fromRange(r: vscode.Range): SerializedRange {
    return {
      startLine: r.start.line,
      startChar: r.start.character,
      endLine: r.end.line,
      endChar: r.end.character
    };
  }
}
