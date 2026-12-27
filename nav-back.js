/* EEDB back navigation for the detail pages (property / job / car & marketplace).

   Rule: "Back" must return to the page the user really came from, so the list they were looking at
   (category, city, search, price filters, page number, scroll position) is restored by index.html
   (feed.js keeps that state in the history entry of the list page).

     eedbCameFromApp()      true when the previous history entry belongs to this site/app (same origin)
     eedbGoBack(fallback)   history.back() when there is such an entry; otherwise (page opened directly,
                            from a shared link, from a notification ...) it REPLACES this page with `fallback`.
                            replace = no new history entry, so Back can never ping-pong between two pages.

   Never redirects to a hard-coded category when a real previous page exists. */
(function () {
  window.eedbCameFromApp = function () {
    try {
      if (history.length <= 1) return false;
      var ref = document.referrer;
      if (!ref) return false;
      return new URL(ref).origin === location.origin;
    } catch (e) { return false; }
  };
  window.eedbGoBack = function (fallback) {
    if (window.eedbCameFromApp()) { history.back(); return; }
    location.replace(fallback || "index.html");
  };
})();
