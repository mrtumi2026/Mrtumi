-- A seller's own Meta (Facebook) Pixel ID, shown only on that seller's shop and product pages.
-- Digits only; no customer data is stored here.
ALTER TABLE `vendors` ADD COLUMN `fb_pixel_id` VARCHAR(24) NULL DEFAULT NULL;
