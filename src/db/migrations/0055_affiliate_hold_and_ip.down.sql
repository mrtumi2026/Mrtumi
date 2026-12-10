-- Migration 0055 (DOWN)
ALTER TABLE `affiliate_commissions` DROP KEY `idx_aff_comm_status_delivered`, DROP COLUMN `delivered_at`;
ALTER TABLE `affiliates` DROP COLUMN `last_login_ip`, DROP COLUMN `signup_ip`;
