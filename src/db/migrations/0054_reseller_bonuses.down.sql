ALTER TABLE `reseller_transactions` DROP COLUMN `fee_paisa`, DROP COLUMN `bonus_paisa`;
ALTER TABLE `partner_wallets` DROP COLUMN `bonus_balance`;
ALTER TABLE `resellers` DROP KEY `idx_resellers_team`, DROP COLUMN `team_id`;
DROP TABLE IF EXISTS `reseller_teams`;
DROP TABLE IF EXISTS `reseller_bonuses`;
