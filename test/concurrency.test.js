const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const output = process.env.TEST_OUT_DIR || path.join(__dirname, '..', 'out');
const { limitConcurrency } = require(path.join(output, 'concurrency'));

test('fractional limits round up and invalid limits never skip tasks silently', async () => {
  let active = 0;
  let maximum = 0;
  const tasks = Array.from({ length: 4 }, () => async () => {
    maximum = Math.max(maximum, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
  });
  await limitConcurrency(tasks, 1.5);
  assert.equal(maximum, 2);
  for (const limit of [0, NaN]) await assert.rejects(limitConcurrency(tasks, limit), RangeError);
});
