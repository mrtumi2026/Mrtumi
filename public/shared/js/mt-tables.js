/*
 * Panel tables on phones. A table that does not fit the screen is shown as one card per row, with the
 * column name above each value, so no value or button is left off-screen. Tables that fit stay tables.
 * Only classes and data-label attributes are set; cells, inputs and forms are not moved or changed.
 */
(function () {
  'use strict';
  var PHONE = 768;

  function headings(table) {
    var rows = table.tHead ? table.tHead.rows : [];
    if (rows.length !== 1) return null;
    var names = [];
    Array.prototype.forEach.call(rows[0].cells, function (th) {
      var name = th.textContent.replace(/\s+/g, ' ').trim();
      for (var i = 0; i < th.colSpan; i += 1) names.push(name);
    });
    return names;
  }

  function label(table) {
    var names = headings(table);
    if (!names) return false;
    Array.prototype.forEach.call(table.tBodies, function (body) {
      Array.prototype.forEach.call(body.rows, function (row) {
        var column = 0;
        Array.prototype.forEach.call(row.cells, function (cell) {
          var name = cell.colSpan > 1 ? '' : names[column];
          if (name) cell.setAttribute('data-label', name);
          else cell.removeAttribute('data-label');
          column += cell.colSpan;
        });
      });
    });
    return true;
  }

  function fit(table) {
    // Admin list tables are already cards on phones; they only need the translated column names.
    if (table.classList.contains('mt-card-table')) return;
    table.classList.remove('mt-auto-cards');
    var box = table.parentElement;
    if (window.innerWidth >= PHONE || !box || !box.clientWidth) return;
    if (table.scrollWidth > box.clientWidth + 4) table.classList.add('mt-auto-cards');
  }

  function start() {
    var tables = document.querySelectorAll('.content-page table:not(.mt-no-cards)');
    Array.prototype.forEach.call(tables, function (table) {
      if (!label(table)) return;
      fit(table);
      var width = table.parentElement.clientWidth;
      // A table inside a closed tab or fold has no width yet; it is measured when it gets one.
      if (window.ResizeObserver) {
        new ResizeObserver(function () {
          var next = table.parentElement.clientWidth;
          if (next === width) return;
          width = next;
          window.requestAnimationFrame(function () { fit(table); });
        }).observe(table.parentElement);
      }
      if (window.MutationObserver) {
        new MutationObserver(function () { label(table); fit(table); })
          .observe(table, { childList: true, subtree: true });
      }
    });
  }

  if (document.readyState === 'complete') start();
  else window.addEventListener('load', start);
})();
