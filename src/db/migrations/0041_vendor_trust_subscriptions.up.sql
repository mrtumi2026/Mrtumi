-- Migration 0041 (UP). The Trusted vendor tag is a paid, time-limited subscription.
CREATE TABLE IF NOT EXISTS `vendor_trust_subscriptions` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `vendor_id` BIGINT UNSIGNED NOT NULL,
  `price_paisa` BIGINT UNSIGNED NOT NULL,
  `duration_days` INT UNSIGNED NOT NULL,
  `payment_method` VARCHAR(16) NOT NULL,
  `sender_number` VARCHAR(16) NOT NULL,
  `trx_id` VARCHAR(64) NOT NULL,
  `status` VARCHAR(16) NOT NULL DEFAULT 'pending',
  `decision_reason` VARCHAR(500) NOT NULL DEFAULT '',
  `starts_at` DATETIME DEFAULT NULL,
  `ends_at` DATETIME DEFAULT NULL,
  `decided_by_user_id` BIGINT UNSIGNED DEFAULT NULL,
  `decided_at` DATETIME DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `open_trx_key` VARCHAR(90) GENERATED ALWAYS AS (IF(`status` IN ('pending','approved','revoked'), CONCAT(`payment_method`, ':', `trx_id`), NULL)) STORED,
  `pending_vendor_id` BIGINT UNSIGNED GENERATED ALWAYS AS (IF(`status` = 'pending', `vendor_id`, NULL)) STORED,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_vendor_trust_sub_trx` (`open_trx_key`),
  UNIQUE KEY `uq_vendor_trust_sub_pending` (`pending_vendor_id`),
  KEY `idx_vendor_trust_sub_vendor` (`vendor_id`, `status`, `ends_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- A tag given by hand before this change has no subscription behind it.
UPDATE `vendors`
SET `trust_level` = IF(`identity_verified_at` IS NULL, 'new', 'verified'), `trusted_auto_publish` = 0
WHERE `trust_level` = 'trusted' OR `trusted_auto_publish` = 1;
