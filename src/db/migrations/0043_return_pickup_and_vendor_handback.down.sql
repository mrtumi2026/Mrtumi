-- Migration 0043 (DOWN).
ALTER TABLE `customer_return_items` DROP KEY `idx_return_item_handback`;

ALTER TABLE `customer_return_items` DROP COLUMN `handback_at`;

ALTER TABLE `customer_return_items` DROP COLUMN `handback_by`;

ALTER TABLE `customer_return_items` DROP COLUMN `handback_note`;

ALTER TABLE `customer_return_items` DROP COLUMN `handback_status`;

ALTER TABLE `customer_return_requests` DROP COLUMN `cost_settled_at`;

ALTER TABLE `customer_return_requests` DROP COLUMN `pickup_cost_paisa`;

ALTER TABLE `customer_return_requests` DROP COLUMN `fee_payer`;

ALTER TABLE `customer_return_requests` DROP COLUMN `pickup_tracking`;

ALTER TABLE `customer_return_requests` DROP COLUMN `pickup_courier`;

ALTER TABLE `customer_return_requests` DROP COLUMN `pickup_method`;
