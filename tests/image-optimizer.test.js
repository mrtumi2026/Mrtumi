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

test('a large picture is shrunk to at most 1400px and gets smaller (when sharp is installed)', async (t) => {
  let sharp;
  try { sharp = require('sharp'); } catch (_e) { return t.skip('sharp not installed'); }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opt-'));
  const file = path.join(dir, 'big.jpg');
  const raw = require('crypto').randomBytes(3000 * 2000 * 3);
  await sharp(raw, { raw: { width: 3000, height: 2000, channels: 3 } }).jpeg({ quality: 95 }).toFile(file);
  const before = fs.statSync(file).size;
  const result = await optimizeImageFile(file);
  assert.equal(result.optimized, true);
  const meta = await sharp(file).metadata();
  assert.ok(Math.max(meta.width, meta.height) <= 1400);
  assert.ok(fs.statSync(file).size < before);
});
