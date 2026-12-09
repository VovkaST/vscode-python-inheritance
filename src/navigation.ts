import * as vscode from 'vscode';
import { ClassNode, FileData, InheritanceStore, SerializedRange } from './inheritanceStore';
import { visibleMRO, visibleSubclasses } from './inheritanceQueries';

/** Находит самый вложенный класс, содержащий позицию, или возвращает `undefined`. */
function containingClass(data: FileData, position: vscode.Position): ClassNode | undefined {
  return data.classes.filter(c => InheritanceStore.toRange(c.range).contains(position))
    .sort((a, b) => b.range.startLine - a.range.startLine || b.range.startChar - a.range.startChar || a.range.endLine - b.range.endLine || a.range.endChar - b.range.endChar)[0];
}

/** Находит класс под курсором активного редактора по данным хранилища. */
function activeContainingClass(store: InheritanceStore): ClassNode | undefined {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return undefined;
  const data = store.get(editor.document.uri);
  return data && containingClass(data, editor.selection.active);
}

type Target = { uri: string; range: SerializedRange; className: string; name: string };
type CommandRegistrar = (commandId: string, callback: (...args: any[]) => any) => vscode.Disposable;

/** Открывает документ в начале диапазона. `preview` задаётся только при явном значении. */
async function openTarget(uri: string, targetRange: SerializedRange, preview?: boolean): Promise<void> {
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(uri));
  const range = InheritanceStore.toRange(targetRange);
  const options: vscode.TextDocumentShowOptions = { selection: new vscode.Range(range.start, range.start) };
  if (preview !== undefined) options.preview = preview;
  await vscode.window.showTextDocument(doc, options);
}

/** Форматирует путь цели относительно проекта или каталога библиотек Python. */
function formatPath(uriStr: string): string {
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
}

/** Регистрирует команды перехода и возвращает ресурсы их регистрации для освобождения. */
export function registerNavigationCommands(store: InheritanceStore, registerCommand: CommandRegistrar): vscode.Disposable[] {
  return [
    registerCommand('pythonInheritance.showTargets', async (targets: Target[], title: string) => {
      if (targets.length === 0) return;
      if (targets.length === 1) return await openTarget(targets[0].uri, targets[0].range, true);
      const items = targets.map(t => ({ label: `${t.className}.${t.name}`, description: formatPath(t.uri), target: t }));
      const selected = await vscode.window.showQuickPick(items, { title });
      if (selected) await openTarget(selected.target.uri, selected.target.range, true);
    }),
    registerCommand('pythonInheritance.goToSuper', async () => {
      const cls = activeContainingClass(store);
      if (!cls) return;
      const target = visibleMRO(store, cls)[0];
      if (target) await openTarget(target.uri, target.selectionRange);
    }),
    registerCommand('pythonInheritance.goToSub', async () => {
      const cls = activeContainingClass(store);
      if (!cls) return;
      const target = visibleSubclasses(store, cls)[0];
      if (target) await openTarget(target.uri, target.selectionRange);
    })
  ];
}
