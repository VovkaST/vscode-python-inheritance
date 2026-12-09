import * as vscode from 'vscode';
import { FileData } from './inheritanceStore';
import { parsePython } from './pythonParser';

export class DocumentAnalysis {
  private readonly versions = new WeakMap<FileData, { uri: vscode.Uri, revision: number }>();
  private readonly revisions = new Map<string, number>();
  private readonly openDocuments = new Map((vscode.workspace.textDocuments || []).map(doc => [doc.uri.toString(), doc]));
  private readonly analyses = new Map<string, Promise<FileData | undefined>>();
  /** Возвращает текущую ревизию документа или ноль, если изменений ещё не было. */
  revision = (uri: vscode.Uri) => this.revisions.get(uri.toString()) || 0;
  /** Возвращает открытый документ по URI либо `undefined`. */
  openDocument = (uri: vscode.Uri) => this.openDocuments.get(uri.toString());
  /** Увеличивает ревизию документа, делая предыдущие результаты анализа устаревшими. */
  markChanged(uri: vscode.Uri): void {
    const key = uri.toString();
    this.revisions.set(key, (this.revisions.get(key) || 0) + 1);
  }
  /** Добавляет документ в список открытых. */
  markOpened(doc: vscode.TextDocument): void { this.openDocuments.set(doc.uri.toString(), doc); }
  /** Удаляет документ из списка открытых. */
  markClosed(doc: vscode.TextDocument): void { this.openDocuments.delete(doc.uri.toString()); }
  /** Возвращает итератор открытых документов. */
  documents(): IterableIterator<vscode.TextDocument> { return this.openDocuments.values(); }
  /** Возвращает ревизию результата анализа или ноль для неизвестного результата. */
  dataRevision(data: FileData): number { return this.versions.get(data)?.revision ?? 0; }
  /** Связывает сохранённые данные с текущей ревизией документа. */
  markCurrent(data: FileData, uri: vscode.Uri): void {
    this.versions.set(data, { uri, revision: this.revision(uri) });
  }
  /** Проверяет, что результат известен и его ревизия документа не изменилась. */
  isCurrent(data: FileData): boolean {
    const source = this.versions.get(data);
    return !!source && this.revision(source.uri) === source.revision;
  }
  /**
   * Переиспользует выполняемый анализ с теми же URI, ревизией и режимом чтения.
   * При `disk=true` сначала читает файл с диска. Устаревший результат не возвращается.
   */
  async analyzeFile(uri: vscode.Uri, disk = false): Promise<FileData | undefined> {
    const version = this.revision(uri);
    const key = `${uri.toString()}#${version}#${disk}`;
    let work = this.analyses.get(key);
    if (!work) {
      work = this.analyzeDocument(uri, version, disk);
      this.analyses.set(key, work);
      work.finally(() => { if (this.analyses.get(key) === work) this.analyses.delete(key); }).catch(() => { });
    }
    return work;
  }

  /**
   * Читает текст и разбирает Python. При несовпадении ревизии возвращает `undefined`.
   * При чтении с диска использует декодирование VS Code для другой кодировки,
   * если документ не изменён.
   */
  private async analyzeDocument(uri: vscode.Uri, version: number, disk: boolean): Promise<FileData | undefined> {
    const opened = this.openDocument(uri);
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
    if (this.revision(uri) !== version) return undefined;
    const parsed = parsePython(source, uri.toString());
    const result: FileData = { mtime: 0, classes: parsed.classes, bindings: parsed.bindings, hasErrors: parsed.hasErrors };
    this.versions.set(result, { uri, revision: version });
    return result;
  }
}
