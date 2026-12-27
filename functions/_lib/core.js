/* =====================================================================
   EEDB public read cache - ONE shared core used by
     (a) the Cloudflare Worker      cloudflare/worker/src/index.js
     (b) the Cloudflare Pages Function  cloudflare/pages/functions/_cdn/[[path]].js
   Supabase stays the database and the storage. This code only READS public data and keeps a shared copy
   in Cloudflare's cache, so thousands of viewers cost Supabase one request instead of thousands.

   Routes (the Pages Function adds the prefix /_cdn, which is removed below)
     GET  /rest/v1/<properties|jobs|marketplace_items|cars>?...   public published listings (same query the app already sends)
     GET  /media/<bucket>/<path>                                    public listing photos (7 days)
     POST /purge   {table}                                          optional: signed-in user asks for fresh listings (needs KV)
     GET  /contacts/rpc/<name>   public contact directories for detail pages (30s shared cache)
     GET  /health

   Safety
     - Uses ONLY the public (publishable / anon) key, never a service-role key. Row Level Security stays in force.
     - Only GET, only status=eq.published, only the 4 listing tables, only whitelisted query parameters.
     - The browser's Authorization / cookies are never forwarded and never cached.
     - Only the buckets listed in PUBLIC_BUCKETS (default: the 3 photo buckets). job-cvs can never be served.
   ===================================================================== */

const DAY = 86400;
const FEED_TABLES = new Set(['properties', 'jobs', 'marketplace_items', 'cars']);
// Public detail/location reads are a separate, narrow allowlist. Never add private tables here.
const DETAIL_COLUMNS = {
  properties: new Set(['id','title','listing_type','price','location','bedrooms','description','status','is_featured','featured_until','updated_at','created_at','region_id','zone_id','city_id','woreda_id','area_id']),
  jobs: new Set(['id','title','description','category','job_type','salary','region_id','zone_id','city_id','woreda_id','area_id','company_name','contact_phone','contact_email','application_deadline','status','created_at','updated_at']),
  marketplace_items: new Set(['id','title','description','category','condition','listing_type','price','price_unit','city_id','contact_phone','photo_urls','status','created_at','updated_at']),
  cars: new Set(['id','title','description','brand','model','year','condition','transmission','fuel_type','color','mileage','listing_type','price','price_unit','city_id','contact_phone','photo_urls','status','created_at','updated_at']),
  locations: new Set(['id','parent_id','name','type','is_active']),
  property_images: new Set(['id','property_id','storage_path','display_order'])
};
const DETAIL_LISTING_TABLES = new Set(['properties','jobs','marketplace_items','cars']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SEARCH_COLUMNS = new Set(['title', 'description', 'location', 'company_name', 'brand', 'model']);
const ANDROID_ORIGIN = 'https://appassets.androidplatform.net';
const IMAGE_EXT = /\.(jpe?g|png|webp|gif|avif)$/i;
const inflight = new Map();                // identical cache misses in one isolate share a single Supabase request
const versionMemo = new Map();             // table -> {t, v}  (feed "version" from KV, remembered for 10 s)

function num(v, d) { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : d; }
function settings(env) {
  return {
    EDGE_TTL: num(env.EDGE_TTL, 7 * DAY),             // shared edge (s-maxage): public detail/contacts/feed copies live 7 days at the edge
    DETAIL_EDGE_TTL: num(env.DETAIL_EDGE_TTL, 7 * DAY), // alias kept explicit for detail/contacts paths
    FEED_TTL: num(env.FEED_TTL, 120),                 // seconds a listing page is served straight from cache (1-5 min recommended)
    FEED_SWR: num(env.FEED_SWR, 600),                 // seconds after that a stale copy is served while a refresh runs in the background
    FEED_EMPTY_TTL: num(env.FEED_EMPTY_TTL, 30),      // empty results are kept shorter
    FEED_ERROR_TTL: num(env.FEED_ERROR_TTL, 60),      // PostgREST 400 answers (e.g. a column that does not exist yet)
    BROWSER_TTL: num(env.BROWSER_TTL, 20),            // seconds the phone / browser may reuse a listing answer
    MEDIA_TTL: num(env.MEDIA_TTL, 7 * DAY),           // photos: 7 days
    MEDIA_NEG_TTL: num(env.MEDIA_NEG_TTL, 300),       // missing photo / thumbnail: remember for 5 min
    MEDIA_MAX_BYTES: num(env.MEDIA_MAX_BYTES, 8 * 1024 * 1024),
    TIMEOUT_MS: num(env.UPSTREAM_TIMEOUT_MS, 8000),
    BUCKETS: new Set(String(env.PUBLIC_BUCKETS || 'property-images,marketplace-images,car-images')
      .split(',').map(s => s.trim()).filter(Boolean))
  };
}

/* ---------------------------------------------------------------- helpers */
function origins(env) {
  const list = String(env.ALLOWED_ORIGINS || '*').split(',').map(s => s.trim()).filter(Boolean);
  if (!list.includes('*') && !list.includes(ANDROID_ORIGIN)) list.push(ANDROID_ORIGIN);   // the Android app always needs this one
  return list;
}
function corsFor(request, env) {
  const h = {
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'apikey, authorization, content-type, x-client-info, prefer, accept-profile, range, if-none-match',
    'Access-Control-Expose-Headers': 'Content-Range, X-EEDB-Cache, ETag',
    'Access-Control-Max-Age': '86400'
  };
  const list = origins(env), origin = request.headers.get('Origin');
  if (list.includes('*')) h['Access-Control-Allow-Origin'] = '*';
  else if (origin && list.includes(origin)) { h['Access-Control-Allow-Origin'] = origin; h['Vary'] = 'Origin'; }
  return h;
}
function json(status, obj, cors, extra) {
  return new Response(JSON.stringify(obj), {
    status, headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, cors || {}, extra || {})
  });
}
function getCache(env) { return env.__TEST_CACHE || (typeof caches !== 'undefined' ? caches.default : null); }
function later(ctx, p) { try { ctx && ctx.waitUntil ? ctx.waitUntil(p) : p.catch(() => {}); } catch (_) {} }
function supabase(env) {
  const base = String(env.SUPABASE_URL || '').replace(/\/+$/, ''), key = String(env.SUPABASE_ANON_KEY || '');
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(base) || !key) return null;
  return { base, key };
}
function timeout(ms) { return typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined; }

