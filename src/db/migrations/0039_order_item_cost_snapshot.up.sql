-- ============================================================================
-- Migration 0039 (UP): Cost price of own products at the time of sale
-- Target Engine: MariaDB 10.3+ / MySQL 8.0+
-- NULL means the cost was not recorded (older orders, or the product had no cost).
-- ============================================================================

ALTER TABLE `order_items`
  ADD COLUMN `unit_cost_paisa` BIGINT NULL DEFAULT NULL
    COMMENT 'Own-product cost per unit when sold; NULL when unknown';
