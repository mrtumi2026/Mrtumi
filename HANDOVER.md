# HANDOVER — Mr. Tumi (read this first)

Updated: 2026-11-30 (Asia/Dhaka). Single maintained branch: `main`. The live site (mrtumi.com) is updated from `origin/main` by fast-forward in cPanel Terminal, then `tmp/restart.txt` and `node scripts/health-check.js`. Live database migrations are applied through `0046`.
To know what is live, compare `git rev-parse HEAD` on the server with `origin/main`; this file does not record it.
This file is the current status. Older status/report documents are history; do not rely on their "ready" claims. The sections below the 2026-11-30 section are the 2026-11-26 record and are partly outdated (email now uses the Brevo HTTPS API because the host blocks SMTP).
Security details are intentionally brief. Ask the owner.

## 2026-11-30 live courier tracking (no database change)
- Flow: vendor sends a booking request, admin approves it (dashboard card and Orders → Vendor Courier Approvals), the parcel is booked on the shop's courier account.
- Pathao pickup from the vendor address: create a store in the Pathao panel with the vendor's address and save its Store ID for that vendor on the approvals page (kept in `courier_apis.service_options_json.vendor_stores`). Without it the booking is refused unless the admin ticks "collect from my main pickup point".
- Live updates: `POST /webhooks/courier/pathao` (404 until a webhook secret is saved in Admin → Courier API; also save the integration secret Pathao shows). Reports go to `courier_webhook_logs`. Vendor parcels move by themselves; own-product orders keep their status until the admin changes it. No report marks money as received.
- Fallback without the webhook: "Check courier status" (order page), vendor tracking sync, or `npm run courier:sync-tracking`.
- Timeline: admin order page and approvals page, vendor orders, customer order page.

## 2026-11-30 audit fixes (no database change)
- Mobile hero and floating chat button; static asset cache headers; front-end libraries served from `public/lib` (see `THIRD_PARTY_LICENSES.md`); SEO fallbacks, sitemap and `/privacy-policy`; stricter newsletter check; affiliate passwords 10-72 characters; basic enforced CSP; session cookie renamed to `mrtumi_sid` (everyone signs in again once after deploy).
- Readable order and payment labels for customers; courier "COD due" screen shows what is really to be collected and amounts in taka; admin banner image upload and product image preview fixed.
- About-page draft banner is hidden only after the owner sets "policy copy approved" in Admin > Settings.
- Still open for the owner: database backups, admin two-factor sign-in (needs an approved plan), ownership and courier production credentials.

## Rules
- Deploy only a tagged, owner-approved release from `main`.
- Owner launch scope: own products, vendors and resellers together; referral and affiliate must work.
- Keep every super admin option. Repair broken ones; do not remove them.
- No secrets in Git or chat. No production deploy, migration or deletion without the owner's approval.
- No database migration was added on this branch.

## Done on this branch
- Unused or unfinished payment-gateway and courier endpoints are disabled; manual bKash/Nagad/Rocket review works.
- SMTP email (e.g. Brevo) with admin settings and a test button. New dependency: nodemailer.
- Admin menu pages that failed in production now work, including create/approve/delete.
- Vendor money: admin buttons for vendor order delivery and COD reconciliation (Admin > Vendors > Vendor orders & settlement). Settlement release and vendor withdrawal verified.
- Referral/affiliate rewards are now credited when vendor delivery completes an order; quick orders keep affiliate attribution; affiliate withdrawal debit is atomic.
- New Admin > Affiliate & Referral page (withdrawal decisions, commission rates, referral settings).
- Broken legacy vendor split is no longer called (files kept; do not reconnect them).
- Vendor courier quote button no longer errors. Parcel weight is assumed to be 500 g per unit.
- Provenance note: part of the first payment/courier edit and `tests/launch-blockers.test.js` appeared in the workspace without a recorded step in the assistant's history. It was read and re-tested; an independent review is advised.

## Fixed after form-level and browser testing
- Orders could not be shipped 30 minutes after checkout (stock reservation expiry). Reservations now last 90 days and any active one can be shipped. If `reservations:expire --apply` is ever scheduled, it releases holds older than 90 days.
- Delivery through the vendor screens did not reduce stock. Cancelling an order left the vendor's part open.
- Checkout page printed raw JavaScript (missing script tags, present since v3.5.0). With the tags restored the OTP script runs; keep OTP mode off, as the live OTP path is not verified.
- Own-product cash on delivery orders could never be marked paid. New button on the admin order page for delivered COD orders without vendor items; it needs a receipt/remittance reference and is audit logged. The Payment Status dropdown in the edit form still refuses changes.
- Vendor product edit always failed and wiped image/descriptions; signed-in customers lost vendor variant products from the cart; new vendors had no store page until they saved their profile.
- Reseller order form no longer offers products with variants (reseller variant ordering is not built). Affiliate panel now shows success and error messages.

