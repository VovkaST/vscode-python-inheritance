import { parser } from '@lezer/python';
type SyntaxNode = ReturnType<typeof parser.parse>['topNode'];
import type { ClassBase, ClassNode, SerializedRange } from './inheritanceStore';

// Значения SymbolKind VS Code; runtime-зависимость от VS Code здесь не нужна.
const SYMBOL_KIND = { method: 5, property: 6, field: 7 } as const;

export type PythonBinding =
  | { kind: 'class' | 'unknown'; name: string; line: number }
  | { kind: 'import'; name: string; module: string; imported?: string; level: number; line: number; aliased?: boolean };
export interface ParsedPythonFile { classes: ClassNode[]; bindings: PythonBinding[]; hasErrors: boolean }

/**
 * Разбирает исходный Python-текст в классы и привязки модуля. `uri` записывается в каждый найденный класс.
 * `hasErrors` отражает ошибки дерева разбора.
 */
export function parsePython(source: string, uri: string): ParsedPythonFile {
  const classes: ClassNode[] = [];
  const bindings: PythonBinding[] = [];
  const lines = [0];
  for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) lines.push(i + 1);
  /** Преобразует смещение в координаты с нуля. Столбец измеряется в единицах UTF-16. */
  function pos(offset: number) {
    let lo = 0;
    let hi = lines.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (lines[mid] <= offset) lo = mid;
      else hi = mid;
    }
    return { line: lo, character: offset - lines[lo] };
  }
  /** Преобразует границы смещений в сериализуемый диапазон. */
  function range(from: number, to: number): SerializedRange {
    const a = pos(from), b = pos(to);
    return { startLine: a.line, startChar: a.character, endLine: b.line, endChar: b.character };
  }
  /** Возвращает исходный фрагмент синтаксического узла. */
  const text = (n: SyntaxNode) => source.slice(n.from, n.to);
  /** Собирает непосредственных потомков синтаксического узла. */
  function children(n: SyntaxNode): SyntaxNode[] {
    const result: SyntaxNode[] = [];
    for (let c = n.firstChild; c; c = c.nextSibling) result.push(c);
    return result;
  }
  /** Проверяет наличие узла ошибки в пределах синтаксического узла. */
  function hasError(n: SyntaxNode): boolean {
    const c = n.cursor();
    do { if (c.type.isError) return true; } while (c.next() && c.from <= n.to);
    return false;
  }
  /** Добавляет привязки импорта. Условные или ошибочные импорты помечает как неизвестные. */
  function imports(n: SyntaxNode, conditional: boolean) {
    const cs = children(n), line = pos(n.from).line;
    const from = cs[0]?.name === 'from';
    const imp = cs.findIndex(c => c.name === 'import');
    if (imp < 0) return;
    let prefix = from ? source.slice(cs[0].to, cs[imp].from).replace(/\s|\\\n/g, '') : '';
    const level = prefix.match(/^\.+/)?.[0].length || 0;
    prefix = prefix.slice(level);
    let group: SyntaxNode[] = [];
    /** Добавляет привязку текущей группы импортируемых имён и очищает группу. */
    const emit = () => {
      const raw = group.filter(c => !['(', ')', 'Comment'].includes(c.name));
      group = [];
      if (!raw.length) return;
      if (raw.some(c => c.name === '*')) {
        bindings.push({ kind: 'unknown', name: '*', line });
        return;
      }
      const as = raw.findIndex(c => c.name === 'as');
      const names = (as < 0 ? raw : raw.slice(0, as)).filter(c => c.name === 'VariableName');
      const alias = as >= 0 ? raw[as + 1] : undefined;
      if (!names.length) return;
      const module = names.map(text).join('.');
      const name = alias?.name === 'VariableName' ? text(alias) : text(names[0]);
      if (conditional || hasError(n)) bindings.push({ kind: 'unknown', name, line });
      else if (from) bindings.push({ kind: 'import', name, module: prefix, imported: module, level, line });
      else bindings.push({ kind: 'import', name, module, level: 0, line, aliased: as >= 0 });
    };
    for (const c of cs.slice(imp + 1)) {
      if (c.name === ',') emit();
      else group.push(c);
    }
    emit();
  }
  /** Собирает имена целей обычного, цепочного или составного присваивания. */
  function targets(n: SyntaxNode): SyntaxNode[] {
    const cs = children(n); const found: SyntaxNode[] = [];
    for (const c of cs) {
      if (c.name === 'AssignOp' || c.name === 'UpdateOp') break;
      if (c.name === 'VariableName') found.push(c);
      else if (c.name === 'TupleExpression' || c.name === 'ArrayExpression') found.push(...targets(c));
    }
    // Chained assignments contain additional targets before the final assignment operator.
    const ops = cs.map((c, i) => c.name === 'AssignOp' ? i : -1).filter(i => i >= 0);
    for (let j = 0; j + 1 < ops.length; j++) for (const c of cs.slice(ops[j] + 1, ops[j + 1])) {
      if (c.name === 'VariableName') found.push(c);
      else if (c.name === 'TupleExpression' || c.name === 'ArrayExpression') found.push(...targets(c));
    }
    return found;
  }
  // Изменение атрибута может изменить результат разрешения имени модуля.
  /** Помечает корневое имя изменяемого атрибута как неизвестную привязку. */
  function recordMemberTarget(node: SyntaxNode, line: number) {
    if (node.name === 'TupleExpression' || node.name === 'ArrayExpression') {
      for (const child of children(node)) recordMemberTarget(child, line);
      return;
    }
    if (node.name !== 'MemberExpression') return;
    let root: SyntaxNode | null = node;
    while (root?.name === 'MemberExpression') root = root.firstChild;
    if (root?.name === 'VariableName') {
      bindings.push({ kind: 'unknown', name: text(root), line });
    }
  }
  /** Учитывает изменения атрибутов в левой части присваивания. */
  function recordAssignmentMemberTargets(node: SyntaxNode) {
    const nodes = children(node);
    const lastOp = nodes.reduce((last, c, i) => c.name === 'AssignOp' || c.name === 'UpdateOp' ? i : last, -1);
    if (lastOp < 0) return;
    for (const target of nodes.slice(0, lastOp)) recordMemberTarget(target, pos(node.from).line);
  }
  /** Создаёт описание класса с базами и членами. Возвращает `undefined` для класса без имени. */
  function makeClass(n: SyntaxNode, outer: SyntaxNode): ClassNode | undefined {
    const cs = children(n), name = cs.find(c => c.name === 'VariableName');
    if (!name) return;
    const bases: ClassBase[] = [];
    const args = cs.find(c => c.name === 'ArgList');
    if (args) {
      let group: SyntaxNode[] = [];
      /** Добавляет очередную позиционную базу класса, сохраняя позицию для семантического разрешения. */
      const emit = () => {
        const parts = group.filter(c => !['(', ')', 'Comment'].includes(c.name)); group = [];
        if (!parts.length || parts.some(c => c.name === 'AssignOp')) return;
        const expr = parts[0]; let ref = text(expr).trim();
        if (expr.name === 'MemberExpression') {
          const sub = children(expr).find(c => c.name === 'Subscript');
          if (sub) ref = source.slice(expr.from, sub.from).trim();
        }
        const dotted = /^[\p{ID_Start}_][\p{ID_Continue}_]*(?:\s*\.\s*[\p{ID_Start}_][\p{ID_Continue}_]*)*$/u.test(ref) && !hasError(expr);
        if (dotted) ref = ref.replace(/\s/g, '');
        const last = dotted ? ref.split('.').pop()! : ref;
        const rawRef = source.slice(expr.from, expr.to);
        const subAt = rawRef.indexOf('[');
        const rawHead = subAt < 0 ? rawRef : rawRef.slice(0, subAt);
        const p = pos(dotted ? expr.from + rawHead.lastIndexOf(last) : expr.from);
        bases.push({ name: last, uri: '', range: range(0, 0), fullName: ref, resolvePos: p });
      };
      for (const c of children(args)) { if (c.name === ',') emit(); else group.push(c); }
      emit();
    }
    const members: ClassNode['members'] = [];
    const body = cs.find(c => c.name === 'Body');
    /** Добавляет методы, свойства и поля тела класса, обходя условные блоки. */
    function member(n: SyntaxNode, wrapper = n) {
      if (n.name === 'DecoratedStatement') {
        for (const c of children(n)) {
          if (c.name === 'FunctionDefinition') member(c, n);
        }
        return;
      }
      if (n.name === 'FunctionDefinition') {
        const id = children(n).find(c => c.name === 'VariableName');
        const isProperty = wrapper !== n && children(wrapper).some(c =>
          c.name === 'Decorator' && children(c).filter(part => part.name !== 'At').length === 1 &&
          children(c).some(part => part.name === 'VariableName' && text(part) === 'property')
        );
        if (id) {
          members.push({
            name: text(id),
            kind: isProperty ? SYMBOL_KIND.property : SYMBOL_KIND.method,
            range: range(wrapper.from, wrapper.to),
            selectionRange: range(id.from, id.to)
          });
        }
      } else if (n.name === 'AssignStatement') {
        for (const id of targets(n)) {
          members.push({ name: text(id), kind: SYMBOL_KIND.field, range: range(n.from, n.to), selectionRange: range(id.from, id.to) });
        }
      } else if (n.name.endsWith('Statement') && n.name !== 'ImportStatement') {
        for (const c of children(n)) if (c.name === 'Body') for (const item of children(c)) member(item);
      }
    }
    if (body) for (const c of children(body)) member(c);
    return { uri, className: text(name), range: range(outer.from, outer.to), selectionRange: range(name.from, name.to), members, bases };
  }
  /** Обходит дерево, собирая классы во всех областях и привязки только на уровне модуля. */
  function walk(n: SyntaxNode, scope: 'module' | 'nested', conditional: boolean, wrapper = n) {
    if (n.name === 'DecoratedStatement') {
      for (const c of children(n)) if (c.name === 'ClassDefinition' || c.name === 'FunctionDefinition') walk(c, scope, conditional, n);
      return;
    }
    if (n.name === 'ClassDefinition') {
      const cls = makeClass(n, wrapper);
      if (cls) {
        classes.push(cls);
        if (scope === 'module') {
          bindings.push({ kind: conditional || hasError(n) ? 'unknown' : 'class', name: cls.className, line: pos(n.from).line });
        }
      }
      for (const c of children(n)) if (c.name === 'Body') for (const item of children(c)) walk(item, 'nested', false);
      return;
    }
    if (n.name === 'FunctionDefinition') {
      const id = children(n).find(c => c.name === 'VariableName');
      if (scope === 'module' && id) bindings.push({ kind: 'unknown', name: text(id), line: pos(n.from).line });
      for (const c of children(n)) if (c.name === 'Body') for (const item of children(c)) walk(item, 'nested', false);
      return;
    }
    if (scope === 'module' && n.name === 'ImportStatement') { imports(n, conditional); return; }
    if (scope === 'module' && (n.name === 'AssignStatement' || n.name === 'UpdateStatement')) {
      for (const id of targets(n)) bindings.push({ kind: 'unknown', name: text(id), line: pos(n.from).line });
      recordAssignmentMemberTargets(n);
      return;
    }
    if (scope === 'module' && n.name === 'TypeDefinition') {
      const id = children(n).find(c => c.name === 'VariableName');
      if (id) bindings.push({ kind: 'unknown', name: text(id), line: pos(n.from).line });
    }
    if (scope === 'module' && n.name === 'MatchStatement') bindings.push({ kind: 'unknown', name: '*', line: pos(n.from).line });
    if (scope === 'module' && ['ForStatement', 'WithStatement', 'TryStatement', 'DeleteStatement'].includes(n.name)) {
      const cs = children(n);
      if (n.name === 'ForStatement') {
        const end = cs.findIndex(c => c.name === 'in');
        for (const c of cs.slice(1, end < 0 ? 1 : end)) {
          if (c.name === 'VariableName') bindings.push({ kind: 'unknown', name: text(c), line: pos(n.from).line });
          else if (c.name === 'TupleExpression' || c.name === 'ArrayExpression') for (const id of targets(c)) bindings.push({ kind: 'unknown', name: text(id), line: pos(n.from).line });
        }
      }
      for (let i = 0; i < cs.length; i++) if (cs[i].name === 'as' && cs[i + 1]?.name === 'VariableName') bindings.push({ kind: 'unknown', name: text(cs[i + 1]), line: pos(n.from).line });
      if (n.name === 'DeleteStatement') {
        for (const c of cs) {
          if (c.name === 'VariableName') bindings.push({ kind: 'unknown', name: text(c), line: pos(n.from).line });
          else recordMemberTarget(c, pos(n.from).line);
        }
      }
    }
    for (const c of children(n)) {
      if (c.name === 'Body') for (const item of children(c)) walk(item, scope, true);
      else if (n.name === 'Script') walk(c, scope, conditional);
    }
  }
  const tree = parser.parse(source);
  const hasErrors = hasError(tree.topNode);
  walk(tree.topNode, 'module', false);
  return { classes, bindings, hasErrors };
}
