# HANDOVER — Mr. Tumi (read this first)

Updated: 2026-12-01 (Asia/Dhaka). `main` is the maintained branch. This file is the current status; older reports are history, so do not rely on their "ready" claims. Earlier versions of this file are in Git history. This repository is publicly readable, so security details are left out. Ask the owner.

## State on 2026-12-01
- Release `970cd83` was deployed to mrtumi.com on 3 Dec 2026 (database backup `mt_20261203_a.sql.gz` taken first). Database migrations are applied through `0049` (fraud check usage, Google/Facebook sign-in links). Later commits may change documents only; compare `git rev-parse HEAD` on the server with `origin/main`.
- Checked on live after the deploy: server health check, a set of store and admin pages, admin product edit pages, colour photos on a demo product, and the vendor fraud check showing delivery counts only.
- Demo and test data is still on the live store at the owner's request, so he can check it himself. Delete it only after he asks, after a fresh database backup, and without breaking the ledgers.

## Live update (owner approval required each time)
1. Owner signs in to cPanel. In Terminal: `source ~/nodevenv/mrtumi/22/bin/activate && cd ~/mrtumi`.
2. Take a database backup outside the web root (`~/db_backups`, mode 600) and check it with `gzip -t`. A restore was rehearsed on 2026-12-01: see below.
3. `git fetch origin main`, then `git merge --ff-only <full commit SHA>`.
4. Only if there is a new migration the owner approved: `CONFIRM_PRODUCTION_MIGRATION=true node scripts/migrate.js up`.
5. `touch tmp/restart.txt`, then `node scripts/health-check.js` and check `stderr.log` for new errors.

The signed release ticket used by `deploy.sh` is paused by the owner until the final version. Never create or sign a ticket on the owner's behalf.

## How things work now
- Courier: the vendor sends a booking request and the admin approves it. **Approval on live books a real parcel.** Pickup from a vendor address needs that vendor's Pathao Store ID on the approvals page. The webhook is `POST /webhooks/courier/pathao` (404 until a webhook secret is saved). No courier report marks money as received.
- Email uses the Brevo HTTPS API (the host blocks SMTP). SMS supports BulkSMSBD.
- Vendors see delivery counts only in courier checks; buyer names, orders and addresses stay private.
- Product options can each have a photo; one photo per colour is shared by its sizes.
- The About page keeps a draft notice until the owner approves the copy in Admin > Settings.

- Restore rehearsal (2026-12-01): `~/db_backups/mt_20261201_b.sql.gz` was restored into the separate database `mrtumico_restoretest`. All 144 tables came back; row counts matched in 137, and the 7 differences were changes made after the backup. Row counts were compared, not row contents. Uploaded files are not in this backup. The test database is kept until the owner says to remove it.

## Open for the owner
- Set up regular backups of the database and uploads.
- Approve the About copy, have the policy pages reviewed by a lawyer.
- Review the delivery charge against courier cost.

## Not verified
- Real money movement, a real courier parcel, full password recovery with a real SMS, and a restore of uploaded files.
- Real devices and browsers other than Chromium-based ones.

