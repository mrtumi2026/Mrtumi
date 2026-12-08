-- Which reseller invited this reseller. Set when someone registers through a reseller's referral link;
-- such sign-ups pay no registration fee.
ALTER TABLE `resellers` ADD COLUMN `referred_by_reseller_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  ADD KEY `idx_resellers_referred_by` (`referred_by_reseller_id`);
