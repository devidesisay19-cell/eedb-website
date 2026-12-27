/* =====================================================================
   EEDB FEED  -  one data-loading system for the home page (index.html)

   Rules
   - Four categories: property, job, marketplace, car. ONLY the selected category is loaded.
   - On app open (after the city is chosen) the home shows PROPERTY only.
   - Top buttons (Find Property / Find Jobs / Used Items / Cars), the quick-action cards
     and the Type Filter are always in sync.
   - Database query: city filter, listing-type filter, search and price are applied by
     Supabase (.eq / .ilike / .gte / .lte). Nothing is downloaded and then filtered locally.
   - Pagination: 50 listings per page, maximum 1,000 per category (20 pages).
     "Back" = previous 50, "Load more" = next 50. Every category keeps its own page number.
   - Navigation: the list the user is looking at (category, city, search, price, listing type, page number,
     scroll position) is stored in the history entry of this page. "View Details" -> Back (website Back button,
     Android hardware Back / WebView goBack) restores exactly that list instead of the default Property list.
     index.html?category=job|marketplace|car|property opens that category (used when a detail page was opened directly).
   - Cache: the last known page is shown instantly, then refreshed from the database in the
     background (stale-while-revalidate). Old cached data is never wiped before fresh data
     arrives, and it stays as an offline fallback.
   ===================================================================== */
