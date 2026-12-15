DROP TABLE IF EXISTS `seller_ai_checkout_links`;
DROP TABLE IF EXISTS `seller_ai_chats`;
DROP TABLE IF EXISTS `seller_ai_min_prices`;
ALTER TABLE `coupons` DROP COLUMN `only_product_id`, DROP COLUMN `funded_by_vendor_id`;
ALTER TABLE `seller_ai_employees` DROP COLUMN `inbox_problem`, DROP COLUMN `inbox_since`, DROP COLUMN `bargain_enabled`, DROP COLUMN `inbox_enabled`;
