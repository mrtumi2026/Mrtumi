-- Bonuses paid to resellers: referral, monthly level (per order) and monthly target.
-- One row per bonus; idem_key makes sure the same bonus is never paid twice.
CREATE TABLE IF NOT EXISTS `reseller_bonuses` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `reseller_id` BIGINT UNSIGNED NOT NULL,
  `kind` VARCHAR(16) NOT NULL,
  `idem_key` VARCHAR(120) NOT NULL,
  `order_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `referee_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `period` CHAR(7) NOT NULL,
  `amount_paisa` BIGINT UNSIGNED NOT NULL,
  `status` VARCHAR(16) NOT NULL DEFAULT 'paid',
  `note` VARCHAR(200) NOT NULL DEFAULT '',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_reseller_bonus_key` (`idem_key`),
  KEY `idx_reseller_bonus_reseller` (`reseller_id`, `created_at`),
  KEY `idx_reseller_bonus_period` (`period`, `status`),
  CONSTRAINT `fk_reseller_bonus_reseller` FOREIGN KEY (`reseller_id`) REFERENCES `resellers` (`id`) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Reseller teams: one leader, members join through the team link (no registration fee).
CREATE TABLE IF NOT EXISTS `reseller_teams` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `leader_id` BIGINT UNSIGNED NOT NULL,
  `name` VARCHAR(80) NOT NULL,
  `code` VARCHAR(16) NOT NULL,
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_reseller_team_leader` (`leader_id`),
  UNIQUE KEY `uq_reseller_team_code` (`code`),
  CONSTRAINT `fk_reseller_team_leader` FOREIGN KEY (`leader_id`) REFERENCES `resellers` (`id`) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE `resellers` ADD COLUMN `team_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  ADD KEY `idx_resellers_team` (`team_id`);

-- Bonus money is kept apart from earnings. It can be withdrawn only together with earnings.
ALTER TABLE `partner_wallets` ADD COLUMN `bonus_balance` BIGINT NOT NULL DEFAULT 0;
ALTER TABLE `reseller_transactions` ADD COLUMN `bonus_paisa` BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN `fee_paisa` BIGINT NOT NULL DEFAULT 0;
