'use strict';

/**
 * EJS view engine with one safety net: a Date printed with `<%= %>` is shown as a
 * readable Asia/Dhaka date, never as "Sun Nov 29 2026 06:00:00 GMT+0600 (...)".
 * Pages that need Bangla dates keep calling `fmt.date` / `fmt.dateTime`.
 */
const ejs = require('ejs');
const { formatDhakaDate, formatDhakaDateTime } = require('./formatters');

function escapeForView(value) {
  if (value instanceof Date) {
    // DATE columns arrive as exactly 00:00 UTC and carry no time of day.
    const dateOnly = value.getTime() % 86400000 === 0;
    return ejs.escapeXML(dateOnly ? formatDhakaDate(value, 'en') : formatDhakaDateTime(value, 'en'));
  }
  return ejs.escapeXML(value);
}

function renderView(filePath, options, callback) {
  const settings = options.settings || {};
  ejs.renderFile(
    filePath,
    options,
    { escape: escapeForView, views: settings.views, cache: Boolean(settings['view cache']) },
    callback
  );
}

module.exports = { escapeForView, renderView };
