-- Bangla QR as a manual payment method: the customer scans the shop's QR, then enters the TrxID and the sender's number.
-- The row is created switched off. The admin uploads the QR picture and turns it on in the payment settings.
ALTER TABLE `payment_gateways`
  ADD COLUMN `qr_image_url` VARCHAR(500) DEFAULT NULL
    COMMENT 'Picture of the shop Bangla QR, shown to customers at checkout';

INSERT INTO `payment_gateways`
  (`name`, `code`, `mode`, `gateway_type`, `account_number`, `instructions`, `instructions_bn`, `is_active`, `status`, `sandbox`, `gateway_fee_bps`, `min_order_paisa`)
VALUES
  ('Bangla QR', 'bangla_qr_manual', 'manual', 'manual', '',
   'Scan the QR with any payment app, send the exact amount, then enter your TrxID and the number you paid from.',
   'যেকোনো পেমেন্ট অ্যাপ দিয়ে QR স্ক্যান করে ঠিক অ্যামাউন্ট পাঠান, তারপর TrxID ও যে নম্বর থেকে পাঠিয়েছেন সেই নম্বর লিখুন।',
   0, 0, 0, 0, 0);
