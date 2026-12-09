import * as path from 'path';
import * as vscode from 'vscode';
import { ClassNode, InheritanceStore } from './inheritanceStore';
import { visibleDescendants, visibleMRO } from './inheritanceQueries';
import { getConfiguration } from './workspaceFiles';

/** Определяет, отображается ли тип символа как метод. */
function isMethod(kind: number): boolean {
  return kind === vscode.SymbolKind.Method || kind === vscode.SymbolKind.Function;
}

/** Проверяет видимость элемента по настройкам методов и переменных. */
function memberVisible(kind: number, showMethods: boolean, showVars: boolean): boolean {
  return isMethod(kind) ? showMethods : showVars;
}

type Member = ClassNode['members'][number];
type MemberTarget = { class: ClassNode; member: Member };

/** Для каждого имени индексирует первое объявление в каждом классе, сохраняя порядок классов. */
function indexMembers(classes: ClassNode[]): Map<string, MemberTarget[]> {
  const result = new Map<string, MemberTarget[]>();
  for (const cls of classes) {
    const seen = new Set<string>();
    for (const member of cls.members || []) {
      if (seen.has(member.name)) continue;
      seen.add(member.name);
      const entries = result.get(member.name) || [];
      entries.push({ class: cls, member });
      result.set(member.name, entries);
    }
  }
  return result;
}

type DecorationGroup = 'overrides' | 'overridden' | 'both' | 'overridesVar' | 'overriddenVar' | 'bothVar';

export class InheritanceView implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly onChange = new vscode.EventEmitter<void>();
  public readonly onDidChangeCodeLenses: vscode.Event<void> = this.onChange.event;
  private readonly decorations: Record<DecorationGroup, vscode.TextEditorDecorationType>;

  /** Создаёт типы декораций и связывает представление с хранилищем. */
  constructor(context: vscode.ExtensionContext, private readonly store: InheritanceStore) {
    /** Создаёт тип декорации для значка из ресурсов расширения. */
    const decoration = (name: string) => vscode.window.createTextEditorDecorationType({
      gutterIconPath: context.asAbsolutePath(path.join('resources', name)),
      gutterIconSize: 'contain'
    });
    this.decorations = {
      overrides: decoration('overrides.svg'), overridden: decoration('overridden.svg'), both: decoration('both.svg'),
      overridesVar: decoration('overrides_var.svg'), overriddenVar: decoration('overridden_var.svg'), bothVar: decoration('both_var.svg')
    };
  }

  /** Уведомляет VS Code об изменении CodeLens. */
  public refresh(): void { this.onChange.fire(); }

  /** Освобождает событие и созданные типы декораций. */
  public dispose(): void {
    this.onChange.dispose();
    for (const decoration of Object.values(this.decorations)) decoration.dispose();
  }

  /** Обновляет декорации Python-редактора по уже проиндексированным данным. */
  public render(editor: vscode.TextEditor): void {
    if (editor.document.languageId !== 'python') return;
    const config = getConfiguration();
    const showVars = config.get<boolean>('visualizeClassVariables', true);
    const showMethods = config.get<boolean>('visualizeMethods', true);
    const fileData = this.store.get(editor.document.uri);
    if (!fileData) return;
    const ranges: Record<DecorationGroup, vscode.Range[]> = {
      overrides: [], overridden: [], both: [], overridesVar: [], overriddenVar: [], bothVar: []
    };
    for (const node of fileData.classes) {
      const mro = visibleMRO(this.store, node);
      const subClasses = visibleDescendants(this.store, node);
      const overriddenNames = new Set(subClasses.flatMap(s => (s.members || []).map(m => m.name)));
      for (const member of node.members || []) {
        const method = isMethod(member.kind);
        if (!memberVisible(member.kind, showMethods, showVars)) continue;
        const isOverride = mro.some(p => p.members?.some(pm => pm.name === member.name));
        const isOverridden = overriddenNames.has(member.name);
        const group = isOverride && isOverridden ? (method ? 'both' : 'bothVar')
          : isOverride ? (method ? 'overrides' : 'overridesVar')
          : isOverridden ? (method ? 'overridden' : 'overriddenVar') : undefined;
        if (group) ranges[group].push(InheritanceStore.toRange(member.selectionRange));
      }
    }
    for (const group of Object.keys(this.decorations) as DecorationGroup[]) {
      editor.setDecorations(this.decorations[group], ranges[group]);
    }
  }

  /** Строит ссылки на видимые определения предков и потомков. При отсутствии данных возвращает пустой список. */
  public async provideCodeLenses(document: vscode.TextDocument, _token: vscode.CancellationToken): Promise<vscode.CodeLens[]> {
    const fileData = this.store.get(document.uri);
    if (!fileData) return [];
    const config = getConfiguration();
    const showVars = config.get<boolean>('visualizeClassVariables', true);
    const showMethods = config.get<boolean>('visualizeMethods', true);
    const lenses: vscode.CodeLens[] = [];
    for (const node of fileData.classes) {
      const mro = visibleMRO(this.store, node);
      const subClasses = visibleDescendants(this.store, node);
      const supersByName = indexMembers(mro);
      const subsByName = indexMembers(subClasses);
      for (const member of node.members || []) {
        if (!memberVisible(member.kind, showMethods, showVars)) continue;
        const range = InheritanceStore.toRange(member.range);
        const supers = (supersByName.get(member.name) || [])
          .map(x => ({ ...x.member, uri: x.class.uri, className: x.class.className }));
        if (supers.length > 0) lenses.push(new vscode.CodeLens(range, {
          title: `↑ overrides ${supers.length} base definitions`,
          command: 'pythonInheritance.showTargets', arguments: [supers, 'Base implementations']
        }));
        const subs = (subsByName.get(member.name) || [])
          .map(x => ({ ...x.member, uri: x.class.uri, className: x.class.className }));
        if (subs.length > 0) lenses.push(new vscode.CodeLens(range, {
          title: `↓ overridden in ${subs.length} subclasses`,
          command: 'pythonInheritance.showTargets', arguments: [subs, 'Overridden in subclasses']
        }));
      }
    }
    return lenses;
  }
}
