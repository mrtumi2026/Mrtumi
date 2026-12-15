-- Migration 0057 (UP): size sets, product size chart, supplier SKU per option, and a refund percentage on return requests.
ALTER TABLE `customer_return_requests`
  ADD COLUMN `refund_percent` TINYINT UNSIGNED NOT NULL DEFAULT 100;

ALTER TABLE `order_items`
  ADD COLUMN `supplier_sku` VARCHAR(80) NULL;

CREATE TABLE IF NOT EXISTS `size_sets` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `name_bn` VARCHAR(120) NOT NULL,
  `name_en` VARCHAR(120) NOT NULL DEFAULT '',
  `status` TINYINT(1) NOT NULL DEFAULT 1,
  `sort_order` INT NOT NULL DEFAULT 0,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_size_sets_name_en` (`name_en`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `size_set_items` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `size_set_id` BIGINT UNSIGNED NOT NULL,
  `label` VARCHAR(80) NOT NULL,
  `measure_text` VARCHAR(255) NOT NULL DEFAULT '',
  `sort_order` INT NOT NULL DEFAULT 0,
  PRIMARY KEY (`id`),
  KEY `idx_size_set_items_set` (`size_set_id`, `sort_order`),
  CONSTRAINT `fk_size_set_items_set` FOREIGN KEY (`size_set_id`) REFERENCES `size_sets` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE `categories` ADD COLUMN `default_size_set_id` BIGINT UNSIGNED DEFAULT NULL;
ALTER TABLE `subcategories` ADD COLUMN `default_size_set_id` BIGINT UNSIGNED DEFAULT NULL;
ALTER TABLE `products`
  ADD COLUMN `size_set_id` BIGINT UNSIGNED DEFAULT NULL,
  ADD COLUMN `size_chart_json` TEXT DEFAULT NULL;
ALTER TABLE `product_variants` ADD COLUMN `supplier_sku` VARCHAR(80) NOT NULL DEFAULT '';

INSERT INTO `size_sets` (`name_bn`, `name_en`, `sort_order`)
SELECT * FROM (
  SELECT 'বাচ্চাদের (১-২ বছর থেকে ৯-১০ বছর)' AS `name_bn`, 'Kids (1-2Y to 9-10Y)' AS `name_en`, 1 AS `sort_order`
  UNION ALL SELECT 'বড়দের (M, L, XL)', 'Adults (M, L, XL)', 2
  UNION ALL SELECT 'পাঞ্জাবি (৪০, ৪২, ৪৪)', 'Panjabi (40, 42, 44)', 3
  UNION ALL SELECT 'প্যান্ট (৩০-৩৬)', 'Pants (30-36)', 4
  UNION ALL SELECT 'ওজন / প্যাক', 'Weight / pack', 5
  UNION ALL SELECT 'সাইজ নেই', 'No size', 6
) AS seed
WHERE NOT EXISTS (SELECT 1 FROM `size_sets` s WHERE s.`name_en` = seed.`name_en`);

INSERT INTO `size_set_items` (`size_set_id`, `label`, `sort_order`)
SELECT s.id, v.label, v.sort_order FROM `size_sets` s JOIN (
  SELECT 'Kids (1-2Y to 9-10Y)' AS set_en, '1-2Y' AS label, 1 AS sort_order
  UNION ALL SELECT 'Kids (1-2Y to 9-10Y)', '3-4Y', 2 UNION ALL SELECT 'Kids (1-2Y to 9-10Y)', '5-6Y', 3
  UNION ALL SELECT 'Kids (1-2Y to 9-10Y)', '7-8Y', 4 UNION ALL SELECT 'Kids (1-2Y to 9-10Y)', '9-10Y', 5
  UNION ALL SELECT 'Adults (M, L, XL)', 'M', 1 UNION ALL SELECT 'Adults (M, L, XL)', 'L', 2 UNION ALL SELECT 'Adults (M, L, XL)', 'XL', 3
  UNION ALL SELECT 'Panjabi (40, 42, 44)', '40', 1 UNION ALL SELECT 'Panjabi (40, 42, 44)', '42', 2 UNION ALL SELECT 'Panjabi (40, 42, 44)', '44', 3
  UNION ALL SELECT 'Pants (30-36)', '30', 1 UNION ALL SELECT 'Pants (30-36)', '32', 2 UNION ALL SELECT 'Pants (30-36)', '34', 3 UNION ALL SELECT 'Pants (30-36)', '36', 4
  UNION ALL SELECT 'Weight / pack', '500 g', 1 UNION ALL SELECT 'Weight / pack', '1 kg', 2 UNION ALL SELECT 'Weight / pack', '2 kg', 3 UNION ALL SELECT 'Weight / pack', '5 kg', 4
) v ON v.set_en = s.name_en
WHERE NOT EXISTS (SELECT 1 FROM `size_set_items` i WHERE i.size_set_id = s.id);
