-- Digital goods: one fixed category whose products are sold without delivery.
ALTER TABLE `categories` ADD COLUMN `is_digital` TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE `products`
  ADD COLUMN `warranty_days` SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  ADD COLUMN `warranty_note` VARCHAR(300) NOT NULL DEFAULT '';
ALTER TABLE `orders` ADD COLUMN `fulfilment_type` VARCHAR(16) NOT NULL DEFAULT 'physical';
-- The guarantee promised at the time of sale; a later product edit must not change it.
ALTER TABLE `orders` ADD COLUMN `warranty_days_snapshot` SMALLINT UNSIGNED NULL, ADD COLUMN `warranty_note_snapshot` VARCHAR(300) NULL;

INSERT INTO `categories` (`name_bn`, `name_en`, `slug`, `icon`, `front_view`, `sort_order`, `status`, `is_digital`)
SELECT 'ডিজিটাল গুডস', 'Digital Goods', 'digital-goods', '', 1, 90, 1, 1
WHERE NOT EXISTS (SELECT 1 FROM `categories` WHERE `slug` = 'digital-goods');
UPDATE `categories` SET `is_digital` = 1 WHERE `slug` = 'digital-goods';

-- Chat between the customer and the seller side, opened once the payment is confirmed.
CREATE TABLE IF NOT EXISTS `digital_order_messages` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `order_id` BIGINT UNSIGNED NOT NULL,
  `sender_type` VARCHAR(16) NOT NULL,
  `sender_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `body` TEXT NOT NULL,
  `image_path` VARCHAR(500) NOT NULL DEFAULT '',
  `read_at` DATETIME NULL DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_digital_msg_order` (`order_id`, `id`),
  CONSTRAINT `fk_digital_msg_order` FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- What the customer receives (login, code, instructions). Stored encrypted.
CREATE TABLE IF NOT EXISTS `digital_order_deliveries` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `order_id` BIGINT UNSIGNED NOT NULL,
  `kind` VARCHAR(16) NOT NULL DEFAULT 'delivery',
  `payload_enc` TEXT NOT NULL,
  `delivered_by_type` VARCHAR(16) NOT NULL DEFAULT 'admin',
  `delivered_by_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_digital_delivery_order` (`order_id`, `id`),
  CONSTRAINT `fk_digital_delivery_order` FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- A customer asks for a replacement inside the warranty period.
CREATE TABLE IF NOT EXISTS `digital_replacements` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `order_id` BIGINT UNSIGNED NOT NULL,
  `customer_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `reason` VARCHAR(500) NOT NULL,
  `status` VARCHAR(16) NOT NULL DEFAULT 'requested',
  `due_at` DATETIME NOT NULL,
  `resolved_at` DATETIME NULL DEFAULT NULL,
  `resolved_by_type` VARCHAR(16) NOT NULL DEFAULT '',
  `resolved_by_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_digital_repl_order` (`order_id`, `status`),
  KEY `idx_digital_repl_due` (`status`, `due_at`),
  CONSTRAINT `fk_digital_repl_order` FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Red flag on a seller who did not replace in time. While one is open the seller cannot sell
-- other digital goods and their money for the order stays held.
CREATE TABLE IF NOT EXISTS `seller_red_flags` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `actor_type` VARCHAR(16) NOT NULL,
  `actor_id` BIGINT UNSIGNED NOT NULL,
  `order_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `replacement_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `reason` VARCHAR(300) NOT NULL DEFAULT '',
  `resolved_at` DATETIME NULL DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_red_flag_replacement` (`actor_type`, `actor_id`, `replacement_id`),
  KEY `idx_red_flag_actor` (`actor_type`, `actor_id`, `resolved_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
