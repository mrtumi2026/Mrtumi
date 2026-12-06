const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', 'views');
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (
  entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]
));

test('every page layout with a form explains wrong values under the box', () => {
  const layouts = walk(root).filter((file) => file.endsWith('.ejs')
    && fs.readFileSync(file, 'utf8').includes('</body>') && !file.endsWith('order-invoice.ejs') && !file.endsWith('demoshop.ejs'));
  assert.ok(layouts.length >= 9);
  for (const file of layouts) {
    assert.match(fs.readFileSync(file, 'utf8'), /\/js\/form-help\.js/, path.relative(root, file));
  }
});
