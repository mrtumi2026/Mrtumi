-- Removes what the up migration added, so the up migration can run again after a rollback.
-- Payments already made keep their gateway_code text; no table references this row by id.
DELETE FROM `payment_gateways` WHERE `code` = 'bangla_qr_manual';
ALTER TABLE `payment_gateways` DROP COLUMN `qr_image_url`;
