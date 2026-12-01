-- One row for every fraud check a vendor has used. What is left is worked out from these rows:
-- 5 free checks per vendor, then 2 for each of the vendor's orders while that order is still open.
-- The searched number is kept only as a hash. No courier result is stored.
CREATE TABLE IF NOT EXISTS `vendor_fraud_check_usage` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `vendor_id` BIGINT UNSIGNED NOT NULL,
  `phone_hash` CHAR(64) NOT NULL,
  `source` VARCHAR(8) NOT NULL,
  `vendor_sub_order_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_vendor_fraud_usage_vendor` (`vendor_id`,`source`),
  KEY `idx_vendor_fraud_usage_phone` (`vendor_id`,`phone_hash`,`created_at`),
  KEY `idx_vendor_fraud_usage_sub_order` (`vendor_sub_order_id`),
  CONSTRAINT `fk_vendor_fraud_usage_vendor` FOREIGN KEY (`vendor_id`) REFERENCES `vendors` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
