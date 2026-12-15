ALTER TABLE `order_items` DROP COLUMN `supplier_sku`;
ALTER TABLE `product_variants` DROP COLUMN `supplier_sku`;
ALTER TABLE `products` DROP COLUMN `size_chart_json`, DROP COLUMN `size_set_id`;
ALTER TABLE `subcategories` DROP COLUMN `default_size_set_id`;
ALTER TABLE `categories` DROP COLUMN `default_size_set_id`;
DROP TABLE IF EXISTS `size_set_items`;
DROP TABLE IF EXISTS `size_sets`;
ALTER TABLE `customer_return_requests` DROP COLUMN `refund_percent`;
