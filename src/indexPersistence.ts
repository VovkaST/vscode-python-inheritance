import * as vscode from 'vscode';
import { randomUUID } from 'crypto';
import type { FileData } from './inheritanceStore';

const LEGACY_KEY = 'pythonInheritanceGraph';
const SNAPSHOT = 'snapshot.json';
const BATCH_LIMIT = 32;

type Snapshot = { schema: 1; generation: string; files: Record<string, FileData> };
type Batch = { schema: 1; generation: string; sequence: number; changes: [string, FileData | null][] };

/** Проверяет необходимые для чтения поля сохранённых данных файла. */
function validFileData(value: unknown): value is FileData {
  if (!value || typeof value !== 'object') return false;
  const data = value as FileData;
  return typeof data.mtime === 'number' && Number.isFinite(data.mtime) && Array.isArray(data.classes)
    && data.classes.every(node => node && typeof node === 'object' && typeof node.uri === 'string'
      && typeof node.className === 'string' && Array.isArray(node.bases) && Array.isArray(node.members)
      && node.bases.every(base => base && typeof base === 'object' && typeof base.name === 'string' && typeof base.uri === 'string')
      && node.members.every(member => member && typeof member === 'object' && typeof member.name === 'string'));
}

export class IndexPersistence {
  private readonly directory: vscode.Uri | undefined;
  private generation: string | undefined;
  private sequence = 0;
  private initialized = false;
  private needsSnapshot = false;

  /** Выбирает каталог индекса в хранилище рабочей области, если он доступен. */
  constructor(private readonly context: vscode.ExtensionContext) {
    this.directory = context.storageUri && vscode.Uri.joinPath(context.storageUri, 'inheritance-index');
  }

  /** Формирует URI файла внутри каталога индекса. */
  private uri(name: string): vscode.Uri {
    return vscode.Uri.joinPath(this.directory!, name);
  }

  /** Определяет ошибку отсутствующего файла VS Code. */
  private missing(error: unknown): boolean {
    return error instanceof vscode.FileSystemError && error.code === 'FileNotFound';
  }

  /** Читает и разбирает JSON-файл индекса. Ошибки передаются вызывающему коду. */
  private async read(name: string): Promise<unknown> {
    const bytes = await vscode.workspace.fs.readFile(this.uri(name));
    return JSON.parse(Buffer.from(bytes).toString('utf8')) as unknown;
  }

  /** Записывает JSON через временный файл и переименование. При ошибке пытается удалить временный файл. */
  private async writeAtomic(name: string, json: string): Promise<void> {
    const temporary = this.uri(`temp-${randomUUID()}.json`);
    try {
      await vscode.workspace.fs.writeFile(temporary, Buffer.from(json, 'utf8'));
      await vscode.workspace.fs.rename(temporary, this.uri(name), { overwrite: true });
    } catch (error) {
      try { await vscode.workspace.fs.delete(temporary); } catch { /* Временный файл можно удалить позже. */ }
      throw error;
    }
  }

  /** Читает данные старой схемы из состояния рабочей области или возвращает пустую карту. */
  private legacy(): Map<string, FileData> {
    const stored = this.context.workspaceState.get<{ schema: number; files: Record<string, FileData> }>(LEGACY_KEY);
    return stored?.schema === 3 && stored.files && typeof stored.files === 'object'
      ? new Map(Object.entries(stored.files)) : new Map();
  }

  /** Сериализует полный снимок для указанного поколения. */
  private snapshot(generation: string, entries: ReadonlyMap<string, FileData>): string {
    return JSON.stringify({ schema: 1, generation, files: Object.fromEntries(entries) } satisfies Snapshot);
  }

  /** Удаляет временные файлы и пакеты изменений других поколений. */
  private async cleanup(generation: string): Promise<void> {
    const files = await vscode.workspace.fs.readDirectory(this.directory!);
    for (const [name] of files) {
      if (name.startsWith('temp-') || (name.startsWith('batch-') && !name.startsWith(`batch-${generation}-`))) {
        try {
          await vscode.workspace.fs.delete(this.uri(name));
        } catch (error) {
          if (!this.missing(error)) throw error;
        }
      }
    }
  }

  /** Пытается очистить устаревшие файлы, не прерывая сохранение при ошибке. */
  private async cleanupBestEffort(generation: string): Promise<void> {
    try { await this.cleanup(generation); } catch { /* Старое поколение больше не читается. */ }
  }

