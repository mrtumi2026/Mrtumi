/*
 * Makes large product and banner photos smaller in the browser before upload,
 * so pages load quickly on mobile data. Identity documents and payment proof
 * are never touched. If anything goes wrong the original file is uploaded.
 */
(function () {
  'use strict';
  var FIELDS = ['image', 'image_file', 'gallery_images'];
  var MAX_SIDE = 1600;
  var SKIP_BELOW = 400 * 1024;
  var TYPES = ['image/jpeg', 'image/png', 'image/webp'];

  function shrink(file) {
    if (TYPES.indexOf(file.type) === -1 || file.size <= SKIP_BELOW || !window.createImageBitmap) return Promise.resolve(file);
    return window.createImageBitmap(file).then(function (bitmap) {
      var scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
      var canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      bitmap.close();
      // WebP keeps transparency. A browser that cannot write it returns PNG instead.
      return new Promise(function (resolve) { canvas.toBlob(resolve, 'image/webp', 0.84); }).then(function (blob) {
        if (!blob || blob.type !== 'image/webp' || blob.size >= file.size) return file;
        return new File([blob], file.name.replace(/\.[^.]*$/, '') + '.webp', { type: 'image/webp' });
      });
    }).catch(function () { return file; });
  }

  document.addEventListener('change', function (event) {
    var input = event.target;
    if (!input || input.type !== 'file' || FIELDS.indexOf(input.name) === -1 || !input.files.length || !window.DataTransfer) return;
    var originals = Array.prototype.slice.call(input.files);
    var buttons = input.form ? Array.prototype.slice.call(input.form.querySelectorAll('button[type="submit"],button:not([type])')).filter(function (b) { return !b.disabled; }) : [];
    // Hold the submit button for the moment it takes, so the small copy is what gets sent.
    buttons.forEach(function (b) { b.disabled = true; });
    var release = function () { buttons.forEach(function (b) { b.disabled = false; }); };
    Promise.all(originals.map(shrink)).then(function (results) {
      var unchanged = results.every(function (file, i) { return file === originals[i]; });
      var stillSame = input.files.length === originals.length && input.files[0] === originals[0];
      if (!unchanged && stillSame) {
        var transfer = new DataTransfer();
        results.forEach(function (file) { transfer.items.add(file); });
        input.files = transfer.files;
      }
      release();
    }, release);
  }, true);
})();
