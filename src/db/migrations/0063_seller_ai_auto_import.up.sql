-- MR.TUMI AI Manager: the seller's new Facebook posts become draft products by themselves.
-- Only posts made after auto_import_since are read this way, so turning it on never pulls in a Page's whole history
-- (the "read my newest posts" button still reads older ones). Drafts still wait for the seller's category and stock,
-- and the product still waits for MR.TUMI admin approval. The seller can switch it off.
ALTER TABLE `seller_ai_employees`
  ADD COLUMN `auto_import` TINYINT(1) NOT NULL DEFAULT 1 COMMENT 'New Page posts become drafts by themselves',
  ADD COLUMN `auto_import_since` DATETIME NULL DEFAULT NULL COMMENT 'Only posts made after this are read by themselves';

UPDATE `seller_ai_employees` SET `auto_import_since` = NOW() WHERE `auto_import_since` IS NULL;
