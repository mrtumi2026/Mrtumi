-- MR.TUMI AI কর্মচারী: one assistant per seller that works on the seller's own Facebook Page.
-- The seller connects the Page with Facebook Login. Page tokens are stored encrypted (enc:v1).
-- Answers come from live MR.TUMI data, the seller's own taught answers and rules; no customer phone or address is kept.
CREATE TABLE IF NOT EXISTS `seller_ai_employees` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `vendor_id` BIGINT UNSIGNED NOT NULL,
  `page_id` VARCHAR(40) DEFAULT NULL,
  `page_name` VARCHAR(191) NOT NULL DEFAULT '',
  `page_url` VARCHAR(300) NOT NULL DEFAULT '',
  `page_token` TEXT NULL,
  `ig_user_id` VARCHAR(40) DEFAULT NULL,
  `connect_method` VARCHAR(10) NOT NULL DEFAULT 'own_app' COMMENT 'own_app: the seller own Meta app, no Meta review. login: MR.TUMI reviewed app',
  `own_app_id` VARCHAR(40) DEFAULT NULL,
  `own_app_secret` TEXT NULL COMMENT 'enc:v1 encrypted',
  `poll_since` DATETIME NULL DEFAULT NULL COMMENT 'Comments newer than this are checked every few minutes',
  `last_polled_at` DATETIME NULL DEFAULT NULL,
  `connection_status` VARCHAR(16) NOT NULL DEFAULT 'not_connected' COMMENT 'not_connected, connected, broken',
  `study_status` VARCHAR(16) NOT NULL DEFAULT 'waiting' COMMENT 'waiting, studying, done, failed',
  `study_summary_json` JSON NULL,
  `studied_at` DATETIME NULL DEFAULT NULL,
  `bot_mode` VARCHAR(8) NOT NULL DEFAULT 'shadow' COMMENT 'shadow = only shows what it would say; live = replies',
  `shadow_until` DATETIME NULL DEFAULT NULL,
  `bot_enabled` TINYINT(1) NOT NULL DEFAULT 1 COMMENT 'Seller on/off switch',
  `admin_blocked` TINYINT(1) NOT NULL DEFAULT 0 COMMENT 'MR.TUMI admin stopped this employee; the seller cannot turn it back on',
  `admin_note` VARCHAR(200) NOT NULL DEFAULT '',
  `auto_post` TINYINT(1) NOT NULL DEFAULT 1,
  `review_first` TINYINT(1) NOT NULL DEFAULT 0,
  `comment_mode` VARCHAR(8) NOT NULL DEFAULT 'comment' COMMENT 'comment or inbox',
  `salutation` VARCHAR(16) NOT NULL DEFAULT 'bhaiya_apu' COMMENT 'bhaiya_apu or sir_madam',
  `caption_lang` VARCHAR(8) NOT NULL DEFAULT 'bn' COMMENT 'bn, banglish, en',
  `use_emoji` TINYINT(1) NOT NULL DEFAULT 1,
  `use_hashtags` TINYINT(1) NOT NULL DEFAULT 1,
  `brand_voice` VARCHAR(200) NOT NULL DEFAULT '',
  `settings_saved` TINYINT(1) NOT NULL DEFAULT 0,
  `exam_json` JSON NULL COMMENT 'Test-chat exam: questions, answers, seller marks',
  `exam_passed_at` DATETIME NULL DEFAULT NULL COMMENT 'Replies go to customers only after the seller passed the exam',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_seller_ai_vendor` (`vendor_id`),
  UNIQUE KEY `uq_seller_ai_page` (`page_id`),
  CONSTRAINT `fk_seller_ai_vendor` FOREIGN KEY (`vendor_id`) REFERENCES `vendors` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- What the employee knows: answers taught by the seller, learned from the seller's own replies, or read from the Page history.
CREATE TABLE IF NOT EXISTS `seller_ai_knowledge` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `vendor_id` BIGINT UNSIGNED NOT NULL,
  `question` VARCHAR(500) NOT NULL,
  `question_key` VARCHAR(500) NOT NULL COMMENT 'Normalised words used for matching',
  `answer` VARCHAR(1000) NOT NULL,
  `intent` VARCHAR(24) NOT NULL DEFAULT 'other',
  `source` VARCHAR(16) NOT NULL DEFAULT 'taught' COMMENT 'taught, seller_reply, page_history',
  `status` VARCHAR(8) NOT NULL DEFAULT 'active' COMMENT 'active, review, off',
  `times_used` INT UNSIGNED NOT NULL DEFAULT 0,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_seller_ai_knowledge_vendor` (`vendor_id`, `status`),
  CONSTRAINT `fk_seller_ai_knowledge_vendor` FOREIGN KEY (`vendor_id`) REFERENCES `vendors` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Every comment or message the employee saw, what it did, and what it would have said in shadow mode.
CREATE TABLE IF NOT EXISTS `seller_ai_events` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `vendor_id` BIGINT UNSIGNED NOT NULL,
  `channel` VARCHAR(12) NOT NULL DEFAULT 'comment' COMMENT 'comment, message, test',
  `external_id` VARCHAR(120) NOT NULL,
  `post_id` VARCHAR(120) NOT NULL DEFAULT '',
  `product_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `customer_text` VARCHAR(1000) NOT NULL DEFAULT '' COMMENT 'Phone numbers removed before saving',
  `intent` VARCHAR(24) NOT NULL DEFAULT 'other',
  `action` VARCHAR(16) NOT NULL DEFAULT 'none' COMMENT 'replied, liked, draft, unanswered, alert, skipped, failed',
  `reply_text` VARCHAR(1000) NOT NULL DEFAULT '',
  `reply_external_id` VARCHAR(120) NOT NULL DEFAULT '',
  `answer_source` VARCHAR(16) NOT NULL DEFAULT '' COMMENT 'rule, site, memory',
  `needs_seller` TINYINT(1) NOT NULL DEFAULT 0,
  `resolved_at` DATETIME NULL DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_seller_ai_event` (`vendor_id`, `channel`, `external_id`),
  KEY `idx_seller_ai_event_open` (`vendor_id`, `needs_seller`, `resolved_at`),
  KEY `idx_seller_ai_event_reply` (`reply_external_id`),
  CONSTRAINT `fk_seller_ai_event_vendor` FOREIGN KEY (`vendor_id`) REFERENCES `vendors` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Products posted (or waiting as drafts) on the seller's Page, so a comment can be tied to its product.
CREATE TABLE IF NOT EXISTS `seller_ai_posts` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `vendor_id` BIGINT UNSIGNED NOT NULL,
  `product_id` BIGINT UNSIGNED NOT NULL,
  `status` VARCHAR(10) NOT NULL DEFAULT 'draft' COMMENT 'draft, posted, failed, rejected',
  `caption` TEXT NOT NULL,
  `fb_post_id` VARCHAR(120) DEFAULT NULL,
  `problem` VARCHAR(200) NOT NULL DEFAULT '',
  `posted_at` DATETIME NULL DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_seller_ai_post_fb` (`fb_post_id`),
  KEY `idx_seller_ai_post_vendor` (`vendor_id`, `status`),
  KEY `idx_seller_ai_post_product` (`product_id`),
  CONSTRAINT `fk_seller_ai_post_vendor` FOREIGN KEY (`vendor_id`) REFERENCES `vendors` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_seller_ai_post_product` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
