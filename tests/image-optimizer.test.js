'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { optimizeImageFile } = require('../src/utils/imageOptimizer');

test('a missing file or missing sharp never throws and leaves the file alone', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opt-'));
  const file = path.join(dir, 'a.jpg');
  fs.writeFileSync(file, Buffer.alloc(300 * 1024, 1));
  const result = await optimizeImageFile(file);
  assert.equal(typeof result.optimized, 'boolean');
  assert.equal(fs.statSync(file).size, 300 * 1024);
  assert.equal((await optimizeImageFile(path.join(dir, 'none.jpg'))).optimized, false);
  assert.equal((await optimizeImageFile(null)).optimized, false);
});
