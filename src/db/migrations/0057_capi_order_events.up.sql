-- Remembers the browser identifiers of each order (for Meta Conversions API matching)
-- and whether the "ConfirmedPurchase" event was sent after delivery and the return window.
CREATE TABLE IF NOT EXISTS `capi_order_events` (
  `order_id` BIGINT UNSIGNED NOT NULL,
  `fbp` VARCHAR(120) NOT NULL DEFAULT '',
  `fbc` VARCHAR(255) NOT NULL DEFAULT '',
  `client_ua` VARCHAR(500) NOT NULL DEFAULT '',
  `confirmed_sent_at` DATETIME NULL DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`order_id`),
  KEY `idx_capi_order_pending` (`confirmed_sent_at`, `order_id`),
  CONSTRAINT `fk_capi_order_events_order` FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
