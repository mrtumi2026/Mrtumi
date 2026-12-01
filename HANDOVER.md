# HANDOVER — Mr. Tumi (read this first)

Updated: 2026-12-01 (Asia/Dhaka). `main` is the maintained branch. This file is the current status; older reports are history, so do not rely on their "ready" claims. Earlier versions of this file are in Git history. This repository is publicly readable, so security details are left out. Ask the owner.

## State on 2026-12-01
- Release `fb027b9` was deployed to mrtumi.com. Database migrations are applied through `0047` (product option photos). Later commits may change documents only; compare `git rev-parse HEAD` on the server with `origin/main`.
- Checked on live after the deploy: server health check, a set of store and admin pages, admin product edit pages, colour photos on a demo product, and the vendor fraud check showing delivery counts only.
- Demo and test data is still on the live store at the owner's request, so he can check it himself. Delete it only after he asks, after a fresh database backup, and without breaking the ledgers.

## Live update (owner approval required each time)
1. Owner signs in to cPanel. In Terminal: `source ~/nodevenv/mrtumi/22/bin/activate && cd ~/mrtumi`.
2. Take a database backup outside the web root (`~/db_backups`, mode 600) and check it with `gzip -t`. A restore of these backups has not been rehearsed.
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

## Open for the owner
- Rehearse a database restore; set up regular backups of the database and uploads.
- Approve the About copy, set the Trusted vendor plan price, have the policy pages reviewed by a lawyer.
- Review the delivery charge against courier cost.

## Not verified
- Real money movement, a real courier parcel, full password recovery, and a restore of a live backup.
- Real devices and browsers other than Chromium-based ones.

## Known issue
- The courier fraud check shows a 100% success score when there are no parcels to measure.

## Rules
- Keep every super admin option. Repair broken ones; do not remove them.
- No secrets in Git or chat. No production deploy, migration or deletion without the owner's approval.

## Deploy facts (owner supplied)
App root `/home/mrtumico/mrtumi`; startup `app.js`; Node 22; DB `mrtumico_Mrtumi`; rehearsal DB `mrtumico_rehearsal`; uploads `/home/mrtumico/uploads`; vendor docs `/home/mrtumico/vendor_docs`; restart `tmp/restart.txt`.
Run `npm ci` only when `package-lock.json` changed. Back up the database before any migration, and uploads before any file work.
