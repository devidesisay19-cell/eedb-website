/* Profile photo for Admin / City Admin: small square JPEG saved in profiles.avatar_url */
(function () {
  var cur = { id: null, name: '', role: '', url: '' };
  var input;

  function paint() {
    var els = document.querySelectorAll('#avatar, #eedbBigAvatar');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var cam = el.querySelector('.cam');
      el.style.backgroundImage = cur.url ? 'url("' + cur.url.replace(/"/g, '%22') + '")' : '';
      el.classList.toggle('has-photo', !!cur.url);
      if (!cam) {
        cam = document.createElement('span');
        cam.className = 'cam';
        cam.textContent = '\uD83D\uDCF7';
        el.appendChild(cam);
      }
    }
  }

  function pick(e) {
    if (e) e.stopPropagation();
    if (!input) {
      input = document.createElement('input');
      input.type = 'file';
      input.accept = 'image/*';
      input.style.display = 'none';
      input.onchange = upload;
      document.body.appendChild(input);
    }
    input.click();
  }

  function toCanvas(file, size) {
    return new Promise(function (res, rej) {
      var img = new Image(), u = URL.createObjectURL(file);
      img.onload = function () {
        URL.revokeObjectURL(u);
        var s = Math.min(img.width, img.height), c = document.createElement('canvas');
        c.width = c.height = size;
        c.getContext('2d').drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, size, size);
        res(c);
      };
      img.onerror = function () { rej(new Error('Could not read this image')); };
      img.src = u;
    });
  }

  async function upload() {
    var f = input.files && input.files[0];
    input.value = '';
    if (!f || !cur.id) return;
    try {
      var c = await toCanvas(f, 240);
      var url = c.toDataURL('image/jpeg', 0.82);
      var r = await EEDB.client.from('profiles').update({ avatar_url: url }).eq('id', cur.id);
      if (r.error) throw r.error;
      cur.url = url;
      paint();
      if (window.EEDB && EEDB.toast) EEDB.toast('Profile photo updated');
    } catch (e) {
      alert((e && e.message) || 'Could not save the photo');
    }
  }

  function ensureCard() {
    var home = document.getElementById('home');
    if (!home || document.getElementById('eedbProfile')) return;
    var d = document.createElement('div');
    d.id = 'eedbProfile';
    d.className = 'eedb-profile';
    d.innerHTML = '<div class="big" id="eedbBigAvatar" title="Change photo"></div><div><b id="eedbProfName"></b><small>Eastern Ethiopia Digital Broker</small><span class="role" id="eedbProfRole"></span><div class="hint2">Tap the photo to change it</div></div>';
    home.insertBefore(d, home.firstChild);
    document.getElementById('eedbBigAvatar').onclick = pick;
  }

  window.eedbAdminAvatar = function (profile, user) {
    if (!profile || !user) return;
    cur.id = user.id;
    cur.name = profile.full_name || user.email || 'Admin';
    cur.role = String(profile.role || '').replace(/_/g, ' ').toUpperCase();
    cur.url = profile.avatar_url || '';
    ensureCard();
    var big = document.getElementById('eedbBigAvatar');
    if (big) { big.textContent = cur.name.slice(0, 1).toUpperCase(); }
    var n = document.getElementById('eedbProfName'); if (n) n.textContent = cur.name;
    var r = document.getElementById('eedbProfRole'); if (r) r.textContent = cur.role;
    var av = document.getElementById('avatar');
    if (av) { av.textContent = cur.name.slice(0, 1).toUpperCase(); av.onclick = pick; }
    paint();
  };
})();