(function () {
  "use strict";

  var PAGE_SIZE = 50;
  var MAX_ITEMS = 1000;
  var MAX_PAGES = Math.ceil(MAX_ITEMS / PAGE_SIZE); // 20

  var CATS = {
    property: {
      table: "properties", area: "propertyArea", section: "propertiesSection", count: null,
      select: "id,title,listing_type,price,bedrooms,region_id,zone_id,city_id,woreda_id,area_id,location,description,is_featured,featured_until,broker_id,status,created_at,property_images ( id, storage_path, display_order )", // explicit list (was select-all): only live DB columns the home card renders (name/type/property_type/bathrooms/area_size/size do not exist in properties)
      searchCols: ["title", "description", "location"],
      price: true, flags: false,
      render: function (rows) { return window.renderProperties(rows); },
      label: "listings"
    },
    job: {
      table: "jobs", area: "homeJobsArea", section: "jobsSection", count: "jobsCount",
      select: "id,city_id,title,description,category,job_type,salary,company_name,application_deadline,status,created_at",
      searchCols: ["title", "description", "company_name"],
      price: false, flags: true,
      render: function (rows) { return window.renderHomeJobs(rows); },
      label: "jobs"
    },
    marketplace: {
      table: "marketplace_items", area: "homeMarketplaceArea", section: "marketplaceSection", count: "marketplaceCount",
      select: "id,title,description,category,condition,listing_type,price,price_unit,city_id,contact_phone,photo_urls,status,created_at",
      searchCols: ["title", "description"],
      price: true, flags: true,
      render: function (rows) { return window.renderHomeMarketplace(rows); },
      label: "items"
    },
    car: {
      table: "cars", area: "homeCarsArea", section: "carsSection", count: "carsCount",
      select: "id,title,description,brand,model,year,condition,transmission,fuel_type,color,mileage,listing_type,price,price_unit,city_id,contact_phone,photo_urls,status,created_at",
      searchCols: ["title", "description", "brand", "model"],
      price: true, flags: true,
      render: function (rows) { return window.renderHomeCars(rows); },
      label: "cars"
    }
  };
  var ORDER = ["property", "job", "marketplace", "car"];

  var state = {
    category: "property",
    pages: { property: 1, job: 1, marketplace: 1, car: 1 }, // page number kept separately per category
    sigs: { property: "", job: "", marketplace: "", car: "" },
    totals: { property: 0, job: 0, marketplace: 0, car: 0 },
    token: { property: 0, job: 0, marketplace: 0, car: 0 },
    started: false,
    pendingScroll: null, // scroll position still to be restored after the first draw
    restoreTarget: null,
    restoring: false
  };
  window.eedbCurrentPages = state.pages; // kept for older code

  function $(id) { return document.getElementById(id); }
  function val(id) { var e = $(id); return e ? String(e.value || "") : ""; }
  function esc(s) { return window.escapeHTML ? window.escapeHTML(s) : String(s == null ? "" : s); }

  /* ---------- controls -> category + filters ---------- */
  function readControls() {
    var type = val("typeFilter").toLowerCase();
    var cat = "property", listingType = "all";
    if (type === "job") cat = "job";
    else if (type === "marketplace") cat = "marketplace";
    else if (type === "car") cat = "car";
    else if (type === "rent" || type === "sell") listingType = type;
    var min = val("minPrice").trim(), max = val("maxPrice").trim();
    return {
      category: cat,
      city: val("cityFilter") || "all",
      listingType: listingType,
      search: val("searchInput").trim().replace(/[,()%*\\_]/g, " ").replace(/\s+/g, " ").trim(),
      min: min === "" || isNaN(Number(min)) ? null : Number(min),
      max: max === "" || isNaN(Number(max)) ? null : Number(max)
    };
  }
  function sigOf(cat, f) {
    var c = CATS[cat];
    return [f.city, cat === "property" ? f.listingType : "all", f.search, c.price ? f.min : "", c.price ? f.max : ""].join("|");
  }

  /* ---------- cache (stale-while-revalidate; old data is never removed first) ---------- */
  function cacheKey(cat, f, page) { return "feed_" + cat + "_" + sigOf(cat, f) + "_p" + page; }
  function cacheGet(key) {
    try {
      if (window.EEDBCache && EEDBCache.getAny) return EEDBCache.getAny(key); // {d, t} even when old
      var d = window.EEDBCache ? EEDBCache.get(key) : null;
      return d ? { d: d, t: Date.now() } : null;
    } catch (e) { return null; }
  }
  function cacheSet(key, data) { try { if (window.EEDBCache) EEDBCache.set(key, data); } catch (e) {} }

  /* ---------- database query ---------- */
  /* Public reads go through the Cloudflare cache when cdn-config.js has an address (Supabase stays the database).
     The read client has NO login session, so the browser's token is never sent; it only ever sees what the public can see.
     If the CDN answers with any error the same query is simply repeated directly on Supabase (see fetchPage). */
  var readDb = null;
  function getReadDb() {
    if (readDb !== null) return readDb;
    readDb = false;
    try {
      var cfg = window.EEDB_CDN || {};
      if (cfg.api && window.supabase && typeof SUPABASE_KEY !== "undefined") {
        readDb = window.supabase.createClient(String(cfg.api).replace(/\/+$/, ""), SUPABASE_KEY, {
          auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
        });
      }
    } catch (e) { readDb = false; }
    return readDb;
  }
  var FLAG_COLS = ",is_featured,featured_until,broker_id"; // jobs / items / cars: one query instead of two
  function buildQuery(client, cat, f, page, withFeaturedOrder) {
    var c = CATS[cat];
    // Exact count only on page 1 (counting every page re-scans the table). Pages 2+ reuse the total already known.
    var q = client.from(c.table).select(c.select + (c.flags && withFeaturedOrder ? FLAG_COLS : ""), page === 1 ? { count: "exact" } : undefined).eq("status", "published");
    if (f.city && f.city !== "all") q = q.eq("city_id", f.city);
    if (cat !== "job" && f.listingType !== "all") q = q.eq("listing_type", f.listingType);
    if (c.price) {
      if (f.min !== null) q = q.gte("price", f.min);
      if (f.max !== null) q = q.lte("price", f.max);
    }
    if (f.search) {
      var p = "%" + f.search + "%";
      q = q.or(c.searchCols.map(function (col) { return col + ".ilike." + p; }).join(","));
    }
    if (withFeaturedOrder) q = q.order("is_featured", { ascending: false, nullsFirst: false });
    q = q.order("created_at", { ascending: false });
    var from = (page - 1) * PAGE_SIZE;
    return q.range(from, from + PAGE_SIZE - 1);
  }
  var FLAG_ERR = /is_featured|featured_until|broker_id/i;
  async function queryWithFallback(client, cat, f, page) {
    var withFlags = true;
    var res = await buildQuery(client, cat, f, page, true);
    if (res.error && FLAG_ERR.test(String(res.error.message || ""))) {
      withFlags = false; // SQL 21 / 23 not run on this database yet
      res = await buildQuery(client, cat, f, page, false);
    }
    return { res: res, withFlags: withFlags };
  }
  async function fetchPage(cat, f, page) {
    var out = null, rdb = getReadDb();
    if (rdb) {
      try { out = await queryWithFallback(rdb, cat, f, page); if (out.res.error) out = null; } catch (e) { out = null; }
    }
    if (!out) out = await queryWithFallback(db, cat, f, page); // CDN off, or CDN problem: ask Supabase directly
    var res = out.res;
    if (res.error) throw res.error;
    var rows = res.data || [];
    if (CATS[cat].flags && !out.withFlags && typeof window.eedbAttachFlags === "function") {
      rows = await window.eedbAttachFlags(CATS[cat].table, rows); // old database without the flag columns
    } else if (typeof window.eedbSortListings === "function") {
      rows = window.eedbSortListings(rows);
    }
    return { rows: rows, total: typeof res.count === "number" ? res.count : (page > 1 ? Math.max(state.totals[cat] || 0, (page - 1) * PAGE_SIZE + rows.length) : rows.length) };
  }

  /* ---------- drawing ---------- */
  function pagesFor(total) { return Math.max(1, Math.min(MAX_PAGES, Math.ceil(total / PAGE_SIZE))); }

  function drawLoading(cat) {
    var a = $(CATS[cat].area); if (!a) return;
    a.innerHTML = '<div class="loading"><div class="spinner"></div><p>Loading...</p></div>';
    var pg = $(CATS[cat].area + "Pagination"); if (pg) pg.style.display = "none";
  }
  function drawError(cat, err, f, page) {
    var a = $(CATS[cat].area); if (!a) return;
    var msg = String((err && err.message) || err || "Unknown error");
    a.innerHTML = '<div class="error-box">Could not load. ' + esc(msg) +
      '<br><br><button type="button" id="eedbFeedRetry" style="padding:10px 18px;border:0;border-radius:10px;background:#0d47a1;color:#fff;font-weight:700">Retry</button></div>';
    var b = $("eedbFeedRetry"); if (b) b.onclick = function () { show(cat, true); };
  }
  function drawPager(cat, page, total) {
    var c = CATS[cat], area = $(c.area); if (!area) return;
    var id = c.area + "Pagination", pager = $(id);
    if (!pager) {
      pager = document.createElement("div"); pager.id = id; pager.className = "eedb-pagination";
      area.insertAdjacentElement("afterend", pager);
    }
    var pages = pagesFor(total);
    if (total <= PAGE_SIZE) { pager.style.display = "none"; pager.innerHTML = ""; return; }
    pager.style.cssText = "display:flex;justify-content:center;align-items:center;gap:12px;padding:18px 8px;flex-wrap:wrap;";
    pager.innerHTML = "";
    function btn(label, target, disabled, primary) {
      var b = document.createElement("button");
      b.type = "button"; b.textContent = label; b.disabled = disabled;
      b.style.cssText = "padding:10px 18px;border-radius:10px;font-weight:700;border:1px solid " + (primary ? "#0d47a1" : "#d0d5dd") +
        ";background:" + (primary ? "#0d47a1" : "#fff") + ";color:" + (primary ? "#fff" : "#344054") + ";" + (disabled ? "opacity:.45;" : "cursor:pointer;");
      b.addEventListener("click", function () { goToPage(cat, target); });
      pager.appendChild(b);
    }
    btn("\u2190 Back", page - 1, page <= 1, false);
    var span = document.createElement("span");
    span.style.cssText = "font-weight:600;color:#344054";
    var shownTotal = Math.min(total, MAX_ITEMS);
    span.textContent = "Page " + page + " of " + pages + " (" + shownTotal + " " + c.label + ")";
    pager.appendChild(span);
    btn("Load more (next " + PAGE_SIZE + ") \u2192", page + 1, page >= pages, true);
    if (total > MAX_ITEMS) {
      var note = document.createElement("div");
      note.style.cssText = "flex-basis:100%;text-align:center;font-size:12px;color:#667085";
      note.textContent = "Showing the newest " + MAX_ITEMS + " of " + total + ". Use city, search or price filters to narrow down.";
      pager.appendChild(note);
    }
  }
  async function drawRows(cat, rows, total, page) {
    var c = CATS[cat];
    if (cat === "job") {
      window.homeJobs = rows;
      try { if (typeof window.loadHomeJobActions === "function") await window.loadHomeJobActions(); } catch (e) {}
    } else if (cat === "marketplace") { window.homeMarketplaceItems = rows; }
    else if (cat === "car") { window.homeCars = rows; }
    else { window.allProperties = rows; }
    c.render(rows);
    if (c.count && typeof window.updateHomeSectionCount === "function") {
      window.updateHomeSectionCount(c.count, Math.min(total, MAX_ITEMS), c.label === "jobs" ? "Job" : c.label === "items" ? "Item" : "Car",
        c.label === "jobs" ? "Jobs" : c.label === "items" ? "Items" : "Cars");
    }
    drawPager(cat, page, total);
    if (state.pendingScroll !== null && cat === state.category) { var y = state.pendingScroll; state.pendingScroll = null; restoreScroll(y); }
  }

  /* ---------- listing context: survives "View Details" -> Back ---------- */
  var NAV_KEY = "eedb_nav_ctx_v1";
  var lastSaved = "";
  function hasOption(sel, v) {
    if (!sel) return false;
    for (var i = 0; i < sel.options.length; i++) if (sel.options[i].value === v) return true;
    return false;
  }
  function snapshot() {
    var f = readControls();
    var y = state.pendingScroll !== null ? state.pendingScroll : (state.restoreTarget !== null ? state.restoreTarget : Math.round(window.pageYOffset || 0));
    return {
      v: 1, type: val("typeFilter") || "property", category: f.category, city: val("cityFilter") || "all",
      search: val("searchInput"), min: val("minPrice"), max: val("maxPrice"),
      pages: { property: state.pages.property, job: state.pages.job, marketplace: state.pages.marketplace, car: state.pages.car },
      scrollY: y, t: Date.now()
    };
  }
  function saveCtx() {
    if (!state.started) return;                 // never overwrite a saved list with the page's start-up defaults
    var snap = snapshot(), cmp = JSON.stringify(Object.assign({}, snap, { t: 0 }));
    if (cmp === lastSaved) return;
    lastSaved = cmp;
    try { var st = Object.assign({}, window.history.state || {}); st.eedbNav = snap; window.history.replaceState(st, ""); } catch (e) {}
    try { window.sessionStorage.setItem(NAV_KEY, JSON.stringify(snap)); } catch (e) {}
  }
  function navType() {
    try { var n = performance.getEntriesByType("navigation")[0]; return n ? n.type : ""; } catch (e) { return ""; }
  }
  function loadCtx() {
    var c = null;
    try { c = window.history.state && window.history.state.eedbNav; } catch (e) {}
    if (!c && navType() === "back_forward") {    // fallback only when the user really came BACK to this page
      try { c = JSON.parse(window.sessionStorage.getItem(NAV_KEY) || "null"); } catch (e) { c = null; }
      if (c && (!c.t || Date.now() - c.t > 30 * 60 * 1000)) c = null;
    }
    return c && c.v === 1 && ORDER.indexOf(c.category) >= 0 ? c : null;
  }
  function restoreScroll(y) {
    var tries = 0;
    state.restoreTarget = y; state.restoring = true;
    (function tick() {
      window.scrollTo(0, y);
      if (Math.abs((window.pageYOffset || 0) - y) <= 2 || ++tries > 25) { state.restoring = false; state.restoreTarget = null; saveCtx(); return; }
      setTimeout(tick, 100);                    // the page may still be growing (cards / photos)
    })();
  }
  function restore(c) {
    var t = $("typeFilter"), city = $("cityFilter");
    if (t) t.value = hasOption(t, c.type) ? c.type : c.category;
    if (city && c.city && hasOption(city, c.city)) city.value = c.city;
    var sIn = $("searchInput"); if (sIn) sIn.value = c.search || "";
    var mn = $("minPrice"); if (mn) mn.value = c.min || "";
    var mx = $("maxPrice"); if (mx) mx.value = c.max || "";
    var f = readControls();
    ORDER.forEach(function (k) {                // keep every category's own page number and mark it as "same filters"
      state.sigs[k] = sigOf(k, f);
      state.pages[k] = Math.max(1, Math.min(MAX_PAGES, Number(c.pages && c.pages[k]) || 1));
    });
    state.pendingScroll = Number(c.scrollY) > 0 ? Number(c.scrollY) : null;
    return show(f.category);
  }
  function urlCategory() {
    try {
      var c = new URLSearchParams(window.location.search).get("category");
      return c && ORDER.indexOf(c) >= 0 ? c : null;
    } catch (e) { return null; }
  }
  var saveTimer = null;
  function saveSoon() { clearTimeout(saveTimer); saveTimer = setTimeout(saveCtx, 150); }
  try { if ("scrollRestoration" in window.history) window.history.scrollRestoration = "manual"; } catch (e) {}  // we restore the scroll ourselves
  window.addEventListener("scroll", function () { if (!state.restoring && state.pendingScroll === null) saveSoon(); }, { passive: true });
  window.addEventListener("pagehide", saveCtx);
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "hidden") saveCtx(); });
  document.addEventListener("click", function () { saveCtx(); }, true);   // right before View Details navigates away

  /* ---------- show one category ---------- */
  function setVisibility(active) {
    ORDER.forEach(function (cat) {
      var s = $(CATS[cat].section);
      if (s) s.style.display = cat === active ? "" : "none";
    });
    // the property section is the <main> element that also holds the filter box: it must stay visible
    var main = $("propertiesSection");
    if (main) main.style.display = "";
    var pa = $("propertyArea");
    if (pa) pa.style.display = active === "property" ? "" : "none";
    var pp = $("propertyAreaPagination");
    if (pp && active !== "property") pp.style.display = "none";
    markActive(active);
  }

  var NAV_MAP = { property: "property", job: "job", marketplace: "marketplace", car: "car" };
  function markActive(cat) {
    Array.prototype.forEach.call(document.querySelectorAll(".hero-actions .hero-btn"), function (b) {
      var m = /openFinder\('(\w+)'\)/.exec(b.getAttribute("onclick") || "");
      if (!m) return;
      var on = NAV_MAP[m[1]] === cat;
      b.classList.toggle("eedb-nav-active", on);
    });
    var tf = $("typeFilter");
    if (tf) {
      var cur = tf.value;
      var ok = (cat === "property") ? (cur === "property" || cur === "rent" || cur === "sell") : cur === cat;
      if (!ok) tf.value = cat;
    }
  }

  async function show(cat, force) {
    var f = readControls();
    cat = cat || f.category;
    state.category = cat;
    var sig = sigOf(cat, f);
    if (state.sigs[cat] !== sig) { state.pages[cat] = 1; state.sigs[cat] = sig; } // filters changed -> back to page 1
    var page = Math.max(1, Math.min(MAX_PAGES, state.pages[cat] || 1));
    state.pages[cat] = page;
    setVisibility(cat);
    saveCtx();

    if (typeof db === "undefined" || !db) {
      var a = $(CATS[cat].area);
      if (a) a.innerHTML = '<div class="error-box">Supabase client is not ready. Please restart the app.</div>';
      return;
    }

    var my = ++state.token[cat];
    var key = cacheKey(cat, f, page);
    var cached = force ? null : cacheGet(key);
    var cachedShown = false;

    if (cached && cached.d && Array.isArray(cached.d.rows)) {
      cachedShown = true;
      state.totals[cat] = cached.d.total || 0;
      await drawRows(cat, cached.d.rows, cached.d.total || cached.d.rows.length, page); // instant
    } else {
      drawLoading(cat);
    }

    try {
      var fresh = await fetchPage(cat, f, page);
      if (my !== state.token[cat]) return; // a newer request replaced this one
      if (!fresh.rows.length && page > 1) { // that page no longer exists (listings were removed)
        state.pages[cat] = 1;
        return show(cat, true);
      }
      state.totals[cat] = fresh.total;
      var same = cachedShown && JSON.stringify(cached.d.rows) === JSON.stringify(fresh.rows) && cached.d.total === fresh.total;
      cacheSet(key, { rows: fresh.rows, total: fresh.total });
      if (!same) await drawRows(cat, fresh.rows, fresh.total, page); // refresh stale cache
    } catch (err) {
      if (my !== state.token[cat]) return;
      console.error("EEDB FEED ERROR (" + cat + "):", err);
      if (!cachedShown) drawError(cat, err, f, page); // if cached data is shown, keep it (offline fallback)
    }
  }

  function goToPage(cat, target) {
    var total = state.totals[cat] || 0;
    target = Math.max(1, Math.min(pagesFor(total), target));
    state.pages[cat] = target;
    show(cat).then(function () {
      var s = $(CATS[cat].section);
      var area = $(CATS[cat].area);
      var el = cat === "property" ? $("searchInput") : s;
      if (el && el.scrollIntoView) el.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  /* ---------- public API (replaces the old loaders) ---------- */
  var timer = null;
  function apply() {
    clearTimeout(timer);
    var typing = document.activeElement && document.activeElement.id === "searchInput";
    timer = setTimeout(function () { show(null); }, typing ? 350 : 60);
  }

  window.eedbFeed = {
    start: function () {
      state.started = true;
      var ctx = loadCtx();                                   // came BACK to this page: show the same list again
      if (ctx) return restore(ctx);
      var t = $("typeFilter"), uc = urlCategory();           // index.html?category=car : a detail page opened directly asks for its list
      if (uc) { if (t) t.value = uc; return show(uc); }
      if (t) t.value = "property";
      return show("property");
    },
    context: snapshot,
    show: show,
    apply: apply,
    openCategory: function (kind) {
      var t = $("typeFilter");
      var cat = NAV_MAP[kind] || "property";
      if (t) t.value = cat;
      return show(cat);
    },
    state: state, PAGE_SIZE: PAGE_SIZE, MAX_ITEMS: MAX_ITEMS
  };

  // old entry points now go through the feed (only the selected category is loaded)
  window.applyFilters = function () { if (state.started) apply(); };
  window.loadProperties = function () { return show("property"); };
  window.loadHomeJobs = function () { return show("job"); };
  window.loadHomeMarketplace = function () { return show("marketplace"); };
  window.loadHomeCars = function () { return show("car"); };
  window.eedbRenderPaged = function () { /* replaced by eedbFeed */ };
  window.openFinder = function (kind) {
    var p = window.eedbFeed.openCategory(kind);
    var cat = NAV_MAP[kind] || "property";
    var t = cat === "property" ? $("propertiesSection") : $(CATS[cat].section);
    var target = $(CATS[cat].area);
    Promise.resolve(p).then(function () {
      var el = cat === "property" ? $("searchInput") : t;
      if (el && el.scrollIntoView) el.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  };

  // quick-action cards (#jobsSection etc.) must switch category, not jump to a hidden section
  document.addEventListener("click", function (e) {
    var a = e.target.closest && e.target.closest(".quick-action-card");
    if (!a) return;
    var h = a.getAttribute("href") || "";
    var map = { "#propertiesSection": "property", "#jobsSection": "job", "#marketplaceSection": "marketplace", "#carsSection": "car" };
    if (map[h]) { e.preventDefault(); window.openFinder(map[h]); }
  });

  // style for the active top button
  var st = document.createElement("style");
  st.textContent = ".hero-btn.eedb-nav-active{background:#fff!important;color:#0d47a1!important;box-shadow:0 0 0 3px rgba(255,255,255,.55)}" +
    ".eedb-pagination button:disabled{cursor:not-allowed}";
  document.head.appendChild(st);
})();
