DROP TABLE IF EXISTS `seller_red_flags`;
DROP TABLE IF EXISTS `digital_replacements`;
DROP TABLE IF EXISTS `digital_order_deliveries`;
DROP TABLE IF EXISTS `digital_order_messages`;
ALTER TABLE `orders` DROP COLUMN `fulfilment_type`, DROP COLUMN `warranty_days_snapshot`, DROP COLUMN `warranty_note_snapshot`;
ALTER TABLE `products` DROP COLUMN `warranty_note`, DROP COLUMN `warranty_days`;
ALTER TABLE `categories` DROP COLUMN `is_digital`;
