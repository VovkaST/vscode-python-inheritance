import { ClassNode, InheritanceStore } from './inheritanceStore';
import { getConfiguration, targetVisible } from './workspaceFiles';

/** Возвращает предков в порядке обхода с учётом настройки внешних библиотек. */
export function visibleMRO(store: InheritanceStore, node: ClassNode): ClassNode[] {
  const allowExternal = getConfiguration().get<boolean>('analyzeExternalLibraries', true);
  return store.getFullMRO(node, target => allowExternal || targetVisible(target, false));
}

/** Возвращает непосредственных видимых наследников класса. */
export function visibleSubclasses(store: InheritanceStore, node: ClassNode): ClassNode[] {
  const allowExternal = getConfiguration().get<boolean>('analyzeExternalLibraries', true);
  return store.getSubclasses(node).filter(child => allowExternal || targetVisible(child.uri, false));
}

/** Возвращает видимых потомков в порядке обхода графа. */
export function visibleDescendants(store: InheritanceStore, node: ClassNode): ClassNode[] {
  const allowExternal = getConfiguration().get<boolean>('analyzeExternalLibraries', true);
  return store.getDescendants(node, target => allowExternal || targetVisible(target, false));
}

