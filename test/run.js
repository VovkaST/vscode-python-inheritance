const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const dir = mkdtempSync(path.join(tmpdir(), 'inheritance-tests-'));
try {
  const compile = spawnSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', '.', '--outDir', dir], { stdio: 'inherit' });
  if (compile.status !== 0) process.exitCode = compile.status || 1;
  else {
    const files = require('node:fs').readdirSync(__dirname).filter(name => name.endsWith('.test.js')).map(name => path.join(__dirname, name));
    const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit', env: { ...process.env, TEST_OUT_DIR: dir, NODE_PATH: [path.resolve('node_modules'), process.env.NODE_PATH].filter(Boolean).join(path.delimiter) } });
    process.exitCode = result.status ?? 1;
  }
} finally { rmSync(dir, { recursive: true, force: true }); }
