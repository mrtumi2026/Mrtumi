'use strict';

/**
 * Browser caching for public files. A URL that carries the asset version (?v=)
 * changes whenever the file changes, so it can be kept for a long time. Pictures
 * and fonts are kept for a week, everything else for an hour.
 */
function setStaticCacheHeaders(res, filePath) {
  const versioned = Boolean(res.req && res.req.query && res.req.query.v);
  let value = 'public, max-age=3600';
  if (versioned) value = 'public, max-age=31536000, immutable';
  else if (/\.(?:jpe?g|png|webp|gif|svg|ico|woff2?|ttf)$/i.test(filePath)) value = 'public, max-age=604800';
  res.setHeader('Cache-Control', value);
}

module.exports = { setStaticCacheHeaders };
