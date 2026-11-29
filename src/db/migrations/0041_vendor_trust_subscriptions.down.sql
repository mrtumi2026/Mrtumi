-- Migration 0041 (DOWN). Removes the subscription records; vendor tags given by them are withdrawn.
UPDATE `vendors`
SET `trust_level` = IF(`identity_verified_at` IS NULL, 'new', 'verified'), `trusted_auto_publish` = 0
WHERE `trust_level` = 'trusted';

DROP TABLE IF EXISTS `vendor_trust_subscriptions`;
