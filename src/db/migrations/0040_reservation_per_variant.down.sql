-- Migration 0040 (DOWN). Fails, without losing rows, if an order already holds two sizes of a product.
ALTER TABLE `stock_reservations`
  ADD UNIQUE KEY `uq_stock_reservations_key_prod` (`reservation_key`, `product_id`),
  DROP INDEX `uq_stock_reservations_key_prod_var`;

ALTER TABLE `stock_reservations` DROP COLUMN `variant_key`;
