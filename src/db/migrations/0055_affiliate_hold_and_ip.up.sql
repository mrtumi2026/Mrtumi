-- Migration 0055 (UP): affiliate commission hold after delivery and self-purchase IP check.
ALTER TABLE `affiliates`
  ADD COLUMN `signup_ip` VARCHAR(64) NOT NULL DEFAULT '' AFTER `payout_account`,
  ADD COLUMN `last_login_ip` VARCHAR(64) NOT NULL DEFAULT '' AFTER `signup_ip`;
ALTER TABLE `affiliate_commissions`
  ADD COLUMN `delivered_at` DATETIME DEFAULT NULL AFTER `approved_at`,
  ADD KEY `idx_aff_comm_status_delivered` (`status`, `delivered_at`);
