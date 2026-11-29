-- Migration 0045 (DOWN). Member posts that are not published stay unpublished (status = 0).
DROP TABLE IF EXISTS `contact_block_log`;

DROP TABLE IF EXISTS `blog_reports`;

DROP TABLE IF EXISTS `blog_reactions`;

DROP TABLE IF EXISTS `blog_comments`;

ALTER TABLE `customers` DROP COLUMN `community_blocked`;

ALTER TABLE `blogs` DROP KEY `idx_blogs_customer`;

ALTER TABLE `blogs` DROP COLUMN `customer_id`;
