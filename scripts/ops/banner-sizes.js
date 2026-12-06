'use strict';
// Read-only: prints each banner's slot, link and real picture size.
const path = require('path');
const sharp = require('sharp');
const { env } = require('../../src/config/env');
const { createPoolFromConfig } = require('../../src/db/mysqlPool');
(async () => {
  const pool = createPoolFromConfig(env.db);
  const [rows] = await pool.query('SELECT id,position,image_url AS image FROM banners ORDER BY position,id');
  for (const r of rows) {
    let size = 'external/none';
    if (String(r.image || '').startsWith('/uploads/')) {
      try { const m = await sharp(path.join(require('../../src/middleware/upload').resolveUploadBase(), path.basename(r.image))).metadata(); size = `${m.width}x${m.height} ${m.format}`; } catch (e) { size = 'unreadable'; }
    }
    console.log(`${r.id} | ${r.position} | ${size} | ${String(r.image).slice(-28)}`);
  }
  await pool.end();
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
