DROP TABLE IF EXISTS `seller_ai_imports`;
ALTER TABLE `seller_ai_employees` DROP COLUMN `import_result_json`, DROP COLUMN `import_started_at`, DROP COLUMN `import_status`;
