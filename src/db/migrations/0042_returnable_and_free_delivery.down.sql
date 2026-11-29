-- Migration 0042 (DOWN).
ALTER TABLE `order_items` DROP COLUMN `is_returnable`;

ALTER TABLE `products` DROP COLUMN `is_returnable`;

ALTER TABLE `campaigns` DROP COLUMN `free_delivery`;
