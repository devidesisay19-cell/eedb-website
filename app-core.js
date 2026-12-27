/* Eastern Ethiopia Digital Broker - shared core helpers */
const EEDB = (() => {
  const URL = "https://ubkfrpkapqnlaiscrxim.supabase.co";
  const KEY = "sb_publishable_5EokG_AyxU4BvcMiq1zyqg_B-NIMoeE";
  const client = window.supabase.createClient(URL, KEY);
  const esc = (v='') => String(v).replace(/[&<>'"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));
  const fmtMoney = n => Number(n||0).toLocaleString('en-US',{maximumFractionDigits:2}) + ' ETB';
  const normalizeRole = r => String(r||'').trim().toLowerCase();
  const normalizeListingType = v => { const x=String(v||'').trim().toLowerCase(); return x==='sale'?'sell':x; };
  const isFeaturedNow = p => Boolean(p && p.is_featured && (!p.featured_until || new Date(p.featured_until).getTime() > Date.now()));
  const isPublicLocationTree = (rows) => { const map=new Map(rows.map(x=>[x.id,x])); const memo=new Map(); const ok=id=>{ if(!id)return true; if(memo.has(id))return memo.get(id); const x=map.get(id); if(!x || x.is_active!==true){memo.set(id,false);return false;} const good=x.type==='region' ? true : ok(x.parent_id); memo.set(id,good); return good; }; return rows.filter(x=>ok(x.id)); };

  const isAdminRole = r => ['super_admin','admin','city_admin'].includes(normalizeRole(r));
  const toast = (msg,type='info') => { const box=document.getElementById('toast'); if(!box)return; box.textContent=msg; box.className='toast '+type+' show'; clearTimeout(window.__toast); window.__toast=setTimeout(()=>box.classList.remove('show'),3200); };
  const children = (locations,parentId,type) => locations.filter(x=>x.parent_id===parentId && x.type===type && x.is_active).sort((a,b)=>a.name.localeCompare(b.name));
  const path = (locations,id) => { const out=[]; let cur=locations.find(x=>x.id===id), guard=0; while(cur&&guard++<10){out.unshift(cur.name);cur=locations.find(x=>x.id===cur.parent_id)} return out; };
  async function sessionProfile(){ const {data:{user}}=await client.auth.getUser(); if(!user)return {user:null,profile:null}; const {data:profile,error}=await client.from('profiles').select('*').eq('id',user.id).maybeSingle(); if(error) throw error; return {user,profile}; }
  async function locations(){ const {data,error}=await client.from('locations').select('id,parent_id,name,type,is_active').eq('is_active',true).order('name'); if(error)throw error; return isPublicLocationTree(data||[]); }
  function cascade(locations, ids={}, els, onChange){
    const rows=Array.isArray(locations)?locations:[];
    const child=(parent,type)=>rows.filter(x=>x.parent_id===parent && x.type===type && x.is_active).sort((a,b)=>a.name.localeCompare(b.name));
    const fill=(el,list,label,disabled=false)=>{ if(!el)return; el.innerHTML=`<option value="">${esc(label)}</option>`+list.map(x=>`<option value="${esc(x.id)}">${esc(x.name)}</option>`).join(''); el.disabled=disabled; };
    const clear=(names)=>names.forEach(n=>fill(els[n],[],`Select ${n.charAt(0).toUpperCase()+n.slice(1)}`,true));
    const apply=(el,val)=>{ if(el && val){ const opt=[...el.options].find(o=>o.value===val); if(opt)el.value=val; } };
    const regions=rows.filter(x=>x.type==='region').sort((a,b)=>a.name.localeCompare(b.name));
    fill(els.region,regions,'Select Region',regions.length===0); apply(els.region,ids.region_id||ids.region);
    const refreshZones=()=>{ const r=els.region?.value||''; clear(['zone','city','woreda','area']); if(!r){onChange?.();return;} const zones=child(r,'zone'); const directCities=child(r,'city');
      if(zones.length){fill(els.zone,zones,'Select Zone',false);apply(els.zone,ids.zone_id||ids.zone);}
      else fill(els.zone,[], 'Not used for this location', true);
      const refreshCities=()=>{ const z=els.zone?.value||''; const cities=z?child(z,'city'):directCities; fill(els.city,cities,'Select City',cities.length===0); apply(els.city,ids.city_id||ids.city);
        const refreshWoredas=()=>{ const c=els.city?.value||''; const ws=child(c,'woreda'); fill(els.woreda,ws,'Select Woreda',ws.length===0); apply(els.woreda,ids.woreda_id||ids.woreda);
          const refreshAreas=()=>{ const w=els.woreda?.value||''; const c2=els.city?.value||''; const wa=w?child(w,'area'):[]; const ca=child(c2,'area'); const areas=wa.length?wa:ca; fill(els.area,areas,'Select Area',areas.length===0); apply(els.area,ids.area_id||ids.area); onChange?.(); };
          if(els.woreda) els.woreda.onchange=refreshAreas; refreshAreas();
        };
        if(els.city) els.city.onchange=refreshWoredas; refreshWoredas();
      };
      if(els.zone) els.zone.onchange=refreshCities; refreshCities();
    };
    if(els.region) els.region.onchange=()=>{ const keep={}; ids=keep; refreshZones(); };
    refreshZones();
  }
  function getSelectedIds(els){ return {region_id:els.region?.value||null,zone_id:els.zone?.value||null,city_id:els.city?.value||null,woreda_id:els.woreda?.value||null,area_id:els.area?.value||null}; }
  function locationText(locations, ids){ const last=ids.area_id||ids.woreda_id||ids.city_id||ids.zone_id||ids.region_id; return last?path(locations,last).join(' → '):''; }
  /* ---- Photo helpers (shared by admin + owner pages) ---- */
  const IMG_EXT = /\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i;
  const looksLikeImage = f => !!f && ((f.type && f.type.startsWith('image/')) || IMG_EXT.test(f.name || '') || !f.type);
  // ---- Smart photo compression (shared by admin, broker, owner pages) ----
  // Main photo: longest side <= maxSide (default 1280 px), encoded as JPEG and squeezed to <= targetKB (default 120 KB)
  // by binary-searching the JPEG quality (0.45 - 0.85); if even 0.45 is too big the picture is scaled down 15% at a time (min 640 px).
  // Thumbnail: longest side 480 px, <= 50 KB, same method (min 240 px). EXIF rotation is applied; transparent PNGs get a white background.
  async function decodeImage(file){
    const buffer = await file.arrayBuffer();
    if(!buffer || !buffer.byteLength) throw new Error('empty file');
    const src = new Blob([buffer], {type: file.type || 'image/jpeg'});
    let bmp = null;
    if(window.createImageBitmap){
      try{ bmp = await createImageBitmap(src, {imageOrientation:'from-image'}); }
      catch(_){ try{ bmp = await createImageBitmap(src); }catch(__){ bmp = null; } }
    }
    if(!bmp){
      bmp = await new Promise((res, rej) => { const u=window.URL.createObjectURL(src); const i=new Image(); i.onload=()=>{window.URL.revokeObjectURL(u);res(i)}; i.onerror=()=>{window.URL.revokeObjectURL(u);rej(new Error('cannot decode'))}; i.src=u; });
    }
    return bmp;
  }
  const toJpeg = (c, q) => new Promise(r => c.toBlob(r, 'image/jpeg', q));
  async function squeeze(bmp, maxSide, targetBytes, minSide){
    const w0 = bmp.width || bmp.naturalWidth, h0 = bmp.height || bmp.naturalHeight;
    let side = Math.min(maxSide, Math.max(w0, h0)), best = null;
    for(let round = 0; round < 8; round++){
      const k = Math.min(1, side / Math.max(w0, h0));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(w0 * k)); c.height = Math.max(1, Math.round(h0 * k));
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bmp, 0, 0, c.width, c.height);
      let lo = 0.45, hi = 0.85, fit = null;
      const top = await toJpeg(c, hi);
      if(!top) throw new Error('encode failed');
      if(top.size <= targetBytes) return top;
      const bottom = await toJpeg(c, lo);
      if(bottom && bottom.size <= targetBytes){
        fit = bottom;
        for(let i = 0; i < 5; i++){
          const mid = (lo + hi) / 2, b = await toJpeg(c, mid);
          if(b && b.size <= targetBytes){ fit = b; lo = mid; } else { hi = mid; }
        }
        return fit;
      }
      best = bottom || top;
      if(side <= minSide) break;
      side = Math.max(minSide, Math.round(side * 0.85));
    }
    return best;
  }
  const jpgName = (file, suffix) => (file.name || 'photo').replace(/\.[^.]+$/, '') + (suffix || '') + '.jpg';
  async function prepareImage(file, maxSide = 1280, targetKB = 120){
    const bmp = await decodeImage(file);
    try{
      const blob = await squeeze(bmp, maxSide, targetKB * 1024, 640);
      if(!blob) throw new Error('encode failed');
      return new File([blob], jpgName(file), {type:'image/jpeg'});
    } finally { if(bmp.close) bmp.close(); }
  }
  async function makeThumbnail(file, targetKB = 50){
    const bmp = await decodeImage(file);
    try{
      const blob = await squeeze(bmp, 480, targetKB * 1024, 240);
      if(!blob) throw new Error('encode failed');
      return new File([blob], jpgName(file, '.thumb'), {type:'image/jpeg'});
    } finally { if(bmp.close) bmp.close(); }
  }
  // Thumbnail lives next to the main photo: "<name>.jpg" -> "<name>.thumb.jpg"
  const thumbPath = p => String(p || '').replace(/\.[^./]+$/, '') + '.thumb.jpg';
  const thumbUrl = u => (typeof u === 'string' && /\/storage\/v1\/object\/public\//.test(u) && !/\.thumb\.jpg(\?|$)/.test(u)) ? u.replace(/\.[^./?]+(\?.*)?$/, '.thumb.jpg') : u;
  // Uploads the main photo and (best effort) its 50 KB thumbnail. Returns {path, thumbPath|null}. Throws only if the main upload fails.
  async function uploadPhoto(bucket, path, file, cacheControl = '31536000'){
    const up = await client.storage.from(bucket).upload(path, file, {contentType:'image/jpeg', cacheControl, upsert:false});
    if(up.error) throw up.error;
    let tp = null;
    try{
      const th = await makeThumbnail(file);
      const tPath = thumbPath(path);
      const tu = await client.storage.from(bucket).upload(tPath, th, {contentType:'image/jpeg', cacheControl, upsert:false});
      if(!tu.error) tp = tPath;
    }catch(_){ /* the card falls back to the main photo */ }
    return {path, thumbPath: tp};
  }
  // Phone helpers for detail pages
  const waNumber = phone => { let n=String(phone||'').trim().replace(/[^\d+]/g,''); if(n.startsWith('0')) n='251'+n.slice(1); if(n.startsWith('+')) n=n.slice(1); return n; };

  return {prepareImage,makeThumbnail,uploadPhoto,thumbPath,thumbUrl,looksLikeImage,waNumber,client,esc,fmtMoney,normalizeRole,normalizeListingType,isFeaturedNow,isAdminRole,toast,children,path,sessionProfile,locations,cascade,getSelectedIds,locationText};
})();
