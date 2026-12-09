const test = require('node:test');
const assert = require('node:assert/strict');
const { createMock } = require('./helpers/runtimeMock');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate) {
  for (let i = 0; i < 120; i++) {
    if (predicate()) return;
    await wait(25);
  }
  assert.fail('Timed out waiting for semantic resolution');
}

test('cancelled provider retries and stale results cannot overwrite a newer save', async () => {
  const mock = createMock();
  const source = mock.uri('/project/source.py');
  const first = mock.uri('/project/first.py');
  const second = mock.uri('/project/second.py');
  mock.files.set(first.fsPath, { text: 'class First: pass', mtime: 1 });
  mock.files.set(second.fsPath, { text: 'class Second: pass', mtime: 1 });
  let body = 'class Child(Unknown): pass';
  const doc = { uri: source, languageId: 'python', isDirty: false, getText: () => body };
  mock.files.set(source.fsPath, { text: body, mtime: 1 });
  let release, started, call = 0;
  const startedPromise = new Promise(resolve => { started = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const range = new mock.vscode.Range(0, 0, 0, 20);
  mock.vscode.commands.executeCommand = async (command, uri) => {
    if (command === 'vscode.executeDefinitionProvider') {
      call++;
      if (call === 1) { started(); await blocked; return [{ uri: first, range }]; }
      return [{ uri: second, range }];
    }
    if (command === 'vscode.executeDocumentSymbolProvider') {
      return [{ kind: mock.vscode.SymbolKind.Class, range, selectionRange: range, children: [] }];
    }
    return [];
  };
  await mock.extension.activate(mock.context);
  mock.fire('open', doc);
  const editor = { document: doc, setDecorations() {} };
  mock.vscode.window.visibleTextEditors = [editor];
  await Promise.all(mock.fire('save', doc));
  await startedPromise;
  // Cancel the in-flight provider and save a new document revision before it returns.
  mock.tokens.at(-1).isCancellationRequested = true;
  body = 'class Child(Another): pass';
  doc.isDirty = true;
  mock.fire('change', { document: doc, contentChanges: [{}] });
  doc.isDirty = false;
  mock.files.set(source.fsPath, { text: body, mtime: 2 });
  await Promise.all(mock.fire('save', doc));
  release();
  await waitFor(() => mock.saved?.files[source.toString()]?.classes[0]?.bases[0]?.uri === second.toString());
  assert.notEqual(mock.saved.files[source.toString()].classes[0].bases[0].uri, first.toString());
  assert.ok(call >= 2);
  await mock.extension.deactivate();
});
