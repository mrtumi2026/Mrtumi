'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const multer = require('multer');
const { env } = require('../config/env');
const { ValidationError } = require('../utils/errors');
const imageUploads = require('./upload');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mov']);
const VIDEO_MIME_EXT = new Map([['video/mp4', '.mp4'], ['video/webm', '.webm'], ['video/quicktime', '.mov']]);
const MAX_PHOTOS = 3;
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const MAX_VIDEO_BYTES = 10 * 1024 * 1024;
const MIME_EXT = new Map([
  ['image/jpeg', '.jpg'], ['image/jpg', '.jpg'], ['image/pjpeg', '.jpg'],
  ['image/png', '.png'], ['image/webp', '.webp'], ['image/gif', '.gif'],
]);

function isWithin(parent, target) {
  const relative = path.relative(parent, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}
function resolveEvidenceDir() {
  const configured = String(process.env.CUSTOMER_RETURN_EVIDENCE_DIR || '').trim();
  let dir;
  if (configured && env.isProduction && !path.isAbsolute(configured)) throw new Error('CUSTOMER_RETURN_EVIDENCE_DIR must be an absolute path in production.');
  if (configured) dir = path.resolve(configured);
  else if (!isWithin(PUBLIC_DIR, path.resolve(env.uploadDir))) dir = path.join(env.uploadDir, 'private', 'customer_return_evidence');
  else dir = path.join(ROOT_DIR, 'storage', 'customer_return_evidence');
  if (isWithin(PUBLIC_DIR, dir)) throw new Error('Customer return evidence storage must be outside the public directory.');
  if (env.isProduction && isWithin(ROOT_DIR, dir)) throw new Error('Customer return evidence storage must be outside the application release directory in production.');
  return dir;
}
function ensureEvidenceDir() {
  const dir = resolveEvidenceDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const realDir = fs.realpathSync(dir);
  const realPublicDir = fs.realpathSync(PUBLIC_DIR);
  if (isWithin(realPublicDir, realDir)) throw new Error('Customer return evidence storage must resolve outside the public directory.');
  fs.chmodSync(realDir, 0o700);
  return realDir;
}
function evidenceKey(file) {
  if (!file) return '';
  const dir = ensureEvidenceDir();
  const resolvedFile = path.resolve(String(file.path || ''));
  if (!isWithin(dir, resolvedFile) || !fs.existsSync(resolvedFile)) throw new ValidationError('Uploaded evidence is unavailable.');
  imageUploads.validateUploadedImageFile(file);
  fs.chmodSync(resolvedFile, 0o600);
  return `return-evidence/${path.basename(resolvedFile)}`;
}
function removeUploadedEvidence(file) {
  if (!file || !file.path) return false;
  const base = path.resolve(resolveEvidenceDir());
  const resolved = path.resolve(String(file.path));
  if (!isWithin(base, resolved)) return false;
  try {
    fs.unlinkSync(resolved);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    return false;
  }
}

function resolveEvidencePath(key) {
  const raw = String(key || '');
  const match = /^return-evidence\/([A-Za-z0-9-]+\.(?:jpg|jpeg|png|webp|gif|mp4|webm|mov))$/i.exec(raw);
  if (!match) throw new ValidationError('Return evidence is unavailable.');
  const base = ensureEvidenceDir();
  const resolved = path.resolve(base, match[1]);
  if (!isWithin(base, resolved)) throw new ValidationError('Return evidence is unavailable.');
  return resolved;
}

const storage = multer.diskStorage({
  destination: (_req, _file, callback) => {
    try { callback(null, ensureEvidenceDir()); } catch (error) { callback(error); }
  },
  filename: (_req, file, callback) => {
    const mime = String(file.mimetype || '').split(';', 1)[0].trim().toLowerCase();
    const originalExt = path.extname(String(file.originalname || '')).toLowerCase();
    const isVideo = file.fieldname === 'evidence_video';
    const ext = isVideo
      ? (VIDEO_EXTENSIONS.has(originalExt) ? originalExt : (VIDEO_MIME_EXT.get(mime) || '.mp4'))
      : (EXTENSIONS.has(originalExt) ? originalExt : (MIME_EXT.get(mime) || '.jpg'));
    callback(null, `${Date.now()}-${crypto.randomBytes(12).toString('hex')}${ext}`);
  },
});
const single = multer({
  storage,
  fileFilter: (_req, file, callback) => {
    const mime = String(file.mimetype || '').split(';', 1)[0].trim().toLowerCase();
    const ext = path.extname(String(file.originalname || '')).toLowerCase();
    if (!EXTENSIONS.has(ext) || !MIME_EXT.has(mime)) return callback(new ValidationError('Evidence must be a JPEG, PNG, WebP, or GIF raster image.'));
    return callback(null, true);
  },
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
}).single('evidence');

// A video is accepted by its file signature, not by its name: MP4/MOV carry "ftyp" at byte 4, WebM starts with the EBML header.
function looksLikeVideo(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(12);
    fs.readSync(fd, head, 0, 12, 0);
    return head.subarray(4, 8).toString('latin1') === 'ftyp' || (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3);
  } catch (_error) { return false; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (_e) { /* ignore */ } }
}

