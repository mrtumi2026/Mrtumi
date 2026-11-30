-- A photo of its own for a product option, so a buyer sees the colour they pick.
-- Empty means the product's main photo is shown.
ALTER TABLE `product_variants`
  ADD COLUMN `image_url` VARCHAR(500) NOT NULL DEFAULT '';
