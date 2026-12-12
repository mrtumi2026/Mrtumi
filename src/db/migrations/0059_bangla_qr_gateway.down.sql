UPDATE `payment_gateways` SET `status` = 0, `is_active` = 0 WHERE `code` = 'bangla_qr_manual';
ALTER TABLE `payment_gateways` DROP COLUMN `qr_image_url`;