  /**
   * Загружает снимок и последовательные пакеты. При отсутствии снимка использует старое хранилище. При повреждении
   * возвращает пустую карту и помечает необходимость нового снимка при сохранении.
   */
  public async load(): Promise<Map<string, FileData>> {
    if (!this.directory) {
      this.initialized = true;
      return this.legacy();
    }
    let raw: unknown;
    try {
      raw = await this.read(SNAPSHOT);
    } catch (error) {
      if (this.missing(error)) {
        this.needsSnapshot = true;
        this.initialized = true;
        return this.legacy();
      }
      if (error instanceof SyntaxError) {
        this.needsSnapshot = true;
        this.initialized = true;
        return new Map();
      }
      throw error;
    }
    const snapshot = raw as Snapshot;
    if (!snapshot || snapshot.schema !== 1 || typeof snapshot.generation !== 'string' || !snapshot.files || typeof snapshot.files !== 'object' || Array.isArray(snapshot.files)) {
      this.needsSnapshot = true;
      this.initialized = true;
      return new Map();
    }
    if (!Object.values(snapshot.files).every(validFileData)) {
      this.needsSnapshot = true;
      this.initialized = true;
      return new Map();
    }
    const entries = new Map(Object.entries(snapshot.files));
    const names = (await vscode.workspace.fs.readDirectory(this.directory))
      .map(([name]) => name)
      .filter(name => name.startsWith(`batch-${snapshot.generation}-`))
      .sort();
    let sequence = 0;
    try {
      for (const name of names) {
        const batch = await this.read(name) as Batch;
        const expectedName = `batch-${snapshot.generation}-${String(sequence + 1).padStart(10, '0')}.json`;
        if (name !== expectedName || !batch || batch.schema !== 1 || batch.generation !== snapshot.generation || batch.sequence !== sequence + 1 || !Array.isArray(batch.changes)) {
          throw new SyntaxError('Invalid inheritance index batch');
        }
        for (const change of batch.changes) {
          if (!Array.isArray(change) || change.length !== 2 || typeof change[0] !== 'string' || (change[1] !== null && !validFileData(change[1]))) {
            throw new SyntaxError('Invalid inheritance index change');
          }
          if (change[1] === null) entries.delete(change[0]);
          else entries.set(change[0], change[1]);
        }
        sequence++;
      }
    } catch (error) {
      if (!(error instanceof SyntaxError) && !this.missing(error)) throw error;
      this.needsSnapshot = true;
      this.initialized = true;
      return new Map();
    }
    this.generation = snapshot.generation;
    this.sequence = sequence;
    this.needsSnapshot = false;
    this.initialized = true;
    await this.cleanupLegacy();
    return entries;
  }

  /** Пытается удалить старое состояние после успешной записи или чтения файлового индекса. */
  private async cleanupLegacy(): Promise<void> {
    try {
      if (this.context.workspaceState.get(LEGACY_KEY) !== undefined) {
        await this.context.workspaceState.update(LEGACY_KEY, undefined);
      }
    } catch { /* Файловый snapshot уже является источником истины. */ }
  }

  /**
   * Сохраняет переданные данные пакетом либо создаёт полный снимок. Требует предварительной загрузки. Значение
   * `undefined` в `changes` означает удаление. Черновики исключает вызывающее хранилище.
   */
  public async save(entries: ReadonlyMap<string, FileData>, changes: ReadonlyMap<string, FileData | undefined>): Promise<void> {
    // Store вызывает save только после завершения load.
    if (!this.initialized) throw new Error('Inheritance index has not been loaded');
    if (!this.needsSnapshot && changes.size === 0) return;
    if (!this.directory) {
      const files = Object.fromEntries(entries);
      const stored = JSON.parse(JSON.stringify({ schema: 3, version: this.context.extension.packageJSON.version, files }));
      await this.context.workspaceState.update(LEGACY_KEY, stored);
      return;
    }
    if (this.needsSnapshot || this.sequence >= BATCH_LIMIT) {
      const generation = randomUUID();
      const snapshot = this.snapshot(generation, entries);
      await vscode.workspace.fs.createDirectory(this.directory);
      await this.writeAtomic(SNAPSHOT, snapshot);
      this.generation = generation;
      this.sequence = 0;
      this.needsSnapshot = false;
      await this.cleanupLegacy();
      await this.cleanupBestEffort(generation);
      return;
    }
    if (changes.size === 0) return;
    const sequence = this.sequence + 1;
    const serializedChanges = JSON.stringify(Array.from(changes, ([uri, data]) => [uri, data ?? null]));
    const batch = `{"schema":1,"generation":${JSON.stringify(this.generation)},"sequence":${sequence},"changes":${serializedChanges}}`;
    await this.writeAtomic(`batch-${this.generation}-${String(sequence).padStart(10, '0')}.json`, batch);
    this.sequence = sequence;
  }

  /** Записывает пустое поколение индекса или очищает старое хранилище. */
  public async clear(): Promise<void> {
    if (!this.directory) {
      await this.context.workspaceState.update(LEGACY_KEY, undefined);
      this.initialized = true;
      return;
    }
    await vscode.workspace.fs.createDirectory(this.directory);
    const generation = randomUUID();
    await this.writeAtomic(SNAPSHOT, this.snapshot(generation, new Map()));
    this.generation = generation;
    this.sequence = 0;
    this.initialized = true;
    this.needsSnapshot = false;
    await this.cleanupLegacy();
    await this.cleanupBestEffort(generation);
  }
}
