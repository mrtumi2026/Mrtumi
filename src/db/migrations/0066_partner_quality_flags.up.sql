-- Migration 0066 (UP): a reseller with 3 or more returns at the door in one month gets a flag.
-- While a flag is open or forfeited, that month's bonuses of the reseller are held. The administrator decides.
CREATE TABLE IF NOT EXISTS `partner_quality_flags` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `reseller_id` BIGINT UNSIGNED NOT NULL,
  `period` CHAR(7) NOT NULL,
  `return_count` SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  `status` VARCHAR(12) NOT NULL DEFAULT 'open' COMMENT 'open, released, forfeited, cleared',
  `admin_note` VARCHAR(300) NOT NULL DEFAULT '',
  `decided_by` BIGINT UNSIGNED NULL DEFAULT NULL,
  `decided_at` DATETIME NULL DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_partner_quality_flag` (`reseller_id`, `period`),
  KEY `idx_partner_quality_status` (`status`, `created_at`),
  CONSTRAINT `fk_partner_quality_reseller` FOREIGN KEY (`reseller_id`) REFERENCES `resellers` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
