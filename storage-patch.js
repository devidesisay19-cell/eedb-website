/* Lets demo photos stored as data: URLs work through storage.getPublicUrl(). Real paths are untouched. */
(function () {
  // Listing photos (property, marketplace, car) are shrunk to about 130 KB or less before upload.
  // Steps: 1024 px at quality 0.75 -> 0.6 -> 0.5 -> 0.4, then 800 px and 640 px at 0.5.
  // Each step is kept only if it is smaller than the previous one; the original file is used if nothing is smaller.
  var TARGET = 130 * 1024;
  var STEPS = [[1024, 0.75], [1024, 0.6], [1024, 0.5], [1024, 0.4], [800, 0.5], [640, 0.5]];
  function compressImage(file) {
    return new Promise(function (resolve) {
      try {
        if (!file || !file.type || file.type.indexOf('image/') !== 0 || file.type === 'image/gif' || file.type === 'image/svg+xml' || file.size <= TARGET) return resolve(file);
        var url = URL.createObjectURL(file), img = new Image();
        img.onload = function () {
          try {
            var w = img.naturalWidth, h = img.naturalHeight;
            var best = null, i = 0;
            function encodeStep() {
              if (i >= STEPS.length) {
                URL.revokeObjectURL(url);
                return resolve(best && best.size < file.size ? best : file);
              }
              var maxSide = STEPS[i][0], q = STEPS[i][1]; i++;
              var sc = Math.min(1, maxSide / Math.max(w, h));
              var c = document.createElement('canvas');
              c.width = Math.max(1, Math.round(w * sc)); c.height = Math.max(1, Math.round(h * sc));
              var ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
              ctx.drawImage(img, 0, 0, c.width, c.height);
              c.toBlob(function (b) {
                if (b && (!best || b.size < best.size)) best = b;
                if (best && best.size <= TARGET) { URL.revokeObjectURL(url); return resolve(best.size < file.size ? best : file); }
                encodeStep();
              }, 'image/jpeg', q);
            }
            encodeStep();
          } catch (e) { URL.revokeObjectURL(url); resolve(file); }
        };
        img.onerror = function () { URL.revokeObjectURL(url); resolve(file); };
        img.src = url;
      } catch (e) { resolve(file); }
    });
  }
  if (!window.supabase || !window.supabase.createClient || window.supabase.__eedbPatched) return;
  const orig = window.supabase.createClient;
  window.supabase.createClient = function () {
    const c = orig.apply(this, arguments);
    try {
      const from = c.storage.from.bind(c.storage);
      c.storage.from = function (bucket) {
        const b = from(bucket), get = b.getPublicUrl.bind(b), up = b.upload.bind(b);
        b.upload = function (path, file, opts) {
          return compressImage(file).then(function (f) {
            var o = Object.assign({}, opts || {});
            if (!o.cacheControl) o.cacheControl = '604800';
            if (f !== file) o.contentType = 'image/jpeg';
            return up(path, f, o);
          });
        };
        b.getPublicUrl = function (p, o) {
          return (typeof p === 'string' && p.indexOf('data:') === 0) ? { data: { publicUrl: p } } : get(p, o);
        };
        return b;
      };
    } catch (e) { /* ignore */ }
    return c;
  };
  window.supabase.__eedbPatched = true;
})();