## Known issue
- Fraud check (not yet on live until migration 0048 is deployed): BD Courier first (`https://api.bdcourier.com/courier-check`, reply read from `data.summary`), then the store's own record. No score is shown for a new buyer or when no order has finished. Administrators are unlimited. A vendor has 5 free checks plus 2 per open order (`vendor_fraud_check_usage`). A vendor's check is used only when BD Courier answers; a failed call or BD Courier being off uses none, but a vendor with no check left gets no new result. A BD Courier answer (parcel counts only, phone as a hash) is kept 7 days in `fraud_check_results` and reused for vendors and administrators without asking BD Courier or using a check (`SAVE_DAYS` in `fraudResultRepository.js`; kept short because BD Courier's public terms forbid a permanent database). It is assumed BD Courier counts every successful reply against the plan; not confirmed. Migration 0048 creates both tables. The administrator can switch BD Courier off for vendor checks. The owner states he has BD Courier's permission for vendor use (their public terms require it in writing). Never tested with a real BD Courier key.

- Partner password recovery (not yet on live; no schema change): `/vendor/forgot`, `/reseller/forgot`, `/affiliate/forgot` send a 6-digit SMS code (10 minutes, 3 codes and 10 tries per hour per account type and number); a reset signs out that account's sessions. The reply is the same whether the account exists or not. SMS only; if SMS recovery is off the page shows the hotline. Browser-tested locally with a mocked SMS sender; real SMS delivery not tested. Vendor registration now says separately whether the mobile number or the email is already used.

- Home page (live since 970cd83; no schema change). Order from 4 Dec: hero slider (admin adds up to 5), Flash Sale, banner `after_flash`, Hot Deal, banner `after_hot` (old `home_mid` also shows here), For you, banner `after_foryou`, gift corner, category sections, new and popular shops last, then blog: three product cards per row on phones (six on desktop; other pages unchanged); Flash Sale and Hot Deal headings are one-line strips whose countdown appears only when an end time is set in Admin → Flash Sale & Hot Deal; no category icon row; the benefit strip shows only items added in Admin → Feature Bar; "For you" shows 24 products, one per shop before any second, in-stock first, reshuffled each Bangladesh day; Flash Sale, Hot Deal (up to 30 each, products ticked in Admin → Flash Sale & Hot Deal) and up to 24 shops (new and best-selling by turns) are two-row rails that slide by themselves and by hand; one optional middle banner (banner placement `home_mid`) sits between the offers and the shops; the product page shows 12 related products (same category, then same shop, then best sellers); at most 6 large category sections. The administrator can limit which vendors rotate, set which shops come first, and choose the sections at `/admin/home-page` (settings keys `home_*`; empty means automatic). "For you" replaces the newest-12 block. The save form is limited by Express's 1000-field default, reached at roughly 400 shops.
- On live since 3 Dec: the customer care number moved from the top bar to the footer (tap to call). The blog rule box is replaced by a one-time pop-up, in Bangla and English, shown right after a member subscribes.
- On live since 3 Dec, off until the owner saves keys and switches it on: AI sales agent in the Live Support chat (`src/services/storeAssistantService.js`, Google Gemini generateContent, no schema change). Off until the owner saves a key at `/admin/gemini-ai/settings` and switches it on. Sends only public shop data and the question; messages with phone numbers, emails, links or long references are not sent. Product cards are built from our data. The daily limit is counted per app process. Tested with a stand-in for Google only: never with a real key. The owner must check Google's terms (18+ audience rule, free-tier data use) before switching it on. The admin "Gemini AI" report page is still a fixed report, not AI.
- On live since 3 Dec, off until the owner saves keys and switches it on: the admin "Gemini AI" page answers with Gemini when switched on (`src/services/adminAssistantService.js`, own switch `gemini_admin_enabled`). Google gets the typed question and a menu guide only; shop figures are added on our server.
- On live since 3 Dec, off until the owner saves keys and switches it on: Facebook Page auto-post (`src/services/facebookPageService.js`), off by default. Posts new in-house products and newly approved vendor products, not edits or CSV imports. Token stored encrypted; attempts in `audit_logs`; no schema change. Not tested against the real Facebook API.
- On live since 3 Dec, off until the owner saves keys and switches it on: Google and Facebook customer sign-in (`src/services/socialLoginService.js`, migration 0049 adds only `customer_social_logins`; the owner approved the table on 1 Dec). Off until each switch is on and both keys are saved at `/admin/social-login/settings`. One click: an unknown sign-in creates a new account with no form (owner's request, 1 Dec 23:20). Such an account holds a random `social-…` marker in `customers.phone` (`src/utils/socialPhone.js`), has no password, and the marker is never shown; the delivery number typed at checkout is not saved to the account. Accounts are never joined by email. An existing customer joins from My account with the old number and password, only while the new account has no orders or wallet money (the empty one is switched off, not deleted). A social account cannot order with a number that has a password account, and cannot use the blog (it needs a subscribed number). Links are removed by password recovery and account anonymization. Meta data-deletion instructions page: `/data-deletion`. Not tested against real Google or Facebook.

## Rules
- Keep every super admin option. Repair broken ones; do not remove them.
- No secrets in Git or chat. No production deploy, migration or deletion without the owner's approval.

## Deploy facts (owner supplied)
App root `/home/mrtumico/mrtumi`; startup `app.js`; Node 22; DB `mrtumico_Mrtumi`; rehearsal DB `mrtumico_rehearsal`; uploads `/home/mrtumico/uploads`; vendor docs `/home/mrtumico/vendor_docs`; restart `tmp/restart.txt`.
Run `npm ci` only when `package-lock.json` changed. Back up the database before any migration, and uploads before any file work.
- Admin menu (`views/admin/partials/sidebar.ejs`): 6 groups with small headings, a search box, a short "Today" list of waiting work and a "Most used" list kept in the browser. It is one data list at the top of the file. Every page of the older menu is still there (checked by `tests/admin-menu.test.js`); only repeated links were merged.