/* ---------------------------------------------------------------- feed: validation */
const RE = {
  city: /^eq\.[A-Za-z0-9_-]{1,64}$/,
  listing: /^eq\.(rent|sell)$/,
  price: /^(gte|lte)\.\d{1,15}(\.\d{1,4})?$/,
  order: /^[a-z_]{1,30}(\.(asc|desc))?(\.(nullsfirst|nullslast))?(,[a-z_]{1,30}(\.(asc|desc))?(\.(nullsfirst|nullslast))?){0,3}$/,
  select: /^[A-Za-z0-9_*,().: ]{1,500}$/,
  or: /^\([a-z_]{1,30}\.ilike\.[^(),]{1,120}(,[a-z_]{1,30}\.ilike\.[^(),]{1,120}){0,5}\)$/u
};
function validateFeedQuery(sp) {
  const one = {}, prices = [];
  for (const [k, v] of sp) {
    if (k === 'price') { prices.push(v); continue; }
    if (!['select', 'status', 'city_id', 'listing_type', 'order', 'limit', 'offset', 'or'].includes(k)) return { error: 'parameter not allowed: ' + k.slice(0, 30) };
    if (k in one) return { error: 'duplicate parameter: ' + k };
    one[k] = v;
  }
  if (one.status !== 'eq.published') return { error: 'only status=eq.published can be read here' };
  if (!one.select || !RE.select.test(one.select)) return { error: 'invalid select' };
  if ('city_id' in one && !RE.city.test(one.city_id)) return { error: 'invalid city_id' };
  if ('listing_type' in one && !RE.listing.test(one.listing_type)) return { error: 'invalid listing_type' };
  if ('order' in one && !RE.order.test(one.order)) return { error: 'invalid order' };
  if ('or' in one) {
    if (!RE.or.test(one.or)) return { error: 'invalid search' };
    for (const m of one.or.matchAll(/([a-z_]{1,30})\.ilike\./g)) if (!SEARCH_COLUMNS.has(m[1])) return { error: 'invalid search column' };
  }
  if (prices.length > 2 || prices.some(p => !RE.price.test(p))) return { error: 'invalid price' };
  if ('limit' in one && !(/^\d{1,3}$/.test(one.limit) && +one.limit >= 1 && +one.limit <= 100)) return { error: 'invalid limit' };
  if ('offset' in one && !(/^\d{1,5}$/.test(one.offset) && +one.offset <= 5000)) return { error: 'invalid offset' };
  const pairs = Object.entries(one).concat(prices.map(p => ['price', p]));
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1)));
  return { canonical: pairs.map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&') };
}

