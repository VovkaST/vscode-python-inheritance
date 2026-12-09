import * as path from 'path';
import * as vscode from 'vscode';
import { FileData } from './inheritanceStore';
import type { PythonBinding } from './pythonParser';


type Module = { root: string; uri: string; data: FileData; name: string; packageName: string; bindings: Map<string, PythonBinding[]>; uncertain: boolean };

/** Resolve only unambiguous module-level bindings; everything else stays semantic. */
export function resolveLocal(entries: IterableIterator<[string, FileData]>, roots: readonly vscode.WorkspaceFolder[], eligible?: ReadonlySet<string>): { resolved: number; changedUris: Set<string> } {
  const modules = new Map<string, Module | null>();
  const sources: Module[] = [];
  for (const [uri, data] of entries) {
    if (!data.bindings || data.hasErrors || (eligible && !eligible.has(uri))) continue;
    const parsed = vscode.Uri.parse(uri);
    const owner = vscode.workspace.getWorkspaceFolder(parsed);
    const root = owner && roots.find(r => owner.uri.toString() === r.uri.toString());
    if (!root) continue;
    const relative = path.relative(root.uri.fsPath, parsed.fsPath).replace(/\\/g, '/');
    if (relative.startsWith('../') || !relative.endsWith('.py')) continue;
    const parts = relative.slice(0, -3).split('/');
    const isInit = parts[parts.length - 1] === '__init__';
    if (isInit) parts.pop();
    const name = parts.join('.');
    const bindings = new Map<string, PythonBinding[]>();
    let uncertain = false;
    for (const b of data.bindings) {
      if (b.name === '*') uncertain = true;
      const list = bindings.get(b.name) || [];
      list.push(b); bindings.set(b.name, list);
    }
    const m: Module = { root: root.uri.toString(), uri, data, name, packageName: isInit ? name : parts.slice(0, -1).join('.'), bindings, uncertain };
    sources.push(m);
    const key = m.root + '#' + name;
    modules.set(key, modules.has(key) ? null : m);
  }
  function follow(root: string, moduleName: string, parts: string[], seen: Set<string>): { uri: string; name: string } | undefined {
    const mod = modules.get(root + '#' + moduleName);
    if (!mod || parts.length === 0 || mod.uncertain) return;
    const key = moduleName + ':' + parts.join('.');
    if (seen.has(key)) return;
    seen.add(key);
    const bindings = mod.bindings.get(parts[0]);
    if (!bindings || bindings.length !== 1) return;
    const binding = bindings[0];
    if (binding.kind === 'class') {
      if (parts.length !== 1 || mod.data.classes.filter(c => c.className === binding.name).length !== 1 || !mod.data.classes.some(c => c.className === binding.name && c.selectionRange.startLine === binding.line)) return;
      return { uri: mod.uri, name: binding.name };
    }
    if (binding.kind !== 'import') return;
    let prefix = binding.module;
    if (binding.level) {
      const segments = mod.packageName ? mod.packageName.split('.') : [];
      if (binding.level > segments.length) return;
      prefix = [...segments.slice(0, segments.length - binding.level + 1), ...(prefix ? prefix.split('.') : [])].join('.');
    }
    const suffix = parts.slice(1);
    if (!binding.imported && !binding.aliased && binding.module.startsWith(binding.name + '.')) {
      const moduleSuffix = binding.module.split('.').slice(1);
      if (!moduleSuffix.every((part, i) => suffix[i] === part)) return;
      suffix.splice(0, moduleSuffix.length);
    }
    const tail = [...(binding.imported ? [binding.imported] : []), ...suffix];
    return follow(root, prefix, tail, seen);
  }
  let resolved = 0;
  const changedUris = new Set<string>();
  for (const mod of sources) for (const cls of mod.data.classes) for (const base of cls.bases) {
    if (base.uri && base.resolution !== 'local') continue;
    const expression = base.fullName || base.originalName || base.name;
    let found: { uri: string; name: string } | undefined;
    const clsBinding = mod.bindings.get(cls.className);
    if (clsBinding?.length === 1 && clsBinding[0].kind === 'class' && clsBinding[0].line === cls.selectionRange.startLine &&
      mod.data.classes.filter(c => c.className === cls.className).length === 1 &&
      /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/.test(expression)) {
      const parts = expression.split('.');
      const first = mod.bindings.get(parts[0]);
      if (!mod.uncertain && first?.length === 1 && first[0].line < cls.range.startLine) {
        found = follow(mod.root, mod.name, parts, new Set());
      }
    }
    if (found) {
      if (base.uri !== found.uri || base.name !== found.name || base.resolution !== 'local') { changedUris.add(mod.uri); }
      base.originalName ||= base.name;
      base.uri = found.uri; base.name = found.name; base.resolution = 'local'; resolved++;
    } else if (base.resolution === 'local') {
      changedUris.add(mod.uri);
      base.uri = ''; base.resolution = undefined; base.name = base.originalName || base.name;
    }
  }
  return { resolved, changedUris };
}
