'use strict';

/**
 * Shrinks an uploaded picture in place so a 5 MB phone photo does not slow the
 * shop down. The longest side is cut to MAX_SIDE pixels and the file is
 * re-saved at a lower quality. This needs the optional `sharp` package; when it
 * is not installed, or a picture cannot be read, the original file is kept
 * untouched and nothing breaks.
 */
const fs = require('fs');
const path = require('path');

const MAX_SIDE = 1400;
const SKIP_BELOW_BYTES = 150 * 1024;

let sharpModule;
function loadSharp() {
  if (sharpModule !== undefined) return sharpModule;
  try {
    sharpModule = require('sharp');
  } catch (_error) {
    sharpModule = null;
  }
  return sharpModule;
}

async function optimizeImageFile(filePath) {
  const sharp = loadSharp();
  if (!sharp || !filePath) return { optimized: false, reason: 'unavailable' };
  const ext = path.extname(filePath).toLowerCase();
  if (!['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) return { optimized: false, reason: 'unsupported' };
  let before;
  try {
    before = fs.statSync(filePath).size;
  } catch (_error) {
    return { optimized: false, reason: 'missing' };
  }
  if (before < SKIP_BELOW_BYTES) return { optimized: false, reason: 'small' };
  const temp = `${filePath}.opt`;
  try {
    let pipeline = sharp(filePath, { failOn: 'error' }).rotate().resize({
      width: MAX_SIDE,
      height: MAX_SIDE,
      fit: 'inside',
      withoutEnlargement: true,
    });
    if (ext === '.png') pipeline = pipeline.png({ compressionLevel: 9, palette: true });
    else if (ext === '.webp') pipeline = pipeline.webp({ quality: 80 });
    else pipeline = pipeline.jpeg({ quality: 80, mozjpeg: true });
    await pipeline.toFile(temp);
    const after = fs.statSync(temp).size;
    if (after >= before) {
      fs.unlinkSync(temp);
      return { optimized: false, reason: 'not-smaller' };
    }
    fs.renameSync(temp, filePath);
    return { optimized: true, before, after };
  } catch (_error) {
    try { fs.unlinkSync(temp); } catch (_e) { /* nothing to clean */ }
    return { optimized: false, reason: 'error' };
  }
}

module.exports = { optimizeImageFile, MAX_SIDE };