/* ---------------------------------------------------------------- feed: optional "version" (KV) so a purge makes new listings visible quickly */
async function feedVersion(env, table) {
  if (!env.EEDB_KV) return '0';
  const memo = versionMemo.get(table);
  if (memo && Date.now() - memo.t < 10000) return memo.v;
  let v = '0';
  try { v = (await env.EEDB_KV.get('ver:' + table)) || '0'; } catch (_) {}
  versionMemo.set(table, { t: Date.now(), v });
  return v;
}

/* ---------------------------------------------------------------- feed */
function feedReply(stored, state, C, cors, head) {
  const h = new Headers(cors);
  const ct = stored.headers.get('content-type'), cr = stored.headers.get('content-range');
  h.set('Content-Type', ct || 'application/json; charset=utf-8');
  if (cr) h.set('Content-Range', cr);
  // Browser stays short (fresh edits); shared edge stays 7 days so repeat
  // home views are served by Cloudflare without invoking Supabase.
  h.set('Cache-Control', 'public, max-age=' + C.BROWSER_TTL + ', s-maxage=' + C.EDGE_TTL + ', stale-while-revalidate=60');
  h.set('X-EEDB-Cache', state);
  h.set('X-Content-Type-Options', 'nosniff');
  return new Response(head ? null : stored.body, { status: stored.status === 206 ? 200 : stored.status, headers: h });
}
async function fetchFeed(sb, table, canonical, wantCount, C) {
  const headers = { apikey: sb.key, Authorization: 'Bearer ' + sb.key, Accept: 'application/json' };
  if (wantCount) headers.Prefer = 'count=exact';
  const r = await fetch(sb.base + '/rest/v1/' + table + '?' + canonical, { headers, signal: timeout(C.TIMEOUT_MS) });
  const body = await r.arrayBuffer();
  return { status: r.status, body, ct: r.headers.get('content-type'), cr: r.headers.get('content-range') };
}
function toStored(up, C, now) {
  const empty = up.status === 200 && up.body.byteLength <= 2;                       // "[]"
  const ttl = up.status === 400 ? C.FEED_ERROR_TTL : empty ? Math.min(C.FEED_TTL, C.FEED_EMPTY_TTL) : C.FEED_TTL;
  // Cache API retention now covers the full 7-day edge window (was ttl+SWR+600)
  // so HIT/STALE/STALE-ERROR keep working for the same period the edge serves.
  const retention = up.status === 400 ? (ttl + C.FEED_SWR + 600) : C.EDGE_TTL;
  const h = new Headers({
    'Content-Type': up.ct || 'application/json; charset=utf-8',
    'Cache-Control': 'public, max-age=' + retention,
    'X-EEDB-Cached-At': String(now), 'X-EEDB-Ttl': String(ttl)
  });
  if (up.cr) h.set('Content-Range', up.cr);
  return new Response(up.body, { status: up.status === 206 ? 200 : up.status, headers: h });
}
async function feed(request, url, path, env, ctx, C, cors) {
  const head = request.method === 'HEAD';
  const table = path.slice('/rest/v1/'.length);
  if (!FEED_TABLES.has(table)) return json(404, { error: 'unknown table' }, cors);
  const v = validateFeedQuery(url.searchParams);
  if (v.error) return json(400, { error: v.error }, cors);
  const sb = supabase(env);
  if (!sb) return json(500, { error: 'worker is not configured (SUPABASE_URL / SUPABASE_ANON_KEY)' }, cors);
  const wantCount = /count=exact/i.test(request.headers.get('prefer') || '');
  const cache = getCache(env);
  const ver = await feedVersion(env, table);
  const keyUrl = url.origin + '/__eedb_cache/feed/' + ver + '/' + table + '?' + v.canonical + '&__count=' + (wantCount ? 1 : 0);
  const key = new Request(keyUrl, { method: 'GET' });

  let hit = null;
  if (cache) { try { hit = await cache.match(key); } catch (_) {} }
  let age = 0, ttl = C.FEED_TTL;
  if (hit) {
    age = (Date.now() - num(hit.headers.get('x-eedb-cached-at'), 0)) / 1000;
    ttl = num(hit.headers.get('x-eedb-ttl'), C.FEED_TTL);
    if (age <= ttl) return feedReply(hit, 'HIT', C, cors, head);
  }
  const refresh = () => {
    let p = inflight.get(keyUrl);
    if (!p) {
      p = (async () => {
        const up = await fetchFeed(sb, table, v.canonical, wantCount, C);
        if (up.status === 200 || up.status === 206 || up.status === 400) {
          const stored = toStored(up, C, Date.now());
          if (cache) { try { await cache.put(key, stored.clone()); } catch (_) {} }
          return stored;
        }
        throw new Error('origin ' + up.status);
      })().finally(() => inflight.delete(keyUrl));
      inflight.set(keyUrl, p);
    }
    return p;
  };
  if (hit && age <= ttl + C.FEED_SWR) {                                              // stale-while-revalidate
    later(ctx, refresh().catch(() => {}));
    return feedReply(hit, 'STALE', C, cors, head);
  }
  try {
    const stored = await refresh();
    return feedReply(stored.clone(), 'MISS', C, cors, head);
  } catch (e) {
    if (hit) return feedReply(hit, 'STALE-ERROR', C, cors, head);                    // Supabase down: still answer with the last copy
    return json(502, { error: 'listing service is temporarily unavailable' }, cors, { 'X-EEDB-Cache': 'ERROR' });
  }
}

