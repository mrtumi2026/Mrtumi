-- Per-product affiliate and reseller offer, an exact commission record per order line,
-- and the reseller registration fee that was due when a reseller signed up.
ALTER TABLE `products`
  ADD COLUMN `affiliate_rate_bps` SMALLINT UNSIGNED NULL DEFAULT NULL,
  ADD COLUMN `reseller_mode` VARCHAR(16) NOT NULL DEFAULT '',
  ADD COLUMN `reseller_rate_bps` SMALLINT UNSIGNED NULL DEFAULT NULL,
  ADD COLUMN `reseller_price_paisa` BIGINT UNSIGNED NULL DEFAULT NULL;

CREATE TABLE IF NOT EXISTS `order_item_affiliate_shares` (
  `order_item_id` BIGINT UNSIGNED NOT NULL,
  `order_id` BIGINT UNSIGNED NOT NULL,
  `affiliate_id` BIGINT UNSIGNED NOT NULL,
  `quantity` INT UNSIGNED NOT NULL,
  `rate_bps` SMALLINT UNSIGNED NOT NULL,
  `base_unit_paisa` BIGINT UNSIGNED NOT NULL,
  `commission_unit_paisa` BIGINT UNSIGNED NOT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`order_item_id`),
  KEY `idx_affiliate_share_order` (`order_id`),
  CONSTRAINT `fk_affiliate_share_item` FOREIGN KEY (`order_item_id`) REFERENCES `order_items` (`id`) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE `resellers`
  ADD COLUMN `registration_fee_paisa` BIGINT UNSIGNED NOT NULL DEFAULT 0;
