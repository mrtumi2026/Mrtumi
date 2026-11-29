-- Migration 0043 (UP). How a returned parcel is collected, who pays for it,
-- and when a vendor takes the returned goods back from the company.
ALTER TABLE `customer_return_requests` ADD COLUMN `pickup_method` VARCHAR(16) NOT NULL DEFAULT '';

ALTER TABLE `customer_return_requests` ADD COLUMN `pickup_courier` VARCHAR(80) NOT NULL DEFAULT '';

ALTER TABLE `customer_return_requests` ADD COLUMN `pickup_tracking` VARCHAR(100) NOT NULL DEFAULT '';

ALTER TABLE `customer_return_requests` ADD COLUMN `fee_payer` VARCHAR(16) NOT NULL DEFAULT '';

ALTER TABLE `customer_return_requests` ADD COLUMN `pickup_cost_paisa` BIGINT UNSIGNED NOT NULL DEFAULT 0;

ALTER TABLE `customer_return_requests` ADD COLUMN `cost_settled_at` DATETIME DEFAULT NULL;

ALTER TABLE `customer_return_items` ADD COLUMN `handback_status` VARCHAR(16) NOT NULL DEFAULT '';

ALTER TABLE `customer_return_items` ADD COLUMN `handback_note` VARCHAR(500) NOT NULL DEFAULT '';

ALTER TABLE `customer_return_items` ADD COLUMN `handback_by` VARCHAR(16) NOT NULL DEFAULT '';

ALTER TABLE `customer_return_items` ADD COLUMN `handback_at` DATETIME DEFAULT NULL;

ALTER TABLE `customer_return_items` ADD KEY `idx_return_item_handback` (`handback_status`);
