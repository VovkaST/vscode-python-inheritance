const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const uri = value => ({ toString: () => value });
class FileSystemError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const files = new Map();
const vscode = {
  Uri: { joinPath: (base, part) => uri(`${base}/${part}`) },
  FileSystemError,
  workspace: { fs: {
    readFile: async target => {
      if (!files.has(String(target))) throw new FileSystemError('FileNotFound');
      return files.get(String(target));
    },
    writeFile: async (target, bytes) => files.set(String(target), bytes),
    rename: async (from, to) => { files.set(String(to), files.get(String(from))); files.delete(String(from)); },
    delete: async target => files.delete(String(target)),
    createDirectory: async () => {},
    readDirectory: async target => [...files.keys()].filter(key => key.startsWith(`${target}/`)).map(key => [key.slice(String(target).length + 1), 1]),
  } },
};
const originalLoad = Module._load;
Module._load = function (request, ...args) {
  return request === 'vscode' ? vscode : originalLoad.call(this, request, ...args);
};
let InheritanceStore, classId;
try {
  ({ InheritanceStore, classId } = require(path.join(process.env.TEST_OUT_DIR || path.join(__dirname, '../out'), 'inheritanceStore.js')));
} finally {
  Module._load = originalLoad;
}

const node = (file, name, line, bases = []) => ({
  uri: file, className: name, selectionRange: { startLine: line, startChar: 0 }, range: {}, members: [], bases,
});
const data = classes => ({ mtime: 1, classes });
const ref = target => ({ uri: target.uri, name: target.className, targetId: classId(target), range: {} });
const context = (workspaceState, storageUri) => ({ extension: { packageJSON: { version: 'test' } }, workspaceState, storageUri });

test('точные связи различают одноимённые декларации и завершают обход цикла', async () => {
  const state = { get: () => undefined, update: async () => {} };
  const store = new InheritanceStore(context(state));
  await store.load();
  const first = node('a', 'Inner', 1);
  const second = node('a', 'Inner', 10);
  const child = node('b', 'Child', 1, [ref(first)]);
  const other = node('b', 'Other', 2, [ref(second)]);
  first.bases.push(ref(child));
  store.set(uri('a'), data([first, second]));
  store.set(uri('b'), data([child, other]));
  assert.deepEqual(store.getSubclasses(first), [child]);
  assert.deepEqual(store.getSubclasses(second), [other]);
  assert.deepEqual(store.getFullMRO(child), [first]);
  assert.deepEqual(store.getDescendants(first), [child]);
  assert.equal(store.getClassForBase({ uri: 'a', name: 'Inner' }), undefined);
});

test('schema 3 и файловый snapshot сохраняют только committed данные', async () => {
  files.clear();
  const base = node('a', 'Base', 1);
  const child = node('b', 'Child', 1, [{ uri: 'a', name: 'Base', range: {} }]);
  const legacy = { schema: 3, files: { a: data([base]), b: data([child]) } };
  const state = { get: () => legacy, update: async () => {} };
  const store = new InheritanceStore(context(state, uri('storage')));
  await store.load();
  assert.deepEqual(store.getSubclasses(base), [child]);
  await store.save();
  store.setPreview(uri('b'), data([]));
  assert.deepEqual(store.getSubclasses(base), []);
  store.set(uri('other'), data([]));
  await store.save();
  const restored = new InheritanceStore(context(state, uri('storage')));
  await restored.load();
  assert.equal(restored.get(uri('b')).classes.length, 1);
  assert.equal(restored.getSubclasses(restored.get(uri('a')).classes[0]).length, 1);
  assert.equal(store.clearPreview(uri('b')), true);
  assert.deepEqual(store.getSubclasses(base), [child]);
});

test('черновик не скрывает сохранённые входящие связи и не связывает совпавшие позиции дублей', async () => {
  const state = { get: () => undefined, update: async () => {} };
  const store = new InheritanceStore(context(state));
  await store.load();
  const first = node('a', 'Inner', 1);
  const second = node('a', 'Inner', 10);
  const child = node('b', 'Child', 1, [ref(first)]);
  store.set(uri('a'), data([first, second]));
  store.set(uri('b'), data([child]));
  store.setPreview(uri('b'), data([]));
  assert.deepEqual(store.getReferencingFiles('a'), ['b']);
  store.clearPreview(uri('b'));
  const movedSecond = node('a', 'Inner', 1);
  const movedFirst = node('a', 'Inner', 10);
  store.setPreview(uri('a'), data([movedSecond, movedFirst]));
  assert.equal(store.getClassForBase(child.bases[0]), undefined);
  assert.deepEqual(store.getSubclasses(movedSecond), []);
  store.clearPreview(uri('a'));
  assert.deepEqual(store.getSubclasses(first), [child]);
});

test('поиск наследников не просматривает связи других классов файла', async () => {
  const state = { get: () => undefined, update: async () => {} };
  const store = new InheritanceStore(context(state));
  await store.load();
  const base = node('a', 'Base', 1);
  const unrelated = node('a', 'Other', 2);
  const child = node('b', 'Child', 1, [ref(base)]);
  const otherChild = node('b', 'OtherChild', 2, [ref(unrelated)]);
  store.set(uri('a'), data([base, unrelated]));
  store.set(uri('b'), data([child, otherChild]));
  Object.defineProperty(otherChild, 'bases', { get() { throw new Error('Проверена посторонняя связь'); } });
  assert.deepEqual(store.getSubclasses(base), [child]);
});
