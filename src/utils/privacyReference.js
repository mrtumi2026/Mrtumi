'use strict';

// The Request ID shown to the customer and to the reviewer. It is built from the row's
// own unique number, so two requests can never share one and nothing extra is stored.
function privacyRequestReference(id, createdAt) {
  const date = createdAt ? new Date(createdAt) : new Date();
  const year = Number.isNaN(date.getTime()) ? new Date().getUTCFullYear() : date.getUTCFullYear();
  return `PR-${year}-${String(Number(id)).padStart(6, '0')}`;
}

// Reads a typed Request ID (PR-2026-000012) or a bare number back into the row number.
function privacyRequestIdFrom(text) {
  const match = /^\s*#?\s*(?:PR-?\d{4}-?)?0*([1-9]\d{0,9})\s*$/i.exec(String(text || ''));
  return match ? Number(match[1]) : null;
}

module.exports = { privacyRequestReference, privacyRequestIdFrom };
