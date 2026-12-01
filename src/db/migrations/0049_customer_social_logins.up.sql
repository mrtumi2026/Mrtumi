-- Google or Facebook sign-ins a customer has joined to their account.
-- Only the provider's own id for that person is kept: no access token, photo or profile data.
-- The id is compared byte for byte, because providers' ids can be case-sensitive.
CREATE TABLE IF NOT EXISTS `customer_social_logins` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `customer_id` BIGINT UNSIGNED NOT NULL,
  `provider` VARCHAR(16) NOT NULL,
  `provider_user_id` VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_social_login_identity` (`provider`,`provider_user_id`),
  UNIQUE KEY `uq_social_login_customer` (`customer_id`,`provider`),
  CONSTRAINT `fk_social_login_customer` FOREIGN KEY (`customer_id`) REFERENCES `customers` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
