-- Migration 0044 (UP). Vendors may write blog posts; the admin can review them.
ALTER TABLE `blogs` ADD COLUMN `vendor_id` BIGINT UNSIGNED DEFAULT NULL;

ALTER TABLE `blogs` ADD COLUMN `product_id` BIGINT UNSIGNED DEFAULT NULL;

ALTER TABLE `blogs` ADD COLUMN `review_status` VARCHAR(16) NOT NULL DEFAULT 'approved';

ALTER TABLE `blogs` ADD COLUMN `review_note` VARCHAR(500) NOT NULL DEFAULT '';

ALTER TABLE `blogs` ADD COLUMN `updated_at` DATETIME DEFAULT NULL;

ALTER TABLE `blogs` ADD KEY `idx_blogs_vendor` (`vendor_id`);

ALTER TABLE `blogs` ADD KEY `idx_blogs_review` (`review_status`);

-- Posts that were switched off before this change stay off.
UPDATE `blogs` SET `review_status` = 'hidden' WHERE `status` = 0;
