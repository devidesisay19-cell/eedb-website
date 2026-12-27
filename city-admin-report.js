/* Daily report per City Admin (name, city, posted / rented / sold / completed per category).
   Used by the Super Admin Reports page and the Investor dashboard.  Needs SQL 23. */
(function () {
  function esc(v){ return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
  var n = function (v) { return Number(v) || 0; };
  var ROWS = [
    ['🏠 Property',    'prop_posted', 'prop_rented', 'prop_sold', null],
    ['🚗 Car',         'car_posted',  'car_rented',  'car_sold',  null],
    ['💼 Job',         'job_posted',  null,          null,        'job_completed'],
    ['🛒 Marketplace', 'mkt_posted',  'mkt_rented',  'mkt_sold',  null]
  ];
  var dash = '<span style="color:#cbd5e1">–</span>';
  function cell(r, k) { return k ? '<b>' + n(r[k]) + '</b>' : dash; }

  window.eedbCityAdminReport = async function (client, date, mount) {
    if (!mount) return;
    mount.innerHTML = '<div style="padding:14px;color:#64748b">Loading city admins…</div>';
    var res = await client.rpc('eedb_city_admin_daily', { report_date: date });
    if (res.error) {
      mount.innerHTML = '<div style="padding:14px;color:#b42318">' + esc(res.error.message) + ' (run database/23_featured_and_admin_report.sql)</div>';
      return;
    }
    var rows = res.data || [];
    var sumOf = function (r) { return ROWS.reduce(function (t, x) { return t + n(r[x[1]]) + (x[2] ? n(r[x[2]]) : 0) + (x[3] ? n(r[x[3]]) : 0) + (x[4] ? n(r[x[4]]) : 0); }, 0); };
    rows.sort(function (a, b) { return sumOf(b) - sumOf(a) || String(a.admin_name).localeCompare(String(b.admin_name)); });
    var html = '<div style="margin:18px 0 10px"><h3 style="font-size:17px;font-weight:800;margin:0">City admins · ' + esc(date) + '</h3>' +
      '<div style="font-size:12px;color:#64748b;margin-top:2px">Posted by the admin, and sold / rented / completed by the admin on this day.</div></div>';
    if (!rows.length) {
      mount.innerHTML = html + '<div style="padding:14px;color:#64748b">No city admin found.</div>';
      return;
    }
    html += rows.map(function (r) {
      var total = sumOf(r);
      return '<div style="background:#fff;border:1px solid #e2e8f0;border-radius:18px;padding:14px;margin-bottom:12px;box-shadow:0 6px 20px rgba(15,23,42,.05)">' +
        '<div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start">' +
          '<div><div style="font-weight:800;font-size:15px">' + esc(r.admin_name || 'City Admin') + '</div>' +
          '<div style="font-size:12px;color:#64748b">📍 ' + esc(r.city_names || 'No city assigned') + (r.admin_phone ? ' · ' + esc(r.admin_phone) : '') + '</div></div>' +
          '<span style="background:' + (total ? '#ecfdf5' : '#f1f5f9') + ';color:' + (total ? '#0f766e' : '#94a3b8') + ';border-radius:999px;padding:4px 10px;font-size:11px;font-weight:800;white-space:nowrap">' + (total ? total + ' actions' : 'no activity') + '</span></div>' +
        '<div style="overflow-x:auto;margin-top:10px"><table style="width:100%;border-collapse:collapse;font-size:12.5px;min-width:300px">' +
          '<tr style="color:#64748b;font-size:11px"><th style="text-align:left;padding:6px 4px">Category</th><th>Posted</th><th>Rented</th><th>Sold</th><th>Completed</th></tr>' +
          ROWS.map(function (x) {
            return '<tr><td style="padding:8px 4px;border-top:1px solid #edf2f7;font-weight:700;white-space:nowrap">' + x[0] + '</td>' +
              ['1', '2', '3', '4'].map(function (i) { return '<td style="padding:8px 4px;border-top:1px solid #edf2f7;text-align:center">' + cell(r, x[i]) + '</td>'; }).join('') + '</tr>';
          }).join('') +
        '</table></div></div>';
    }).join('');
    mount.innerHTML = html;
  };
})();