/* ---------------------------------------------------------------- public detail/location reads
   Mounted only below /_cdn/detail/rest/v1. It is deliberately separate from the normal Supabase API.
   Only published listing details, active locations and public property-image metadata are allowed. */
function validateDetailQuery(table, sp) {
  const allowed = DETAIL_COLUMNS[table];
  if (!allowed) return { error: 'table not allowed' };
  const one = {};
  for (const [k, v] of sp) {
    if (!['select','id','property_id','status','is_active','order','limit','offset'].includes(k)) return { error: 'parameter not allowed: ' + k.slice(0, 30) };
    if (k in one) return { error: 'duplicate parameter: ' + k };
    one[k] = v;
  }
  if (!one.select) return { error: 'explicit safe select required' };
  one.select = one.select.replace(/\s+/g, '');
  if (one.select === '*' || !/^[a-z_]+(,[a-z_]+)*$/.test(one.select)) return { error: 'explicit safe select required' };
  const cols = one.select.split(',');
  if (cols.some(c => !allowed.has(c))) return { error: 'column not allowed' };
  if (DETAIL_LISTING_TABLES.has(table)) {
    const propertyStatuses = new Set(['approved','published','active']);
    const statusOk = table === 'properties'
      ? (one.status === 'eq.published' || (typeof one.status === 'string' && /^in\.\((approved|published|active)(,(approved|published|active)){0,2}\)$/.test(one.status) && new Set(one.status.slice(4,-1).split(',')).size === one.status.slice(4,-1).split(',').length && one.status.slice(4,-1).split(',').every(x => propertyStatuses.has(x))))
      : one.status === 'eq.published';
    if (!statusOk || !one.id || !/^eq\.[0-9a-f-]{36}$/i.test(one.id) || !UUID.test(one.id.slice(3))) return { error: 'public listing id/status required' };
  } else if (table === 'locations') {
    if (one.is_active !== 'eq.true') return { error: 'active locations only' };
  } else if (table === 'property_images') {
    if (!one.property_id || !/^eq\.[0-9a-f-]{36}$/i.test(one.property_id) || !UUID.test(one.property_id.slice(3))) return { error: 'property_id required' };
  }
  if ('order' in one && !/^[a-z_]{1,30}\.(asc|desc)$/.test(one.order)) return { error: 'invalid order' };
  if ('limit' in one && !(/^\d{1,4}$/.test(one.limit) && +one.limit >= 1 && +one.limit <= 1000)) return { error: 'invalid limit' };
  if ('offset' in one && !(/^\d{1,5}$/.test(one.offset) && +one.offset <= 20000)) return { error: 'invalid offset' };
  if (table === 'property_images' && cols.some(c => !['id','property_id','storage_path','display_order'].includes(c))) return { error: 'invalid image metadata select' };
  const pairs = Object.entries(one).sort((a,b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  return { canonical: pairs.map(([k,v]) => k + '=' + encodeURIComponent(v)).join('&') };
}
async function detailRead(request, url, path, env, ctx, C, cors) {
  const head = request.method === 'HEAD';
  const table = path.slice('/detail/rest/v1/'.length);
  const v = validateDetailQuery(table, url.searchParams);
  if (v.error) return json(400, { error: v.error }, cors);
  const sb = supabase(env);
  if (!sb) return json(500, { error: 'worker is not configured' }, cors);
  const cache = getCache(env);
  const keyUrl = url.origin + '/__eedb_cache/detail/' + table + '?' + v.canonical;
  const key = new Request(keyUrl, { method: 'GET' });
  const freshTtl = table === 'locations' ? 300 : 30;
  const reply = (stored, state) => {
    const h = new Headers(cors);
    h.set('Content-Type', stored.headers.get('content-type') || 'application/json; charset=utf-8');
    // Browser max-age stays short so phones revalidate often; s-maxage keeps
    // the shared edge copy for 7 days (locations: same 7-day edge window).
    h.set('Cache-Control', 'public, max-age=' + freshTtl + ', s-maxage=' + C.DETAIL_EDGE_TTL + ', stale-while-revalidate=120');
    h.set('X-EEDB-Cache', state); h.set('X-Content-Type-Options', 'nosniff');
    return new Response(head ? null : stored.body, { status: stored.status === 206 ? 200 : stored.status, headers: h });
  };
  let hit = null;
  if (cache) { try { hit = await cache.match(key); } catch (_) {} }
  // Age-based freshness (same pattern as feed): stored copies are retained
  // in the Cache API for the full 7-day edge window so HIT / STALE /
  // STALE-ERROR can serve the last good copy during a Supabase slowdown
  // instead of blanking pages. Browser-facing max-age stays 30s/300s.
  let age = Infinity;
  if (hit) age = (Date.now() - num(hit.headers.get('x-eedb-cached-at'), 0)) / 1000;
  if (hit && age <= freshTtl) return reply(hit, 'HIT');
  const refresh = () => {
    let p = inflight.get(keyUrl);
    if (!p) {
      p = (async () => {
        const r = await fetch(sb.base + '/rest/v1/' + table + '?' + v.canonical, {
          headers: { apikey: sb.key, Authorization: 'Bearer ' + sb.key, Accept: 'application/json' },
          signal: timeout(C.TIMEOUT_MS)
        });
        const body = await r.arrayBuffer();
        if (!r.ok) throw new Error('origin ' + r.status);
        const h = new Headers({
          'Content-Type': r.headers.get('content-type') || 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=' + C.DETAIL_EDGE_TTL,
          'X-EEDB-Cached-At': String(Date.now())
        });
        const stored = new Response(body, { status: 200, headers: h });
        if (cache) { try { await cache.put(key, stored.clone()); } catch (_) {} }
        return stored;
      })().finally(() => inflight.delete(keyUrl));
      inflight.set(keyUrl, p);
    }
    return p;
  };
  if (hit && age <= freshTtl + 120) {           // stale-while-revalidate
    later(ctx, refresh().catch(() => {}));
    return reply(hit, 'STALE');
  }
  try {
    const stored = await refresh();
    return reply(stored.clone(), 'MISS');
  } catch (_) {
    if (hit) return reply(hit, 'STALE-ERROR'); // Supabase down: last good copy
    return json(502, { error: 'public detail service is temporarily unavailable' }, cors, { 'X-EEDB-Cache': 'ERROR' });
  }
}

/* ---------------------------------------------------------------- public contacts (detail pages only)
   Mounted only below /_cdn/contacts/rpc/. Mirrors detailRead: validated args,
   anon key only, shared Cache API. Verified live on Harar-Broker (Q5 MATCH):
   all three functions are SECURITY DEFINER, search_path=public, no auth.uid().
   City RPCs REQUIRE a UUID city — null would return super admins / admins. */
const CONTACT_RPCS = new Set(['eedb_post_contacts', 'get_listing_contacts', 'get_property_contacts']);
const CONTACT_KINDS = new Set(['property', 'properties', 'job', 'jobs', 'marketplace', 'marketplace_items', 'car', 'cars']);
async function contactsRead(request, url, path, env, ctx, C, cors) {
  const head = request.method === 'HEAD';
  const name = path.slice('/contacts/rpc/'.length);
  if (!CONTACT_RPCS.has(name)) return json(404, { error: 'not found' }, cors);
  const sp = url.searchParams;
  const args = {};
  for (const [k, v] of sp) {
    if (k in args) return json(400, { error: 'duplicate parameter: ' + k }, cors);
    args[k] = v;
  }
  let canonical;
  if (name === 'eedb_post_contacts') {
    const kind = String(args.p_kind || '').toLowerCase();
    if (Object.keys(args).length !== 2 || !CONTACT_KINDS.has(kind) || !UUID.test(String(args.p_id || ''))) {
      return json(400, { error: 'valid p_kind and p_id uuid required' }, cors);
    }
    canonical = 'p_id=' + encodeURIComponent(args.p_id.toLowerCase()) + '&p_kind=' + encodeURIComponent(kind);
  } else {
    if (Object.keys(args).length !== 1 || !UUID.test(String(args.p_city_id || ''))) {
      return json(400, { error: 'valid p_city_id uuid required' }, cors);
    }
    canonical = 'p_city_id=' + encodeURIComponent(args.p_city_id.toLowerCase());
  }
  const sb = supabase(env);
  if (!sb) return json(500, { error: 'worker is not configured' }, cors);
  const cache = getCache(env);
  const keyUrl = url.origin + '/__eedb_cache/contacts/' + name + '?' + canonical;
  const key = new Request(keyUrl, { method: 'GET' });
  // Browser-facing freshness stays 30s; the shared edge copy (s-maxage) and
  // the Cache API retention both live 7 days like photos. Within 30s: HIT.
  // 30s-7d: serve STALE and refresh in the background (phones never wait).
  // Origin failure with a retained copy: still serve it (no blank contacts);
  // with no copy at all: 502 no-store (never invent/cache an error).
  const contactReply = (stored, state) => {
    const h = new Headers(cors);
    h.set('Content-Type', 'application/json; charset=utf-8');
    h.set('Cache-Control', 'public, max-age=30, s-maxage=' + C.DETAIL_EDGE_TTL + ', stale-while-revalidate=120');
    h.set('X-EEDB-Cache', state); h.set('X-Content-Type-Options', 'nosniff');
    return new Response(head ? null : stored.body, { status: 200, headers: h });
  };
  let hit = null;
  if (cache) { try { hit = await cache.match(key); } catch (_) {} }
  let age = Infinity;
  if (hit) age = (Date.now() - num(hit.headers.get('x-eedb-cached-at'), 0)) / 1000;
  if (hit && age <= 30) return contactReply(hit, 'HIT');
  const refresh = () => {
    let p = inflight.get(keyUrl);
    if (!p) {
      p = (async () => {
        const bodyObj = name === 'eedb_post_contacts'
          ? { p_kind: String(args.p_kind).toLowerCase(), p_id: args.p_id }
          : { p_city_id: args.p_city_id };
        const r = await fetch(sb.base + '/rest/v1/rpc/' + name, {
          method: 'POST',
          headers: { apikey: sb.key, Authorization: 'Bearer ' + sb.key, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(bodyObj),
          signal: timeout(C.TIMEOUT_MS)
        });
        const body = await r.arrayBuffer();
        if (!r.ok) throw new Error('origin ' + r.status);
        // Cache ONLY a JSON array (empty array is a valid, cacheable answer).
        let parsed = null;
        try { parsed = JSON.parse(new TextDecoder().decode(body)); } catch (_) {}
        if (!Array.isArray(parsed)) throw new Error('origin not an array');
        const stored = new Response(body, { status: 200, headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=' + C.DETAIL_EDGE_TTL,
          'X-EEDB-Cached-At': String(Date.now())
        }});
        if (cache) { try { await cache.put(key, stored.clone()); } catch (_) {} }
        return stored;
      })().finally(() => inflight.delete(keyUrl));
      inflight.set(keyUrl, p);
    }
    return p;
  };
  if (hit) {           // stale-while-revalidate for the whole 7-day retention
    later(ctx, refresh().catch(() => {}));
    return contactReply(hit, 'STALE');
  }
  try {
    const stored = await refresh();
    return contactReply(stored.clone(), 'MISS');
  } catch (_) { return json(502, { error: 'contacts service is temporarily unavailable' }, cors, { 'X-EEDB-Cache': 'ERROR' }); }
}

/* ---------------------------------------------------------------- media */
function mediaReply(stored, state, C, cors, head, request) {
  const h = new Headers(cors);
  const ct = stored.headers.get('content-type');
  if (ct) h.set('Content-Type', ct);
  const etag = stored.headers.get('etag');
  if (etag) h.set('ETag', etag);
  const neg = stored.status !== 200;
  h.set('Cache-Control', neg ? 'public, max-age=' + C.MEDIA_NEG_TTL : 'public, max-age=' + C.MEDIA_TTL + ', s-maxage=' + C.MEDIA_TTL + ', immutable');
  h.set('X-EEDB-Cache', state);
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('Content-Security-Policy', "default-src 'none'; sandbox");
  h.set('Content-Disposition', 'inline');
  if (!neg && etag && request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers: h });
  return new Response(head || neg ? (neg ? 'not found' : null) : stored.body, { status: stored.status, headers: h });
}
async function media(request, url, path, env, ctx, C, cors) {
  const head = request.method === 'HEAD';
  const rest = path.slice('/media/'.length), slash = rest.indexOf('/');
  if (slash < 1) return json(404, { error: 'not found' }, cors);
  const bucket = rest.slice(0, slash), enc = rest.slice(slash + 1);
  if (!C.BUCKETS.has(bucket)) return json(403, { error: 'bucket not public' }, cors);
  let dec;
  try { dec = decodeURIComponent(enc); } catch (_) { return json(400, { error: 'bad path' }, cors); }
  if (!dec || dec.length > 300 || /(^|\/)\.\.?(\/|$)|\\|\0|\/\/|^\//.test(dec) || !IMAGE_EXT.test(dec)) return json(400, { error: 'bad path' }, cors);
  const sb = supabase(env);
  if (!sb) return json(500, { error: 'worker is not configured' }, cors);
  const safe = dec.split('/').map(encodeURIComponent).join('/');
  const cache = getCache(env);
  const key = new Request(url.origin + '/__eedb_cache/media/' + bucket + '/' + safe, { method: 'GET' });
  if (cache) { try { const hit = await cache.match(key); if (hit) return mediaReply(hit, 'HIT', C, cors, head, request); } catch (_) {} }
  const keyUrl = key.url;
  let p = inflight.get(keyUrl);
  if (!p) {
    p = (async () => {
      const r = await fetch(sb.base + '/storage/v1/object/public/' + bucket + '/' + safe, {
        signal: timeout(C.TIMEOUT_MS), cf: { cacheEverything: true, cacheTtl: C.MEDIA_TTL }
      });
      const ct = (r.headers.get('content-type') || '').toLowerCase();
      if (r.status === 200 && /^image\/(jpeg|png|webp|gif|avif)/.test(ct)) {
        const body = await r.arrayBuffer();
        if (body.byteLength > C.MEDIA_MAX_BYTES) throw new Error('too large');
        const h = new Headers({ 'Content-Type': ct, 'Cache-Control': 'public, max-age=' + C.MEDIA_TTL });
        const etag = r.headers.get('etag'); if (etag) h.set('ETag', etag);
        const stored = new Response(body, { status: 200, headers: h });
        if (cache) { try { await cache.put(key, stored.clone()); } catch (_) {} }
        return stored;
      }
      if (r.status === 400 || r.status === 404) {                                    // missing photo (or an old photo that has no thumbnail)
        const stored = new Response('not found', { status: 404, headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'public, max-age=' + C.MEDIA_NEG_TTL } });
        if (cache) { try { await cache.put(key, stored.clone()); } catch (_) {} }
        return stored;
      }
      throw new Error('origin ' + r.status);
    })().finally(() => inflight.delete(keyUrl));
    inflight.set(keyUrl, p);
  }
  try { const s = await p; return mediaReply(s.clone(), 'MISS', C, cors, head, request); }
  catch (_) { return json(502, { error: 'photo is temporarily unavailable' }, cors, { 'X-EEDB-Cache': 'ERROR' }); }
}

/* ---------------------------------------------------------------- purge (optional; needs the EEDB_KV binding) */
async function purge(request, env, cors) {
  if (request.method !== 'POST') return json(405, { error: 'POST only' }, cors);
  if (!env.EEDB_KV) return json(501, { ok: false, reason: 'kv_not_configured' }, cors);
  const sb = supabase(env);
  if (!sb) return json(500, { error: 'worker is not configured' }, cors);
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token || token === sb.key) return json(401, { error: 'sign in first' }, cors);
  let table = '';
  try { table = String((await request.json()).table || ''); } catch (_) {}
  if (!FEED_TABLES.has(table)) return json(400, { error: 'unknown table' }, cors);
  let uid = '';
  try {
    const r = await fetch(sb.base + '/auth/v1/user', { headers: { apikey: sb.key, Authorization: 'Bearer ' + token }, signal: timeout(5000) });
    if (r.ok) uid = String((await r.json()).id || '');
  } catch (_) {}
  if (!uid) return json(401, { error: 'invalid session' }, cors);
  if (await env.EEDB_KV.get('rl:' + uid)) return json(429, { error: 'slow down' }, cors);
  await env.EEDB_KV.put('rl:' + uid, '1', { expirationTtl: 60 });                    // one purge per user per minute
  if (await env.EEDB_KV.get('lock:' + table)) return json(200, { ok: true, skipped: 'recently refreshed' }, cors);
  await env.EEDB_KV.put('lock:' + table, '1', { expirationTtl: 60 });                // one bump per table per minute
  const v = Date.now().toString(36);
  await env.EEDB_KV.put('ver:' + table, v);
  versionMemo.set(table, { t: Date.now(), v });
  return json(200, { ok: true, version: v }, cors);
}

/* ---------------------------------------------------------------- entry */
export async function handle(request, env, ctx) {
  const cors = corsFor(request, env);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  try {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/_cdn(?=\/|$)/, '') || '/';
    const C = settings(env);
    if (path === '/health') return json(200, { ok: true, configured: !!supabase(env), kv: !!env.EEDB_KV, buckets: [...C.BUCKETS] }, cors);
    if (path === '/purge') return purge(request, env, cors);
    if (request.method !== 'GET' && request.method !== 'HEAD') return json(405, { error: 'read-only endpoint' }, cors);
    if (path.startsWith('/detail/rest/v1/')) return await detailRead(request, url, path, env, ctx, C, cors);
    if (path.startsWith('/rest/v1/')) return await feed(request, url, path, env, ctx, C, cors);
    if (path.startsWith('/media/')) return await media(request, url, path, env, ctx, C, cors);
    if (path.startsWith('/contacts/rpc/')) return await contactsRead(request, url, path, env, ctx, C, cors);
    return json(404, { error: 'not found' }, cors);
  } catch (e) {
    return json(500, { error: 'internal error' }, cors);
  }
}
