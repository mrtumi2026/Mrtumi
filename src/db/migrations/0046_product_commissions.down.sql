-- Migration 0046 (DOWN).
ALTER TABLE `resellers` DROP COLUMN `registration_fee_paisa`;

DROP TABLE IF EXISTS `order_item_affiliate_shares`;

ALTER TABLE `products`
  DROP COLUMN `affiliate_rate_bps`,
  DROP COLUMN `reseller_mode`,
  DROP COLUMN `reseller_rate_bps`,
  DROP COLUMN `reseller_price_paisa`;