const multi = multer({
  storage,
  fileFilter: (_req, file, callback) => {
    const mime = String(file.mimetype || '').split(';', 1)[0].trim().toLowerCase();
    const ext = path.extname(String(file.originalname || '')).toLowerCase();
    if (file.fieldname === 'evidence_video') {
      if (!VIDEO_EXTENSIONS.has(ext) || !VIDEO_MIME_EXT.has(mime)) return callback(new ValidationError('The video must be an MP4, WebM or MOV file.'));
      return callback(null, true);
    }
    if (file.fieldname !== 'evidence') return callback(new ValidationError('Unexpected upload field.'));
    if (!EXTENSIONS.has(ext) || !MIME_EXT.has(mime)) return callback(new ValidationError('Photos must be JPEG, PNG, WebP, or GIF images.'));
    return callback(null, true);
  },
  limits: { fileSize: MAX_VIDEO_BYTES, files: MAX_PHOTOS + 1 },
}).fields([{ name: 'evidence', maxCount: MAX_PHOTOS }, { name: 'evidence_video', maxCount: 1 }]);

function uploadedFiles(req) {
  const found = req && req.files && !Array.isArray(req.files) ? req.files : {};
  const list = [...(found.evidence || []), ...(found.evidence_video || [])];
  if (req && req.file) list.push(req.file);
  return list;
}
function removeAllUploaded(req) {
  for (const file of uploadedFiles(req)) removeUploadedEvidence(file);
}
// Up to 3 photos (5 MB each) and 1 video (10 MB); the keys are kept together, separated by commas.
function evidenceKeys(req) {
  const keys = [];
  for (const file of uploadedFiles(req)) {
    if (file.fieldname === 'evidence_video') {
      const dir = ensureEvidenceDir();
      const resolvedFile = path.resolve(String(file.path || ''));
      if (!isWithin(dir, resolvedFile) || !fs.existsSync(resolvedFile)) throw new ValidationError('Uploaded evidence is unavailable.');
      if (fs.statSync(resolvedFile).size > MAX_VIDEO_BYTES) throw new ValidationError('The video must be 10 MB or smaller.');
      if (!looksLikeVideo(resolvedFile)) throw new ValidationError('The video must be an MP4, WebM or MOV file.');
      fs.chmodSync(resolvedFile, 0o600);
      keys.push(`return-evidence/${path.basename(resolvedFile)}`);
    } else {
      if (fs.existsSync(String(file.path || '')) && fs.statSync(file.path).size > MAX_PHOTO_BYTES) throw new ValidationError('Each photo must be 5 MB or smaller.');
      keys.push(evidenceKey(file));
    }
  }
  return keys.join(',');
}
function splitKeys(value) {
  return String(value || '').split(',').map((key) => key.trim()).filter(Boolean);
}
function isVideoKey(key) { return /\.(?:mp4|webm|mov)$/i.test(String(key || '')); }

module.exports = { single, multi, evidenceKey, evidenceKeys, uploadedFiles, removeAllUploaded, splitKeys, isVideoKey, resolveEvidenceDir, resolveEvidencePath, removeUploadedEvidence, MAX_PHOTOS, MAX_PHOTO_BYTES, MAX_VIDEO_BYTES };
