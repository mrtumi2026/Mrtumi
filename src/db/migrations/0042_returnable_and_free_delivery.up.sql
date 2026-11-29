-- Migration 0042 (UP). Each product says whether it can be returned.
ALTER TABLE `products` ADD COLUMN `is_returnable` TINYINT(1) NOT NULL DEFAULT 0;

-- What the customer was told when buying; NULL for orders placed before this change.
ALTER TABLE `order_items` ADD COLUMN `is_returnable` TINYINT(1) DEFAULT NULL;

-- Categories already marked returnable keep working the same way.
UPDATE `products` p JOIN `return_category_policies` r ON r.`category_id` = p.`category_id`
SET p.`is_returnable` = 1
WHERE r.`eligible` = 1;

-- The admin can give free delivery on one campaign page.
ALTER TABLE `campaigns` ADD COLUMN `free_delivery` TINYINT(1) NOT NULL DEFAULT 0;
