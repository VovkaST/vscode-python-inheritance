const Module = require('node:module');
const path = require('node:path');
function createMock() {
    const listeners = {}, files = new Map(), commands = {}, logs = [], metrics = { find: [], apply: 0, preview: undefined };
    let saved, strategy = 'onType', beforeRead;
    const tokens = [];
    const event = name => cb => { (listeners[name] ||= []).push(cb); return { dispose() { } }; };
    const fire = (name, value) => (listeners[name] || []).map(cb => cb(value));
    const uri = p => ({ fsPath: p.replace(/^file:\/\//, ''), toString() { return 'file://' + this.fsPath; } });
    const root = { uri: uri('/project'), name: 'project', index: 0 };
    const disposable = () => ({ dispose() { } });
    class Range {
        constructor(a, b, c, d) { if (typeof a === 'object') {
            this.start = a;
            this.end = b;
        }
        else {
            this.start = { line: a, character: b };
            this.end = { line: c, character: d };
        } }
        contains(p) { return (p.line > this.start.line || p.line === this.start.line && p.character >= this.start.character) && (p.line < this.end.line || p.line === this.end.line && p.character <= this.end.character); }
    }
    const vscode = {
        FileSystemError: class FileSystemError extends Error {
            constructor() { super('missing'); this.code = 'FileNotFound'; }
        },
        Uri: { parse: uri, file: uri }, Range, Position: class {
            constructor(line, character) { Object.assign(this, { line, character }); }
        },
        RelativePattern: class {
            constructor(base, pattern) { Object.assign(this, { base, pattern }); }
        },
        EventEmitter: class {
            constructor() { this.event = disposable; }
            fire() { }
        },
        SymbolKind: { Class: 4, Interface: 10, Method: 5, Function: 11, Variable: 12, Field: 7, Property: 6, EnumMember: 21, Constant: 13 }, ProgressLocation: { Notification: 1, Window: 2 },
        window: { visibleTextEditors: [], createOutputChannel: () => ({ info() { }, debug() { }, error: e => logs.push(e) }), createTextEditorDecorationType: disposable, onDidChangeActiveTextEditor: event('active'), withProgress: (_o, fn) => { const token = { isCancellationRequested: false }; tokens.push(token); return fn({ report() { } }, token); } },
        workspace: { workspaceFolders: [root], textDocuments: [], getWorkspaceFolder: u => u.fsPath.startsWith('/project/') ? root : undefined,
            getConfiguration: section => ({ get: (key, def) => key === 'indexOnStartup' ? false : key === 'indexingStrategy' ? strategy : section === 'search' && key === 'exclude' ? { '**/generated/**': true } : def }),
            findFiles: async (include, exclude) => {
                metrics.find.push(include.pattern);
                const patterns = include.pattern.startsWith('{')
                    ? include.pattern.slice(1, -1).split(',') : [include.pattern];
                return [...files.keys()].filter(file => {
                    const matches = patterns.includes('**/*.py') || patterns.some(pattern => file === '/project/' + pattern);
                    return file.startsWith('/project/') && matches &&
                        !(exclude?.includes('**/generated/**') && file.includes('/generated/'));
                }).map(uri);
            },
            fs: {
                stat: async target => {
                    const file = files.get(target.fsPath);
                    if (!file) throw new vscode.FileSystemError();
                    return { mtime: file.mtime };
                },
                readFile: async target => {
                    if (beforeRead) await beforeRead(target);
                    const file = files.get(target.fsPath);
                    if (!file) throw Error('missing');
                    if (file.error) throw Error('unreadable');
                    return Buffer.from(file.text);
                }
            },
            createFileSystemWatcher: () => ({ onDidCreate: event('create'), onDidChange: event('watchChange'), onDidDelete: event('delete'), dispose() { } }),
            onDidChangeTextDocument: event('change'), onDidOpenTextDocument: event('open'), onDidCloseTextDocument: event('close'), onDidSaveTextDocument: event('save'), onDidDeleteFiles: event('deleteFiles'), onDidRenameFiles: event('renameFiles'), onDidChangeWorkspaceFolders: event('folders'), onDidChangeConfiguration: event('config'),
        }, languages: { registerCodeLensProvider: disposable }, commands: { registerCommand: (name, fn) => (commands[name] = fn, disposable()), executeCommand: async () => [] }
    };
    const context = { extension: { packageJSON: { version: 'test' } }, subscriptions: [], asAbsolutePath: x => x, workspaceState: { get: () => saved, update: async (_k, value) => { saved = structuredClone(value); } } };
    const old = Module._load;
    Module._load = function (id, ...args) { return id === 'vscode' ? vscode : old.call(this, id, ...args); };
    let extension;
    try {
    const output = process.env.TEST_OUT_DIR || path.join(__dirname, '../../out');
    const { LocalResolver } = require(path.join(output, 'localResolver'));
    const apply = LocalResolver.prototype.applyChanges;
    LocalResolver.prototype.applyChanges = function (...args) { metrics.apply++; return apply.apply(this, args); };
    const { InheritanceStore } = require(path.join(output, 'inheritanceStore'));
    for (const name of ['setPreview', 'clearPreview']) {
        const original = InheritanceStore.prototype[name];
        InheritanceStore.prototype[name] = function (uri, ...args) { const result = original.call(this, uri, ...args); metrics.preview = this.get(uri)?.classes[0]?.className; return result; };
    }
    extension = require(path.join(output, 'extension'));
    } finally { Module._load = old; }
    return { vscode, files, fire, uri, context, commands, metrics, logs, extension, tokens, set beforeRead(value) { beforeRead = value; }, get saved() { return saved; }, set strategy(value) { strategy = value; } };
}
module.exports = { createMock };
