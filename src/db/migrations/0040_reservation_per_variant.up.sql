-- ============================================================================
-- Migration 0040 (UP): one stock reservation per order, product AND size
-- Target Engine: MariaDB 10.3+ / MySQL 8.0+
-- Lets one order hold several sizes of the same product. No rows are changed.
-- ============================================================================

ALTER TABLE `stock_reservations`
  ADD COLUMN `variant_key` BIGINT UNSIGNED GENERATED ALWAYS AS (IFNULL(`variant_id`, 0)) STORED;

ALTER TABLE `stock_reservations`
  ADD UNIQUE KEY `uq_stock_reservations_key_prod_var` (`reservation_key`, `product_id`, `variant_key`),
  DROP INDEX `uq_stock_reservations_key_prod`;
