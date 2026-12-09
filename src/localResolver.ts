import * as path from 'path';
import * as vscode from 'vscode';
import { classId, FileData } from './inheritanceStore';
import type { PythonBinding } from './pythonParser';

type Module = { root: string; uri: string; data: FileData; name: string; packageName: string; bindings: Map<string, PythonBinding[]>; uncertain: boolean };
export interface LocalResolution { resolved: number; changedUris: Set<string>; affectedUris: Set<string> }

/** Индекс модулей и зависимостей локального разрешения имён. */
export class LocalResolver {
  private roots: readonly vscode.WorkspaceFolder[];
  private modules = new Map<string, Module>();
  private candidates = new Map<string, Set<string>>();
  private dependencies = new Map<string, Set<string>>();
  private dependents = new Map<string, Set<string>>();

  /** Создаёт индекс для указанных корней рабочего пространства. */
  constructor(roots: readonly vscode.WorkspaceFolder[] = []) { this.roots = roots; }
  /** Строит ключ имени модуля в пределах корня. */
  private key(root: string, name: string): string { return JSON.stringify([root, name]); }
  /**
   * Создаёт описание пригодного Python-модуля. Возвращает `undefined` при ошибках разбора или отсутствии подходящего
   * корня.
   */
  private module(uri: string, data: FileData): Module | undefined {
    if (!data.bindings || data.hasErrors) return;
    const parsed = vscode.Uri.parse(uri);
    const owner = vscode.workspace.getWorkspaceFolder(parsed);
    const root = owner && this.roots.find(r => owner.uri.toString() === r.uri.toString());
    if (!root) return;
    const relative = path.relative(root.uri.fsPath, parsed.fsPath).replace(/\\/g, '/');
    if (relative.startsWith('../') || !relative.endsWith('.py')) return;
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
    return { root: root.uri.toString(), uri, data, name, packageName: isInit ? name : parts.slice(0, -1).join('.'), bindings, uncertain };
  }
  /** Добавляет модуль в индекс и список кандидатов на его имя. */
  private add(mod: Module): void {
    this.modules.set(mod.uri, mod);
    const key = this.key(mod.root, mod.name);
    let candidates = this.candidates.get(key);
    if (!candidates) this.candidates.set(key, candidates = new Set());
    candidates.add(mod.uri);
  }
  /** Удаляет модуль и его запись среди кандидатов. */
  private remove(uri: string): void {
    const mod = this.modules.get(uri);
    if (!mod) return;
    this.modules.delete(uri);
    const key = this.key(mod.root, mod.name), candidates = this.candidates.get(key);
    candidates?.delete(uri);
    if (!candidates?.size) this.candidates.delete(key);
  }
  /** Удаляет прямые и обратные зависимости источника. */
  private clearDependencies(uri: string): void {
    for (const key of this.dependencies.get(uri) || []) {
      const sources = this.dependents.get(key);
      sources?.delete(uri);
      if (!sources?.size) this.dependents.delete(key);
    }
    this.dependencies.delete(uri);
  }
  /** Заменяет зависимости источника и обновляет обратный индекс. */
  private setDependencies(uri: string, keys: Set<string>): void {
    this.clearDependencies(uri);
    this.dependencies.set(uri, keys);
    for (const key of keys) {
      let sources = this.dependents.get(key);
      if (!sources) this.dependents.set(key, sources = new Set());
      sources.add(uri);
    }
  }
  /**
   * Перестраивает индекс по файлам выбранных корней и разрешает базы. `eligible` ограничивает набор файлов.
   */
  public rebuild(entries: Iterable<[string, FileData]>, roots: readonly vscode.WorkspaceFolder[], eligible?: ReadonlySet<string>): LocalResolution {
    this.roots = roots;
    this.modules.clear(); this.candidates.clear(); this.dependencies.clear(); this.dependents.clear();
    for (const [uri, data] of entries) {
      if (eligible && !eligible.has(uri)) continue;
      const mod = this.module(uri, data);
      if (mod) this.add(mod);
    }
    return this.resolveSources(new Set(this.modules.keys()), false);
  }
  /**
   * Обновляет изменённые или удалённые модули и повторно разрешает базы изменённых модулей и зависимых от них
   * источников.
   */
  public applyChanges(changes: Iterable<[string, FileData | undefined]>): LocalResolution {
    const updates = new Map(changes);
    const keys = new Set<string>();
    for (const [uri, data] of updates) {
      const old = this.modules.get(uri);
      if (old) keys.add(this.key(old.root, old.name));
      this.remove(uri);
      const mod = data && this.module(uri, data);
      if (mod) { this.add(mod); keys.add(this.key(mod.root, mod.name)); }
    }
    const affected = new Set(updates.keys());
    for (const key of keys) for (const uri of this.dependents.get(key) || []) affected.add(uri);
    return this.resolveSources(affected, true);
  }
  /** Разрешает базы переданного временного снимка без изменения постоянного индекса зависимостей. */
  public preview(uri: string, data: FileData): void {
    const mod = this.module(uri, data);
    if (mod) this.resolveModule(mod, new Set(), new Set(), true, false);
  }
  /**
   * Разрешает затронутые источники, обновляет их зависимости и возвращает изменённые URI и количество разрешённых баз.
   */
  private resolveSources(affectedUris: Set<string>, invalidateSemantic: boolean): LocalResolution {
    const changedUris = new Set<string>();
    let resolved = 0;
    for (const uri of affectedUris) {
      const mod = this.modules.get(uri);
      if (!mod) { this.clearDependencies(uri); continue; }
      const dependencies = new Set<string>();
      resolved += this.resolveModule(mod, dependencies, changedUris, false, invalidateSemantic);
      this.setDependencies(uri, dependencies);
    }
    return { resolved, changedUris, affectedUris };
  }
  /** Разрешает базы одного модуля по однозначным привязкам и импортам, изменяя данные классов и собирая зависимости. */
  private resolveModule(source: Module, dependencies: Set<string>, changedUris: Set<string>, preview: boolean, invalidateSemantic: boolean): number {
    /** Ищет единственный модуль по имени и записывает зависимость, учитывая временный снимок. */
    const lookup = (root: string, name: string): Module | undefined => {
      const key = this.key(root, name);
      dependencies.add(key);
      const candidates = this.candidates.get(key);
      if (preview && root === source.root && name === source.name) {
        const others = [...(candidates || [])].filter(uri => uri !== source.uri);
        return others.length ? undefined : source;
      }
      if (preview && candidates?.has(source.uri)) {
        const others = [...candidates].filter(uri => uri !== source.uri);
        return others.length === 1 ? this.modules.get(others[0]) : undefined;
      }
      return candidates?.size === 1 ? this.modules.get(candidates.values().next().value!) : undefined;
    };
    /** Следует по цепочке привязок и импортов до класса. Неоднозначность и циклы оставляют базу неразрешённой. */
    const follow = (root: string, moduleName: string, parts: string[], seen: Set<string>): { uri: string; name: string; targetId: string } | undefined => {
      const mod = lookup(root, moduleName);
      if (!mod || parts.length === 0 || mod.uncertain) return;
      const key = JSON.stringify([root, moduleName, parts]);
      if (seen.has(key)) return;
      seen.add(key);
      const bindings = mod.bindings.get(parts[0]);
      if (!bindings || bindings.length !== 1) return;
      const binding = bindings[0];
      if (binding.kind === 'class') {
        if (parts.length !== 1) return;
        const matches = mod.data.classes.filter(c => c.className === binding.name && c.selectionRange.startLine === binding.line);
        if (matches.length !== 1) return;
        return { uri: mod.uri, name: binding.name, targetId: classId(matches[0]) };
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
      return follow(root, prefix, [...(binding.imported ? [binding.imported] : []), ...suffix], seen);
    };
    let resolved = 0;
    for (const cls of source.data.classes) for (const base of cls.bases) {
      const expression = base.fullName || base.originalName || base.name;
      let found: ReturnType<typeof follow>;
      const clsBinding = source.bindings.get(cls.className);
      if (clsBinding?.length === 1 && clsBinding[0].kind === 'class' && clsBinding[0].line === cls.selectionRange.startLine &&
        /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/.test(expression)) {
        const parts = expression.split('.');
        const first = source.bindings.get(parts[0]);
        if (!source.uncertain && first?.length === 1 && first[0].line < cls.range.startLine) {
          found = follow(source.root, source.name, parts, new Set());
        }
      }
      if (base.uri && base.resolution !== 'local') {
        if (!invalidateSemantic || preview) continue;
        changedUris.add(source.uri);
        base.uri = ''; base.targetId = undefined; base.resolution = undefined;
        base.name = base.originalName || base.name;
      }
      if (found) {
        if (base.uri !== found.uri || base.name !== found.name || base.resolution !== 'local' || base.targetId !== found.targetId) changedUris.add(source.uri);
        base.originalName ||= base.name;
        base.uri = found.uri; base.name = found.name; base.resolution = 'local'; base.targetId = found.targetId; resolved++;
      } else if (base.resolution === 'local') {
        changedUris.add(source.uri);
        base.uri = ''; base.resolution = undefined; base.name = base.originalName || base.name; base.targetId = undefined;
      }
    }
    return resolved;
  }
}
