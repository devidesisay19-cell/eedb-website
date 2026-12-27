/* Speed helpers loaded on every page.
   1) Images load lazily and decode off the main thread (long lists no longer download every photo at once).
   2) EEDBCache: last-known data is shown instantly on the next app start and refreshed in the background. */
(function () {
  function tune(img) {
    if (!img || img.tagName !== 'IMG') return;
    if (!img.hasAttribute('loading')) img.setAttribute('loading', 'lazy');
    img.setAttribute('decoding', 'async');
    prioritize(img);
  }
  // The first photo of every list is the one people see immediately: load it right away with high priority.
  // Everything after it stays lazy. (A list is any element whose id ends in "Area", e.g. propertyArea, homeCarsArea.)
  function prioritize(img) {
    try {
      if (img.hasAttribute('fetchpriority') || !img.closest) return;
      var box = img.closest('[id$="Area"]');
      if (!box) return;
      if (box.__eedbFirst && box.__eedbFirst.isConnected) return;
      box.__eedbFirst = img;
      img.setAttribute('fetchpriority', 'high');
      img.setAttribute('loading', 'eager');
    } catch (e) {}
  }
  try {
    new MutationObserver(function (list) {
      list.forEach(function (m) {
        Array.prototype.forEach.call(m.addedNodes, function (n) {
          if (n.nodeType !== 1) return;
          if (n.tagName === 'IMG') tune(n);
          else if (n.querySelectorAll) Array.prototype.forEach.call(n.querySelectorAll('img'), tune);
        });
      });
    }).observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) {}

  var NS = '';
  function ns() {
    if (NS) return NS;
    try { NS = String(SUPABASE_URL).replace(/^https?:\/\//, '').split('.')[0]; } catch (e) {}
    return NS || 'x';
  }
  var MAX_AGE = 7 * 24 * 3600 * 1000;
  window.EEDBCache = {
    get: function (k) {
      try {
        var o = JSON.parse(localStorage.getItem('eedb_c_' + ns() + '_' + k) || 'null');
        return (o && o.d && Date.now() - o.t < MAX_AGE) ? o.d : null;
      } catch (e) { return null; }
    },
    // like get(), but returns {d, t} even when the entry is older than MAX_AGE (old data is shown first, then refreshed)
    getAny: function (k) {
      try {
        var o = JSON.parse(localStorage.getItem('eedb_c_' + ns() + '_' + k) || 'null');
        return (o && o.d) ? { d: o.d, t: o.t || 0 } : null;
      } catch (e) { return null; }
    },
    set: function (k, d) {
      var key = 'eedb_c_' + ns() + '_' + k, val;
      try { val = JSON.stringify({ t: Date.now(), d: d }); } catch (e) { return; }
      try { localStorage.setItem(key, val); }
      catch (e) {
        try {
          var entries = [];
          for (var i = 0; i < localStorage.length; i++) {
            var k = localStorage.key(i);
            if (!k || k.indexOf('eedb_c_') !== 0 || k === key) continue;
            try {
              var old = JSON.parse(localStorage.getItem(k) || 'null');
              entries.push({ key: k, time: old && old.t ? old.t : 0 });
            } catch (ignore) {
              entries.push({ key: k, time: 0 });
            }
          }
          entries.sort(function (a, b) { return a.time - b.time; });
          for (var j = 0; j < entries.length; j++) {
            localStorage.removeItem(entries[j].key);
            try {
              localStorage.setItem(key, val);
              break;
            } catch (retryError) {}
          }
        } catch (e2) {}
      }
    }
  };

  // ---- loading helpers (no more endless "Loading...") ----
  window.eedbWithTimeout = function (p, ms) {
    return new Promise(function (resolve, reject) {
      var t = setTimeout(function () { reject(new Error('Timed out. Please check your internet connection and try again.')); }, ms || 15000);
      Promise.resolve(p).then(function (v) { clearTimeout(t); resolve(v); }, function (e) { clearTimeout(t); reject(e); });
    });
  };
  // current user from the locally stored session (no network round trip, unlike auth.getUser())
  window.eedbUser = function (client) {
    return client.auth.getSession().then(function (r) { return (r && r.data && r.data.session && r.data.session.user) || null; });
  };
  // if the element still shows "Loading" after `ms`, replace it with a message and a Retry link
  window.eedbWatchdog = function (id, ms) {
    setTimeout(function () {
      var el = document.getElementById(id);
      if (el && /^\s*Loading/i.test(el.textContent || '')) {
        el.innerHTML = '<div style="text-align:center;padding:40px 16px;color:#667085;font-family:Arial,sans-serif">Loading is taking too long.<br><br><a href="#" onclick="location.reload();return false" style="display:inline-block;background:#0d47a1;color:#fff;padding:12px 20px;border-radius:12px;text-decoration:none;font-weight:700">Retry</a></div>';
      }
    }, ms || 20000);
  };

  // ---- Cloudflare CDN for public listing photos (see cdn-config.js). Empty config = original Supabase URLs. ----
  var PUB = /^(https:\/\/[a-z0-9-]+\.supabase\.co)\/storage\/v1\/object\/public\/(property-images|marketplace-images|car-images)\/(.+)$/i;
  function mediaBase() { var c = window.EEDB_CDN || {}; return c.media ? String(c.media).replace(/\/+$/, '') : ''; }
  window.eedbMedia = function (u) {                       // Supabase public photo URL -> CDN URL (anything else is returned unchanged)
    var b = mediaBase(); if (!b || typeof u !== 'string') return u;
    var m = u.match(PUB);
    return m ? b + '/' + m[2] + '/' + m[3] : u;
  };
  function unmedia(u) {                                    // CDN URL -> original Supabase URL (used when the CDN is unreachable)
    var b = mediaBase(); if (!b || typeof u !== 'string' || u.indexOf(b + '/') !== 0) return '';
    var rest = u.slice(b.length + 1), base = '';
    try { base = String(SUPABASE_URL).replace(/\/+$/, ''); } catch (e) {}
    return base ? base + '/storage/v1/object/public/' + rest : '';
  }
  // "<name>.jpg" -> "<name>.thumb.jpg" (50 KB thumbnail created at upload time since 7.4.7)
  window.eedbThumb = function (u) {
    return (typeof u === 'string' && PUB.test(u) && !/\.thumb\.jpg(\?|$)/.test(u)) ? u.replace(/\.[^.\/?]+(\?.*)?$/, '.thumb.jpg') : u;
  };
  function attr(v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  // attributes for a list-card photo: thumbnail first, then the full photo, then the original Supabase address, then hide
  window.eedbImgAttrs = function (full) {
    return ' src="' + attr(window.eedbMedia(window.eedbThumb(full))) + '" data-full="' + attr(full) + '" onerror="eedbImgErr(this)"';
  };
  window.eedbImgErr = function (img) {
    var full = img.getAttribute('data-full'), stage = Number(img.getAttribute('data-stage') || 0);
    if (full && stage < 1) { img.setAttribute('data-stage', '1'); var viaCdn = window.eedbMedia(full); if (viaCdn !== img.getAttribute('src')) { img.src = viaCdn; return; } }
    if (full && stage < 2) { img.setAttribute('data-stage', '2'); if (full !== img.getAttribute('src')) { img.src = full; return; } }
    img.style.display = 'none';
  };
  // any other <img> that was pointed at the CDN: if it fails once, retry the original Supabase address
  document.addEventListener('error', function (e) {
    var img = e.target;
    if (!img || img.tagName !== 'IMG' || img.hasAttribute('data-full') || img.getAttribute('data-cdn-retry')) return;
    var orig = unmedia(img.getAttribute('src'));
    if (orig) { img.setAttribute('data-cdn-retry', '1'); img.src = orig; }
  }, true);
})();
