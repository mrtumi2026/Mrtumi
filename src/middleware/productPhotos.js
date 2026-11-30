'use strict';

// A product's main photo together with one photo per size / colour row. Every file
// passes the same raster checks as a single upload, and a refused request leaves
// no file behind.
const multer = require('multer');
const { env } = require('../config/env');
const { ValidationError } = require('../utils/errors');
const { MAX_ROWS } = require('../utils/productVariantsInput');
const upload = require('./upload');

const OPTION_FIELD = /^variant_photo_(\d{1,2})$/;

function uploadedFiles(req) {
  return req.files ? Object.values(req.files).flat() : [];
}

function discardUploads(req) {
  for (const file of uploadedFiles(req)) upload.safeUnlink(file.path);
}

/** Sets req.file to the main photo and req.variantPhotos to { rowIndex: url }. */
function productPhotos(mainField) {
  const fields = [{ name: mainField, maxCount: 1 }];
  for (let i = 0; i < MAX_ROWS; i += 1) fields.push({ name: `variant_photo_${i}`, maxCount: 1 });
  const parse = multer({
    storage: upload.storage,
    fileFilter: upload.fileFilter,
    limits: { fileSize: Math.min(5 * 1024 * 1024, Math.max(512 * 1024, Number(env.maxUploadBytes || 5 * 1024 * 1024))), files: MAX_ROWS + 1 },
  }).fields(fields);

  return (req, res, next) => parse(req, res, (error) => {
    if (error) {
      discardUploads(req);
      if (error.name === 'MulterError') {
        return next(new ValidationError(error.code === 'LIMIT_FILE_SIZE' ? 'Each product photo must be no larger than 5 MB.' : 'Upload one main photo and one photo for each option.'));
      }
      return next(error);
    }
    try {
      const photos = {};
      for (const file of uploadedFiles(req)) {
        const url = upload.validateUploadedImageFile(file);
        const option = OPTION_FIELD.exec(file.fieldname);
        if (option) photos[Number(option[1])] = url;
        else req.file = file;
      }
      req.variantPhotos = photos;
      return next();
    } catch (invalid) {
      discardUploads(req);
      return next(invalid);
    }
  });
}

module.exports = { productPhotos, discardUploads };
