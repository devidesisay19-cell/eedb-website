/* EEDB environment identifier — preview vs production adda baasuu.
   Preview host (*.pages.dev preview subdomain) irratti qofa:
     - gubbaa banner diimaa "⚠ PREVIEW — 7.4.9 test" mul'ata
     - document.title duratti "[PREVIEW] " dabalamu
     - console keessatti warning
   Production (custom domain) fi Android app (appassets) irratti: homaa hin godhu.
   Functionality hin jijjiiramu — kan mul'atu qofa dha. */
(function () {
  "use strict";
  try {
    var host = String(window.location.hostname || "").toLowerCase();
    var isPreview =
      host.indexOf("preview-7-4-9") !== -1 ||
      host.indexOf(".pages.dev") !== -1 && host.indexOf("easternethiopindigitalbroker") === -1 && host.indexOf("eastern-ethiopia-digital-broker.pages.dev") !== 0 ||
      (host.indexOf("pages.dev") !== -1 && host !== "easternethiopindigitalbroker.pages.dev" && host !== "eastern-ethiopia-digital-broker.pages.dev");
    // Production hosts — never show banner
    var isProd =
      host === "easternethiopiandigitalbroker.com" ||
      host === "appassets.androidplatform.net" ||
      host === "easternethiopindigitalbroker.pages.dev" ||
      host === "eastern-ethiopia-digital-broker.pages.dev" ||
      host === "localhost" || host === "127.0.0.1";
    window.EEDB_ENV = isProd ? "production" : (isPreview ? "preview" : "production");
    if (window.EEDB_ENV !== "preview") return;
    if (!document.title || document.title.indexOf("[PREVIEW]") !== 0) {
      document.title = "[PREVIEW] " + document.title;
    }
    function showBanner() {
      if (document.getElementById("eedb-preview-banner")) return;
      var bar = document.createElement("div");
      bar.id = "eedb-preview-banner";
      bar.setAttribute("role", "status");
      bar.style.cssText = "position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#b91c1c;color:#fff;font:700 13px/1.4 system-ui,sans-serif;text-align:center;padding:8px 12px;box-shadow:0 2px 8px rgba(0,0,0,.35)";
      bar.textContent = "⚠ PREVIEW — EEDB 7.4.9 test (production miti) • " + host;
      document.body.insertBefore(bar, document.body.firstChild);
      document.body.style.paddingTop = "36px";
    }
    if (document.body) showBanner();
    else document.addEventListener("DOMContentLoaded", showBanner);
    try { console.warn("[EEDB PREVIEW] " + host + " — production miti, test environment"); } catch (e) {}
  } catch (e) {}
})();
