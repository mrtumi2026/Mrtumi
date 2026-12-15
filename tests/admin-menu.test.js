'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const sidebar = fs.readFileSync(path.join(__dirname, '..', 'views/admin/partials/sidebar.ejs'), 'utf8');

// Every page the old admin menu linked to. The new menu may group them differently but may not lose one.
const OLD_LINKS = [
  "/admin/account/password",
  "/admin/ads-analytics",
  "/admin/ads-analytics/facebook",
  "/admin/ads-analytics/google",
  "/admin/ads-analytics/tiktok",
  "/admin/affiliates",
  "/admin/attendances",
  "/admin/audit-logs",
  "/admin/banner/manage",
  "/admin/blog/community",
  "/admin/blog/create",
  "/admin/blogs",
  "/admin/bonuses",
  "/admin/brands/manage",
  "/admin/campaign/create",
  "/admin/campaign/manage",
  "/admin/categories/manage",
  "/admin/childcategories/manage",
  "/admin/color/manage",
  "/admin/complaints",
  "/admin/contact-messages",
  "/admin/contact/manage",
  "/admin/coupon/create",
  "/admin/coupon/manage",
  "/admin/courier/requests",
  "/admin/courierapi/manage",
  "/admin/cron-jobs",
  "/admin/customer",
  "/admin/customer/ip-block",
  "/admin/customer/recovery",
  "/admin/d7/returns",
  "/admin/dashboard",
  "/admin/deals",
  "/admin/delivery-boys",
  "/admin/delivery-withdrawals",
  "/admin/delivery/divisions",
  "/admin/email-setting",
  "/admin/employees",
  "/admin/error-log",
  "/admin/expenses",
  "/admin/facebook-capi/settings",
  "/admin/facebook-page/settings",
  "/admin/features/manage",
  "/admin/fraud-settings",
  "/admin/fund",
  "/admin/gemini-ai/settings",
  "/admin/gemini-chat",
  "/admin/home-page",
  "/admin/incomplete-registrations",
  "/admin/inhouse-products/manage",
  "/admin/leaves",
  "/admin/license-info",
  "/admin/manual-fraud-check",
  "/admin/newsletter-subscribers",
  "/admin/order-restriction-settings",
  "/admin/order/all",
  "/admin/order/cancelled",
  "/admin/order/completed",
  "/admin/order/create",
  "/admin/order/in-courier",
  "/admin/order/on-the-way",
  "/admin/order/pending",
  "/admin/order/processing",
  "/admin/order/unpaid",
  "/admin/orderstatus/manage",
  "/admin/page/manage",
  "/admin/partner-dues",
  "/admin/payment-gateways",
  "/admin/payment-records",
  "/admin/permissions/manage",
  "/admin/phase06",
  "/admin/phase08/incomplete",
  "/admin/phase08/orders",
  "/admin/phase08/refunds",
  "/admin/phase08/settings",
  "/admin/pixels/manage",
  "/admin/popup",
  "/admin/privacy/policies",
  "/admin/privacy/requests",
  "/admin/products/create",
  "/admin/products/manage",
  "/admin/products/pending",
  "/admin/products/wholesale",
  "/admin/purchases/manage",
  "/admin/refunds",
  "/admin/refunds?status=approved",
  "/admin/refunds?status=pending",
  "/admin/refunds?status=succeeded",
  "/admin/reports/expenses",
  "/admin/reports/orders",
  "/admin/reports/profit-loss",
  "/admin/reports/purchases",
  "/admin/reports/stock",
  "/admin/reseller-commerce",
  "/admin/reseller-commerce#orders",
  "/admin/reseller-deposits",
  "/admin/reseller-orders",
  "/admin/reseller-verifications",
  "/admin/reseller-withdrawals",
  "/admin/resellers",
  "/admin/review/pending",
  "/admin/reviews",
  "/admin/roles/manage",
  "/admin/salaries",
  "/admin/salary-payments",
  "/admin/sale-notification",
  "/admin/seo-settings",
  "/admin/settings/manage",
  "/admin/sitemap",
  "/admin/size/manage",
  "/admin/sms/custom-send",
  "/admin/smsgeteway/manage",
  "/admin/social-login/settings",
  "/admin/social-media/manage",
  "/admin/subcategories/manage",
  "/admin/suppliers/manage",
  "/admin/tag-manager/manage",
  "/admin/test-data",
  "/admin/tiktok-pixels/manage",
  "/admin/updates",
  "/admin/users/manage",
  "/admin/vendor-applications?status=pending",
  "/admin/vendor-verifications",
  "/admin/vendor-withdrawals",
  "/admin/vendors",
  "/admin/vendors/subscriptions",
  "/admin/wallet-credit"
];

const resellerNav = fs.readFileSync(path.join(__dirname, '..', 'views/admin/partials/reseller-nav.ejs'), 'utf8');
// Reseller pages now live under one Reseller Center menu entry; its tab bar must still link to each of them.
const listed = new Set([...(sidebar + resellerNav).matchAll(/'(\/admin\/[^']+)'/g)].map((match) => match[1]));
const written = new Set([...sidebar.matchAll(/(?:href|action)="(\/admin\/[^"<]+)"/g)].map((match) => match[1]));

test('the new admin menu keeps every page the old menu had', () => {
  const missing = OLD_LINKS.filter((link) => !listed.has(link) && !written.has(link));
  assert.deepEqual(missing, []);
});

test('the menu has six groups, a search box and a list of waiting work', () => {
  assert.equal((sidebar.match(/\{ id: '/g) || []).length, 6);
  assert.match(sidebar, /id="menuSearch"/);
  assert.match(sidebar, /const todayWork = \[/);
  assert.match(sidebar, /id="menu-frequent"/);
});

test('a page appears once, except the few that belong in two places', () => {
  const counts = new Map();
  for (const match of sidebar.matchAll(/^\s*\['(\/admin\/[^']+)', /gm)) counts.set(match[1], (counts.get(match[1]) || 0) + 1);
  const twice = [...counts].filter(([, n]) => n > 1).map(([href]) => href).sort();
  // The waiting lists repeat a page on purpose: the shortcut in Today and the real place in its group.
  assert.deepEqual(twice, ['/admin/order/pending', '/admin/partner-quality', '/admin/products/pending', '/admin/review/pending']);
});

test('permission checks of the old menu are still applied', () => {
  for (const permission of ['orders.manage', 'returns.review', 'refunds.review', 'settings.manage', 'staff.manage', 'roles.manage', 'audit_logs.view', 'test_data.manage', 'privacy.manage', 'privacy.review', 'finance.view', 'finance.manage', 'assistant.report', 'dashboard.view']) {
    assert.ok(sidebar.includes(`'${permission}'`), `${permission} still guards its menu entry`);
  }
  assert.match(sidebar, /const can = /);
  assert.match(sidebar, /can\(item\[2\]\)/);
});

test('cache clearing stays a protected POST form and the search never writes HTML from stored text', () => {
  assert.match(sidebar, /<form action="\/admin\/clear-cache" method="POST"/);
  assert.match(sidebar, /name="_csrf" value="<%= csrfToken %>"/);
  assert.doesNotMatch(sidebar, /innerHTML/);
  assert.match(sidebar, /safeHref = \/\^\\\/admin\\\//);
});
