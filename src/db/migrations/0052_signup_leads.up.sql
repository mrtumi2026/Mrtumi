-- Partly filled seller / reseller / affiliate sign-up forms. Saved as soon as a valid mobile number is typed,
-- so the team can call the person. Never holds passwords, NID numbers or uploaded documents.
CREATE TABLE IF NOT EXISTS `signup_leads` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `role` VARCHAR(16) NOT NULL,
  `phone` VARCHAR(20) NOT NULL,
  `name` VARCHAR(191) NOT NULL DEFAULT '',
  `shop_name` VARCHAR(191) NOT NULL DEFAULT '',
  `email` VARCHAR(191) NOT NULL DEFAULT '',
  `district` VARCHAR(80) NOT NULL DEFAULT '',
  `details_json` TEXT NULL,
  `lead_status` VARCHAR(16) NOT NULL DEFAULT 'new',
  `note` VARCHAR(500) NOT NULL DEFAULT '',
  `touches` INT UNSIGNED NOT NULL DEFAULT 1,
  `ip_address` VARCHAR(64) NOT NULL DEFAULT '',
  `first_seen_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `last_seen_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_signup_leads_role_phone` (`role`, `phone`),
  KEY `idx_signup_leads_seen` (`last_seen_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
