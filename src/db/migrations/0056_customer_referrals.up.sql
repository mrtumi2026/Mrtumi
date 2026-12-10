-- Customer referral milestone: a new customer who joined through a referral link and finishes
-- a set amount of successful shopping earns a wallet bonus for themselves and the referrer.
CREATE TABLE IF NOT EXISTS `customer_referrals` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `referral_code` VARCHAR(32) NOT NULL,
  `referrer_customer_id` BIGINT UNSIGNED NOT NULL,
  `referee_customer_id` BIGINT UNSIGNED NOT NULL,
  `referee_phone` VARCHAR(32) NOT NULL DEFAULT '',
  `signup_ip` VARCHAR(64) NOT NULL DEFAULT '',
  `status` VARCHAR(16) NOT NULL DEFAULT 'active',
  `void_reason` VARCHAR(64) NOT NULL DEFAULT '',
  `threshold_paisa` BIGINT NOT NULL DEFAULT 200000,
  `referrer_reward_paisa` BIGINT NOT NULL DEFAULT 5000,
  `referee_reward_paisa` BIGINT NOT NULL DEFAULT 5000,
  `qualified_paisa` BIGINT NOT NULL DEFAULT 0,
  `rewarded_at` DATETIME DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_customer_referrals_referee` (`referee_customer_id`),
  KEY `idx_customer_referrals_referrer` (`referrer_customer_id`,`status`),
  KEY `idx_customer_referrals_status` (`status`,`created_at`),
  CONSTRAINT `fk_cust_ref_referrer` FOREIGN KEY (`referrer_customer_id`) REFERENCES `customers` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_cust_ref_referee` FOREIGN KEY (`referee_customer_id`) REFERENCES `customers` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
