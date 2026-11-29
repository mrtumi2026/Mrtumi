-- Migration 0044 (DOWN). Vendor posts that are not published stay unpublished (status = 0).
ALTER TABLE `blogs` DROP KEY `idx_blogs_review`;

ALTER TABLE `blogs` DROP KEY `idx_blogs_vendor`;

ALTER TABLE `blogs` DROP COLUMN `updated_at`;

ALTER TABLE `blogs` DROP COLUMN `review_note`;

ALTER TABLE `blogs` DROP COLUMN `review_status`;

ALTER TABLE `blogs` DROP COLUMN `product_id`;

ALTER TABLE `blogs` DROP COLUMN `vendor_id`;
