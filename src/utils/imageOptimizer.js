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

/**
 * Fits any picture into an exact box (for example a 1600x700 banner) without cutting it:
 * the whole picture is shown in the middle, and the empty sides are filled with a blurred,
 * stretched copy of the same picture. Needs `sharp`; without it the file is left as it is.
 */
async function fitImageToBox(filePath, width, height) {
  const sharp = loadSharp();
  if (!sharp || !filePath) return { fitted: false, reason: 'unavailable' };
  const ext = path.extname(filePath).toLowerCase();
  if (!['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) return { fitted: false, reason: 'unsupported' };
  const temp = `${filePath}.fit`;
  try {
    const input = fs.readFileSync(filePath);
    const meta = await sharp(input).rotate().metadata();
    const w = meta.autoOrient ? meta.autoOrient.width : meta.width;
    const h = meta.autoOrient ? meta.autoOrient.height : meta.height;
    if (!w || !h) return { fitted: false, reason: 'unreadable' };
    // Already the right shape: just bring it to the exact size.
    const sameShape = Math.abs((w / h) - (width / height)) < 0.02;
    let pipeline;
    if (sameShape) {
      pipeline = sharp(input).rotate().resize(width, height, { fit: 'fill' });
    } else {
      const background = await sharp(input).rotate()
        .resize(width, height, { fit: 'cover' }).blur(30).modulate({ brightness: 0.9 }).toBuffer();
      const foreground = await sharp(input).rotate()
        .resize(width, height, { fit: 'inside', withoutEnlargement: false }).toBuffer();
      pipeline = sharp(background).composite([{ input: foreground, gravity: 'centre' }]);
    }
    if (ext === '.png') pipeline = pipeline.png({ compressionLevel: 9 });
    else if (ext === '.webp') pipeline = pipeline.webp({ quality: 82 });
    else pipeline = pipeline.jpeg({ quality: 82, mozjpeg: true });
    await pipeline.toFile(temp);
    fs.renameSync(temp, filePath);
    return { fitted: true, width, height };
  } catch (_error) {
    try { fs.unlinkSync(temp); } catch (_e) { /* nothing to clean */ }
    return { fitted: false, reason: 'error' };
  }
}

module.exports = { optimizeImageFile, fitImageToBox, MAX_SIDE };
