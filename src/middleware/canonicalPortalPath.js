'use strict';

// Express routers match paths without regard to letter case, so `/ADMIN/settings`
// reaches the same handler as `/admin/settings`. The permission, CSRF, audit and
// account-refresh checks key on the lower-case prefix, so a mixed-case portal path
// would skip them. Portal and API paths are always lower case in this app, so any
// other spelling of their first segment is refused before any route runs.
const PORTAL_SEGMENTS = new Set(['admin', 'vendor', 'reseller', 'affiliate', 'customer', 'api', 'webhooks', 'o']);

function firstSegment(path) {
  const match = /^\/+([^/]*)/.exec(String(path || ''));
  return match ? match[1] : '';
}

function canonicalPortalPath(req, res, next) {
  const segment = firstSegment(req.path);
  if (segment && segment !== segment.toLowerCase() && PORTAL_SEGMENTS.has(segment.toLowerCase())) {
    return res.sendStatus(404);
  }
  return next();
}

module.exports = { canonicalPortalPath, PORTAL_SEGMENTS };
