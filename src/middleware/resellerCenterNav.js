'use strict';

/**
 * Puts the one-row "Reseller Center" navigation at the top of every reseller-related admin page,
 * so everything about resellers sits together. Only GET pages are touched; the page itself is unchanged.
 */
const PREFIXES = ['/admin/reseller-center', '/admin/resellers', '/admin/reseller-verifications', '/admin/reseller-deposits',
  '/admin/reseller-withdrawals', '/admin/reseller-orders', '/admin/reseller-commerce', '/admin/reseller-bonus', '/admin/affiliates'];

const applies = (path) => PREFIXES.some((p) => path === p || path.startsWith(`${p}/`));
const CONTENT_OPEN = /(<div class="content-page">\s*<div class="content[^"]*">)/;

function resellerCenterNav(req, res, next) {
  if (req.method !== 'GET' || !applies(req.path)) return next();
  const render = res.render.bind(res);
  res.render = function renderWithNav(view, options, callback) {
    if (typeof options === 'function') { callback = options; options = {}; }
    render(view, options || {}, (error, html) => {
      if (error) return callback ? callback(error) : next(error);
      if (!CONTENT_OPEN.test(html)) return callback ? callback(null, html) : res.send(html);
      res.app.render('admin/partials/reseller-nav', { ...res.locals, ...(options || {}) }, (navError, nav) => {
        const out = navError ? html : html.replace(CONTENT_OPEN, (open) => open + nav);
        return callback ? callback(null, out) : res.send(out);
      });
    });
  };
  return next();
}

module.exports = resellerCenterNav;
module.exports.applies = applies;
