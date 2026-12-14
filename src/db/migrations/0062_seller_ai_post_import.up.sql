-- MR.TUMI AI Manager, part 3: products read from the seller's own Facebook Page posts.
-- The seller presses a button; nothing is imported by itself. Each post becomes a draft that only the seller sees.
-- The seller adds category and stock and submits it; the product then waits for MR.TUMI admin approval like any new product.
ALTER TABLE `seller_ai_employees`
  ADD COLUMN `import_status` VARCHAR(10) NOT NULL DEFAULT 'idle' COMMENT 'idle, running, done, failed',
  ADD COLUMN `import_started_at` DATETIME NULL DEFAULT NULL,
  ADD COLUMN `import_result_json` JSON NULL COMMENT 'Counts from the last import: made, skipped and why';

-- One row per Facebook post read. A post is never imported twice, even after the seller dismissed it.
CREATE TABLE IF NOT EXISTS `seller_ai_imports` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `vendor_id` BIGINT UNSIGNED NOT NULL,
  `fb_post_id` VARCHAR(120) NOT NULL,
  `status` VARCHAR(10) NOT NULL DEFAULT 'draft' COMMENT 'draft, submitting, submitted, dismissed',
  `post_text` TEXT NOT NULL COMMENT 'Phone numbers and emails removed',
  `post_url` VARCHAR(300) NOT NULL DEFAULT '',
  `posted_at` DATETIME NULL DEFAULT NULL,
  `draft_json` JSON NULL COMMENT 'name, price, old price, sizes, colours, description read from the post',
  `photos_json` JSON NULL COMMENT 'Photos saved on MR.TUMI, /uploads/custom/...',
  `read_by` VARCHAR(8) NOT NULL DEFAULT 'rules' COMMENT 'ai or rules',
  `product_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_seller_ai_import_post` (`vendor_id`, `fb_post_id`),
  KEY `idx_seller_ai_import_status` (`vendor_id`, `status`),
  CONSTRAINT `fk_seller_ai_import_vendor` FOREIGN KEY (`vendor_id`) REFERENCES `vendors` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_seller_ai_import_product` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
