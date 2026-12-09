const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const folder = { uri: { fsPath: '/workspace', toString: () => 'file:///workspace' } };
const load = Module._load;
Module._load = function (request, ...args) {
  if (request === 'vscode') return {
    Uri: { parse: value => ({ fsPath: value.replace('file://', ''), toString: () => value }) },
    workspace: { getWorkspaceFolder: () => folder }
  };
  return load.call(this, request, ...args);
};
const output = process.env.TEST_OUT_DIR || path.join(__dirname, '..', 'out');
const { LocalResolver } = require(path.join(output, 'localResolver'));
const { classId } = require(path.join(output, 'inheritanceStore'));
const { parsePython } = require(path.join(output, 'pythonParser'));
Module._load = load;
const uri = name => `file:///workspace/${name}.py`;
const file = (name, text) => ({ mtime: 0, ...parsePython(text, uri(name)) });
const base = data => data.classes.at(-1).bases[0];

test('incremental updates follow missing modules, reexports, renames and collisions', () => {
  const resolver = new LocalResolver();
  const source = file('source', 'from bridge import Alias\nclass Child(Alias):\n    pass\n');
  const bridge = file('bridge', 'from target import Parent as Alias\n');
  const target = file('target', 'class Parent:\n    pass\n');
  resolver.rebuild([[uri('source'), source], [uri('bridge'), bridge]], [folder]);
  assert.equal(base(source).uri, '');
  resolver.applyChanges([[uri('target'), target]]);
  assert.equal(base(source).uri, uri('target'));
  assert.equal(base(source).targetId, classId(target.classes[0]));
  const collision = file('target/__init__', 'class Parent:\n    pass\n');
  resolver.applyChanges([[uri('target/__init__'), collision]]);
  assert.equal(base(source).uri, '');
  assert.equal(base(source).targetId, undefined);
  resolver.applyChanges([[uri('target/__init__'), undefined]]);
  assert.equal(base(source).uri, uri('target'));
  resolver.applyChanges([[uri('target'), undefined], [uri('renamed'), file('renamed', 'class Parent:\n    pass\n')]]);
  assert.equal(base(source).uri, '');
  const bridgeRenamed = file('bridge', 'from renamed import Parent as Alias\n');
  resolver.applyChanges([[uri('bridge'), bridgeRenamed]]);
  assert.equal(base(source).uri, uri('renamed'));
});

test('changed modules do not inspect unrelated data and preview does not pollute the index', () => {
  const resolver = new LocalResolver();
  const target = file('target', 'class Parent:\n    pass\n');
  const source = file('source', 'from target import Parent\nclass Child(Parent):\n    pass\n');
  const other = file('other', 'class Other:\n    pass\n');
  resolver.rebuild([[uri('target'), target], [uri('source'), source], [uri('other'), other]], [folder]);
  Object.defineProperty(other, 'classes', { get() { throw new Error('unrelated file was inspected'); } });
  const result = resolver.applyChanges([[uri('target'), undefined]]);
  assert.deepEqual(result.affectedUris, new Set([uri('target'), uri('source')]));
  assert.equal(base(source).uri, '');
  const preview = file('target', 'class Parent:\n    pass\nclass Preview(Parent):\n    pass\n');
  resolver.preview(uri('target'), preview);
  assert.equal(base(preview).uri, uri('target'));
  assert.equal(base(source).uri, '');
  resolver.applyChanges([[uri('target'), target]]);
  assert.equal(base(source).uri, uri('target'));
});

test('cycles remain unresolved and nested same-name classes retain exact identity', () => {
  const resolver = new LocalResolver();
  const x = file('x', 'from y import Parent\nclass Child(Parent):\n    pass\n');
  const y = file('y', 'from x import Parent\n');
  const local = file('local', 'class Parent:\n    pass\nclass Outer:\n    class Parent:\n        pass\nclass Child(Parent):\n    pass\n');
  resolver.rebuild([[uri('x'), x], [uri('y'), y], [uri('local'), local]], [folder]);
  assert.equal(base(x).uri, '');
  assert.equal(base(local).targetId, classId(local.classes[0]));
});

test('warm semantic links track reexports and are invalidated when a proxy changes', () => {
  const resolver = new LocalResolver();
  const child = file('child', 'from proxy import Base\nclass Child(Base):\n    pass\n');
  const proxy = file('proxy', 'from library_one import Base\n');
  const edge = base(child);
  edge.uri = 'file:///external/library_one.py';
  edge.name = 'Base';
  edge.resolution = 'semantic';
  edge.targetId = 'external-class';
  const warm = resolver.rebuild([[uri('child'), child], [uri('proxy'), proxy]], [folder]);
  assert.equal(edge.uri, 'file:///external/library_one.py');
  assert.equal(edge.targetId, 'external-class');
  assert.equal(warm.changedUris.size, 0);
  const nextProxy = file('proxy', 'from library_two import Base\n');
  const result = resolver.applyChanges([[uri('proxy'), nextProxy]]);
  assert(result.affectedUris.has(uri('child')));
  assert(result.changedUris.has(uri('child')));
  assert.equal(edge.uri, '');
  assert.equal(edge.targetId, undefined);
  assert.equal(edge.resolution, undefined);
});
