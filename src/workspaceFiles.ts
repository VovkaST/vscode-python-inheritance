import * as path from 'path';
import * as vscode from 'vscode';

const DEFAULT_EXCLUDES: Record<string, boolean> = {
  '**/.git/**': true, '**/node_modules/**': true, '**/.venv/**': true,
  '**/venv/**': true, '**/.tox/**': true, '**/.nox/**': true,
  '**/__pycache__/**': true
};

/** Возвращает настройки расширения без привязки к отдельной папке. */
export function getConfiguration() { return vscode.workspace.getConfiguration('pythonInheritance'); }

/**
 * При отключённом анализе внешних библиотек цель видна, если она находится
 * в рабочей папке вне исключённых каталогов виртуальных окружений.
 */
export function targetVisible(uri: string, allowExternal = vscode.workspace.getConfiguration('pythonInheritance').get<boolean>('analyzeExternalLibraries', true)): boolean {
  if (allowExternal) return true;
  const target = vscode.Uri.parse(uri);
  const root = vscode.workspace.getWorkspaceFolder(target);
  if (!root) return false;
  const config = vscode.workspace.getConfiguration('pythonInheritance', root.uri);
  const excludes = { ...DEFAULT_EXCLUDES, ...config.get<Record<string, boolean>>('exclude', {}) };
  const parts = path.relative(root.uri.fsPath, target.fsPath).replace(/\\/g, '/').split('/');
  return !['.venv', 'venv', '.tox', '.nox'].some(part => excludes[`**/${part}/**`] && parts.includes(part));
}

/** Объединяет исключения расширения и включённые шаблоны `files.exclude` и `search.exclude` для корня. */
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

/** Формирует glob включённых исключений или `undefined`, если исключений нет. */
function excludeGlob(root: vscode.Uri): string | undefined {
  const patterns = Object.entries(excludesFor(root)).filter(([, enabled]) => enabled).map(([pattern]) => pattern);
  return patterns.length ? `{${patterns.join(',')}}` : undefined;
}

/** Проверяет принадлежность URI ближайшему корню рабочей области. */
function belongsToRoot(uri: vscode.Uri, root: vscode.WorkspaceFolder): boolean {
  return vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() === root.uri.toString();
}

/** Ищет Python-файлы по всем корням с учётом исключений и удаляет дубликаты URI. */
export async function findPythonFiles(token: vscode.CancellationToken): Promise<vscode.Uri[]> {
  const roots = vscode.workspace.workspaceFolders || [];
  const files = await Promise.all(roots.map(root => {
    const exclude = excludeGlob(root.uri);
    const include = new vscode.RelativePattern(root, '**/*.py');
    return vscode.workspace.findFiles(include, exclude, undefined, token).then(uris =>
      uris.filter(uri => belongsToRoot(uri, root)));
  }));
  return [...new Map(files.flat().map(uri => [uri.toString(), uri])).values()];
}

/**
 * Проверяет кандидатов поиском VS Code с исключениями каждого корня.
 * Запросы группируются по корню и ограничиваются сотней путей.
 */
export async function eligibleFiles(uris: vscode.Uri[]): Promise<Set<string>> {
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
      for (const file of await vscode.workspace.findFiles(include, excludeGlob(root.uri))) {
        if (belongsToRoot(file, root)) eligible.add(file.toString());
      }
    }
  }));
  return eligible;
}
