const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

class FileSystemError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const files = new Map();
const writes = [];
let failRename = false;
const fs = {
  async readFile(uri) {
    if (!files.has(uri.path)) throw new FileSystemError('FileNotFound');
    return files.get(uri.path);
  },
  async writeFile(uri, data) { writes.push(uri.path); files.set(uri.path, Buffer.from(data)); },
  async rename(from, to) {
    if (failRename) { failRename = false; throw new Error('injected rename failure'); }
    if (!files.has(from.path)) throw new FileSystemError('FileNotFound');
    files.set(to.path, files.get(from.path)); files.delete(from.path);
  },
  async delete(uri) {
    if (!files.delete(uri.path)) throw new FileSystemError('FileNotFound');
  },
  async createDirectory() {},
  async readDirectory(uri) {
    const prefix = uri.path + '/';
    return [...files.keys()].filter(name => name.startsWith(prefix)).map(name => [name.slice(prefix.length), 1]);
  }
};
const load = Module._load;
Module._load = function (request, ...args) {
  if (request === 'vscode') return {
    FileSystemError,
    Uri: { joinPath: (uri, ...parts) => ({ path: path.posix.join(uri.path, ...parts) }) },
    workspace: { fs }
  };
  return load.call(this, request, ...args);
};
const output = process.env.TEST_OUT_DIR || path.join(__dirname, '..', 'out');
const { IndexPersistence } = require(path.join(output, 'indexPersistence'));
Module._load = load;
const makeData = mtime => ({ mtime, classes: [] });
const makeContext = legacy => {
  const state = new Map(legacy === undefined ? [] : [['pythonInheritanceGraph', legacy]]);
  return {
    storageUri: { path: '/storage' },
    extension: { packageJSON: { version: 'test' } },
    workspaceState: {
      get: key => state.get(key),
      async update(key, value) { if (value === undefined) state.delete(key); else state.set(key, value); }
    }
  };
};
const reset = () => { files.clear(); writes.length = 0; failRename = false; };
const reopen = async context => new IndexPersistence(context).load();

test('schema 3 Memento is preserved until its durable snapshot is committed', async () => {
  reset();
  const legacyData = makeData(10);
  const context = makeContext({ schema: 3, files: { 'file:///a.py': legacyData } });
  const store = new IndexPersistence(context);
  const entries = await store.load();
  assert.deepEqual(entries.get('file:///a.py'), legacyData);
  assert.notEqual(context.workspaceState.get('pythonInheritanceGraph'), undefined);
  await store.save(entries, new Map());
  assert.equal(context.workspaceState.get('pythonInheritanceGraph'), undefined);
  assert.deepEqual(await reopen(context), entries);
  assert(files.has('/storage/inheritance-index/snapshot.json'));
});

test('small delta writes only a batch and deletion survives reload', async () => {
  reset();
  const context = makeContext();
  const store = new IndexPersistence(context);
  await store.load();
  const entries = new Map(Array.from({ length: 100 }, (_, i) => [`file:///${i}.py`, makeData(i)]));
  await store.save(entries, new Map());
  const snapshot = files.get('/storage/inheritance-index/snapshot.json');
  const before = writes.length;
  entries.delete('file:///0.py');
  entries.set('file:///1.py', makeData(999));
  await store.save(entries, new Map([['file:///0.py', undefined], ['file:///1.py', entries.get('file:///1.py')]]));
  assert.equal(writes.length - before, 1);
  assert.equal(files.get('/storage/inheritance-index/snapshot.json'), snapshot);
  const batch = [...files.entries()].find(([name]) => name.includes('/batch-'));
  assert.equal(JSON.parse(batch[1].toString()).changes.length, 2);
  assert.deepEqual(await reopen(context), entries);
});

test('failed atomic rename retains the previous index and can be retried', async () => {
  reset();
  const context = makeContext();
  const store = new IndexPersistence(context);
  await store.load();
  const entries = new Map([['file:///a.py', makeData(1)]]);
  await store.save(entries, new Map());
  const updated = makeData(2);
  entries.set('file:///a.py', updated);
  failRename = true;
  await assert.rejects(store.save(entries, new Map([['file:///a.py', updated]])), /injected rename failure/);
  assert.deepEqual((await reopen(context)).get('file:///a.py'), makeData(1));
  await store.save(entries, new Map([['file:///a.py', updated]]));
  assert.deepEqual(await reopen(context), entries);
});

test('clear resets the durable index and subsequent changes survive reload', async () => {
  reset();
  const context = makeContext();
  const store = new IndexPersistence(context);
  await store.load();
  const entries = new Map([['file:///a.py', makeData(1)]]);
  await store.save(entries, new Map());
  await store.clear();
  assert.deepEqual(await reopen(context), new Map());
  const next = new Map([['file:///b.py', makeData(2)]]);
  await store.save(next, next);
  assert.deepEqual(await reopen(context), next);
});
