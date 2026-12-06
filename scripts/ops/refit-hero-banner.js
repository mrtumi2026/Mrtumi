'use strict';
// One-time repair: banner <id> was saved as 1600x700 (16:9 picture centered over a blurred copy).
// Cuts the sharp 16:9 middle part back out and saves it as a fresh 1600x900 file, then points the banner to it.
// Usage: node scripts/ops/refit-hero-banner.js <id>        (the old file is kept)
const path = require('path');
const sharp = require('sharp');
const { env } = require('../../src/config/env');
const { createPoolFromConfig } = require('../../src/db/mysqlPool');
const upload = require('../../src/middleware/upload');
(async () => {
  const id = Number(process.argv[2]);
  if (!Number.isInteger(id) || id < 1) throw new Error('banner id needed');
  const pool = createPoolFromConfig(env.db);
  const [[row]] = await pool.query("SELECT id,position,image_url FROM banners WHERE id=? AND position='hero'", [id]);
  if (!row) throw new Error('hero banner not found');
  const dir = upload.resolveUploadBase();
  const src = path.join(dir, path.basename(row.image_url));
  const meta = await sharp(src).metadata();
  if (meta.width !== 1600 || meta.height !== 700) throw new Error(`unexpected size ${meta.width}x${meta.height}`);
  const w = Math.round(700 * 16 / 9);
  const name = `banner-${Date.now()}-refit${id}.jpg`;
  await sharp(src).extract({ left: Math.round((1600 - w) / 2), top: 0, width: w, height: 700 })
    .resize(1600, 900, { fit: 'fill' }).jpeg({ quality: 86, mozjpeg: true }).toFile(path.join(dir, name));
  await pool.query('UPDATE banners SET image_url=? WHERE id=?', [`/uploads/custom/${name}`, id]);
  console.log('DONE', id, name);
  await pool.end();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
