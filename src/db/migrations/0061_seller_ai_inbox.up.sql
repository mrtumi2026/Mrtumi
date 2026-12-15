-- MR.TUMI AI Manager, part 2: inbox chat, price bargaining and the checkout link.
-- The bot never creates an order: it sends the customer a one-time link that opens MR.TUMI checkout
-- with the product, size and details already filled in. The customer chooses how to pay and confirms.
ALTER TABLE `seller_ai_employees`
  ADD COLUMN `inbox_enabled` TINYINT(1) NOT NULL DEFAULT 1 COMMENT 'Answer Messenger inbox messages',
  ADD COLUMN `bargain_enabled` TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'Bargain down to the hidden lowest price set per product',
  ADD COLUMN `inbox_since` DATETIME NULL DEFAULT NULL COMMENT 'Inbox messages newer than this are answered',
  ADD COLUMN `inbox_problem` VARCHAR(120) NOT NULL DEFAULT '' COMMENT 'Last reason Facebook refused to show the inbox';

-- A bargained price is given as a coupon for one use, one product, 24 hours. The seller pays the discount from the seller share.
ALTER TABLE `coupons`
  ADD COLUMN `funded_by_vendor_id` BIGINT UNSIGNED NULL DEFAULT NULL COMMENT 'The discount comes out of this seller share',
  ADD COLUMN `only_product_id` BIGINT UNSIGNED NULL DEFAULT NULL COMMENT 'Valid only when this product is in the order';

-- The lowest price the seller accepts. Customers never see it.
CREATE TABLE IF NOT EXISTS `seller_ai_min_prices` (
  `vendor_id` BIGINT UNSIGNED NOT NULL,
  `product_id` BIGINT UNSIGNED NOT NULL,
  `min_price_paisa` BIGINT UNSIGNED NOT NULL,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`vendor_id`, `product_id`),
  CONSTRAINT `fk_seller_ai_min_vendor` FOREIGN KEY (`vendor_id`) REFERENCES `vendors` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_seller_ai_min_product` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Where one inbox conversation stands (which product, offered price, order details asked so far).
-- Stored encrypted and removed 24 hours after the customer's last message.
CREATE TABLE IF NOT EXISTS `seller_ai_chats` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `vendor_id` BIGINT UNSIGNED NOT NULL,
  `customer_ref` VARCHAR(64) NOT NULL COMMENT 'Page-scoped Messenger id of the customer',
  `state_enc` TEXT NOT NULL COMMENT 'enc:v1 encrypted JSON',
  `expires_at` DATETIME NOT NULL,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_seller_ai_chat` (`vendor_id`, `customer_ref`),
  KEY `idx_seller_ai_chat_expiry` (`expires_at`),
  CONSTRAINT `fk_seller_ai_chat_vendor` FOREIGN KEY (`vendor_id`) REFERENCES `vendors` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- One-time checkout links sent by the bot. Only a hash of the token is kept; name, phone and address are encrypted.
CREATE TABLE IF NOT EXISTS `seller_ai_checkout_links` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `token_hash` CHAR(64) NOT NULL,
  `vendor_id` BIGINT UNSIGNED NOT NULL,
  `product_id` BIGINT UNSIGNED NOT NULL,
  `variant_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `qty` INT UNSIGNED NOT NULL DEFAULT 1,
  `coupon_code` VARCHAR(64) NOT NULL DEFAULT '',
  `prefill_enc` TEXT NULL,
  `expires_at` DATETIME NOT NULL,
  `opened_at` DATETIME NULL DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_seller_ai_checkout_token` (`token_hash`),
  KEY `idx_seller_ai_checkout_vendor` (`vendor_id`, `created_at`),
  CONSTRAINT `fk_seller_ai_checkout_vendor` FOREIGN KEY (`vendor_id`) REFERENCES `vendors` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_seller_ai_checkout_product` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
