'use strict';

// Older products carry the supplier's code inside the colour name, like "Pink (33873)". Shoppers see only the name.
function displayColorName(label) {
  const text = String(label ?? '').trim();
  const cleaned = text.replace(/\s*[([]\s*(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{3,}\s*[)\]]\s*$/, '').trim();
  return cleaned || text;
}

module.exports = { displayColorName };
