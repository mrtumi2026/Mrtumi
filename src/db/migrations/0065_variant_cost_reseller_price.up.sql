-- Migration 0065 (UP): an option (colour x size) may carry its own buying price and reseller price.
-- NULL means "use the product's price", so every existing option behaves exactly as before.
ALTER TABLE `product_variants`
  ADD COLUMN `cost_price_paisa` BIGINT UNSIGNED NULL,
  ADD COLUMN `reseller_price_paisa` BIGINT UNSIGNED NULL;