## Owner-approved rules now implemented
- Customer wallet at checkout: signed-in customers (order phone must match the account) may pay at most N% of the product price after coupon, delivery charge excluded, rounded down to whole taka. Default N=20; change it in Admin > Affiliate & Referral > Customer wallet payment (0 switches it off; 100 is not allowed). Main checkout only, not quick order or campaign pages.
  - The wallet part is stored inside `orders.discount_paisa`, so `total_paisa` is the cash still to be paid; sales and discount reports reflect that. `customer_wallet_transactions` records the wallet amount, and it returns to the wallet when the order is cancelled, failed or returned.
- Reseller orders for our own products: delivered, then admin presses "Money received" (Admin > Reseller Commerce > Wallets), then after the return window "Release all matured settlements". Only then can the reseller withdraw. An open return or refund holds the earning.
- A referral order placed with the referrer's own phone number earns nothing.

## Open items
1. Referral/affiliate rewards and reseller earnings already released are not reversed if the order is returned later. Affiliate commission is calculated on the cash total including delivery charge.
2. A partial return does not return any wallet money automatically; it comes back only when the whole order becomes cancelled, failed or returned.
3. Removing items from a wallet order in admin does not recalculate the wallet part. Cancel and reorder instead.
4. If the admin changes the PARENT order status of a vendor order directly, the vendor settlement is not created. Use the vendor orders screen.
5. An order containing both our own and vendor products is not marked paid automatically: COD reconciliation covers only the vendor part.
6. Resellers cannot order products that have variants. Reseller deposits are disabled by design on MySQL.
7. The return window defaults to 0 days (Admin > Reseller Commerce > settings). Set it (e.g. 7) before releasing any money.
8. On narrow phones the admin order list and customer order history need sideways scrolling.

## Not verified
- cPanel deployment of this code, and a restore rehearsal on the server. (GitHub CI on commit `adce404` passed on MySQL 8.0 and MariaDB 10.11, including its disposable backup/restore step and demo browser checks.)
- Browser checks used local Chromium with CDN libraries served from local copies (charts library not loaded). Real phones and other browsers not checked.
- Not every admin form was submitted; password recovery was checked only with a local test mail server.
- Live SMS (only BulkSMSBD is implemented), Brevo delivery, full password recovery, live Pathao.

## Test evidence
682/682 tests, lint pass, 0 production dependency advisories, on MariaDB 10.11 locally; GitHub CI also passed on MySQL 8.0. On a throwaway database the real forms were submitted for: vendor registration to withdrawal, reseller registration to withdrawal, affiliate link to withdrawal approval, customer account, COD order, cancellation and return, admin create forms and category-type edit popups. Desktop and 375 px mobile checkout passed in Chromium.

## Owner configuration after deploy
- Reseller Commerce: set the return window, and for every product resellers may sell, its eligibility and base (entitlement) price, own products included.
- Email: Admin > Email Settings (host, port, user, SMTP key, verified sender) > Save > Send test. Add Brevo's DNS records.
- SMS: Admin > SMS Gateway Configuration (BulkSMSBD only).
- Courier: Admin > Courier API.

## Deploy facts (owner supplied)
App root `/home/mrtumico/mrtumi`; startup `app.js`; Node 22; DB `mrtumico_Mrtumi`; rehearsal DB `mrtumico_rehearsal`; uploads `/home/mrtumico/uploads`; vendor docs `/home/mrtumico/vendor_docs`; restart `tmp/restart.txt`.
`deploy.sh` requires a signed approval ticket, an out-of-band trust anchor and separate rehearsal DB credentials. Run `npm ci` so nodemailer is installed. Back up database and uploads first.

## Server and repository cleanup (2026-11-26, owner approved)
- Removed from the server: the old PHP site in `public_html` (kept `.htaccess`, `.well-known`, `cgi-bin`), old backups, archives, copies, the old rehearsal checkout and trash. One archive there had been downloadable from the web; it is gone. Owner must change every password and key it could have held.
- `~/pre_launch_backup` holds copies of the old `.htaccess` and app `.env`. Delete after the new release has run well.
- `public_html/.htaccess` still has old PHP and unrelated redirect lines. Remove them at release time; keep the Passenger lines.
- Database and uploads are not yet reset. Reset them during the fresh release.
- Repository: old reports and QA output removed (still in Git history); older planning records moved to `docs/internal/`.
