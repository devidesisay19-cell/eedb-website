/* Cloudflare shared cache for PUBLIC listings and PUBLIC listing photos.  Supabase stays the database and the storage.
   Leave both values empty = everything goes straight to Supabase exactly like before (nothing can break).
   After you deploy the Cloudflare function, run:   python3 tools/set_cdn.py https://YOUR-ADDRESS      (it fills these two lines
   and allows the address in every page's Content-Security-Policy).
     api   : base address for the public Cloudflare API gateway (/rest/v1 feeds, /detail/rest/v1 public details)
     media : base address that answers /<bucket>/<photo path>    (usually api + "/media"; later a separate media.yourdomain.com/media) */
window.EEDB_CDN = {
  api: "https://easternethiopiandigitalbroker.com/_cdn",
  media: "https://easternethiopiandigitalbroker.com/_cdn/media"
};

/* Optional: after a listing is created / changed ask the cache to refresh sooner (needs the EEDB_KV binding, otherwise harmless).
   Without it new listings simply appear when the cache TTL ends (default 2 minutes). Never throws, never blocks. */
window.eedbCdnPurge = function (client, table) {
  try {
    var cfg = window.EEDB_CDN || {};
    if (!cfg.api || !client || !client.auth) return;
    client.auth.getSession().then(function (r) {
      var tok = r && r.data && r.data.session && r.data.session.access_token;
      if (!tok) return;
      fetch(String(cfg.api).replace(/\/$/, '') + '/purge', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok },
        body: JSON.stringify({ table: table })
      }).catch(function () {});
    }).catch(function () {});
  } catch (e) {}
};


/* Separate anonymous client for explicitly public reads. It uses the custom-domain
   read-only detail gateway; authenticated writes/RPC/auth continue using Supabase. */
window.eedbCreatePublicReadClient = function (supabaseUrl, publishableKey) {
  try {
    var cfg = window.EEDB_CDN || {};
    if (!cfg.api || !window.supabase || !publishableKey) return null;
    var base = String(cfg.api).replace(/\/+$/, '') + '/detail';
    return window.supabase.createClient(base, publishableKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
  } catch (e) { console.warn('Public read gateway unavailable; use direct Supabase fallback.', e); return null; }
};

/* Public contact directories for DETAIL pages only (home -> detail view).
   Goes through the Cloudflare shared cache (/_cdn/contacts/rpc/...) first;
   on any gateway error the caller falls back to its direct Supabase rpc,
   exactly as before. Returns {data, error} like supabase-js rpc().
   Never used by chat.html (authenticated) — detail pages only. */
window.eedbContactRpc = async function (client, name, args) {
  try {
    var cfg = window.EEDB_CDN || {};
    if (!cfg.api || !name || !args) throw new Error('cdn off');
    var qs = Object.keys(args).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(args[k]); }).join('&');
    var ctl = ('AbortController' in window) ? new AbortController() : null;
    var timer = ctl ? setTimeout(function () { ctl.abort(); }, 8000) : null;
    var r = await fetch(String(cfg.api).replace(/\/+$/, '') + '/contacts/rpc/' + encodeURIComponent(name) + '?' + qs, {
      headers: { Accept: 'application/json' }, signal: ctl ? ctl.signal : undefined
    });
    if (timer) clearTimeout(timer);
    if (!r.ok) throw new Error('gateway ' + r.status);
    var data = await r.json();
    if (!Array.isArray(data)) throw new Error('gateway not an array');
    return { data: data, error: null };
  } catch (e) {
    return client.rpc(name, args);   // unchanged direct Supabase behaviour
  }
};
