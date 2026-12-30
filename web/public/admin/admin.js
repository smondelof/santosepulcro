'use strict';
// Panel de administración: procesiones, recorrido y horario, avisos y estado del emisor.
(() => {
  const API = new URL('../api/', document.baseURI).href;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
  };
  let token = store.get('ss-admin') || '';
  let index = { list: [] };
  let pid = null, meta = null;

  function toast(msg, bad = false) {
    const t = $('toast');
    t.textContent = msg; t.className = 'toast' + (bad ? ' bad' : ''); t.hidden = false;
    clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 3000);
  }

  async function api(method, path, body) {
    const r = await fetch(API + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
    const data = await r.json().catch(() => ({}));
    if (r.status === 401) { logout(); throw new Error('Clave incorrecta'); }
    if (!r.ok) throw new Error(data.error || `Error ${r.status}`);
    return data;
  }
  const run = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };

  // ---------- acceso ----------
  $('loginf').onsubmit = run(async (e) => {
    e.preventDefault();
    token = $('tok').value.trim();
    try { await api('GET', 'admin-check'); } catch (err) { $('loginerr').textContent = 'Clave incorrecta.'; throw err; }
    store.set('ss-admin', token);
    start();
  });
  function logout() {
    token = ''; store.set('ss-admin', null);
    $('app').hidden = true; $('logout').hidden = true; $('login').hidden = false;
  }
  $('logout').onclick = logout;

  // ---------- procesiones ----------
  const STATUS = { scheduled: 'Programada', live: 'En directo', paused: 'Detenida', finished: 'Finalizada', cancelled: 'Suspendida' };
  async function loadIndex() {
    index = await api('GET', 'processions');
    $('plist').innerHTML = index.list.length ? index.list.map((p) => `
      <button class="pitem${p.id === pid ? ' on' : ''}" data-id="${esc(p.id)}">
        <span class="n">${esc(p.name)}</span>
        ${p.hidden ? '<span class="badge">Oculta</span>' : '<span class="badge act">En la web</span>'}
        <span class="badge${p.status === 'live' ? ' live' : ''}">${STATUS[p.status] || p.status}</span>
      </button>`).join('') : '<p class="hint">Todavía no hay procesiones. Crea la primera con «+ Nueva».</p>';
    $('plist').querySelectorAll('.pitem').forEach((b) => (b.onclick = run(() => select(b.dataset.id))));
  }
  $('newp').onclick = () => { $('newpf').hidden = !$('newpf').hidden; $('np-name').focus(); };
  $('np-name').oninput = () => {
    $('np-id').value = $('np-name').value.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  };
  $('newpf').onsubmit = run(async (e) => {
    e.preventDefault();
    const id = $('np-id').value.trim();
    await api('PUT', `p/${id}/meta`, { name: $('np-name').value.trim(), status: 'scheduled' });
    $('newpf').reset(); $('newpf').hidden = true;
    await loadIndex(); await select(id);
    toast('Procesión creada');
  });

  $('import-ss').onclick = run(async () => {
    const data = await (await fetch('../data/semana-santa.json', { cache: 'no-store' })).json();
    if (!confirm(`Se cargarán ${data.procesiones.length} procesiones (${data.procesiones.map((p) => p.meta.name).join(', ')}). Si ya existen, se sobrescriben sus datos y recorrido. ¿Continuar?`)) return;
    for (const p of data.procesiones) {
      await api('PUT', `p/${p.id}/meta`, p.meta);
      await api('PUT', `p/${p.id}/route`, p.route);
    }
    dirty = false;
    await loadIndex(); await select(data.procesiones[0].id);
    toast('Recorridos de Semana Santa cargados');
  });

  async function select(id) {
    if (dirty && !confirm('Hay cambios del recorrido sin guardar. ¿Descartarlos?')) return;
    pid = id;
    store.set('ss-admin-p', id);
    const [state, route, notify] = await Promise.all([api('GET', `p/${id}/state`), api('GET', `p/${id}/route`), api('GET', `p/${id}/notify`).catch(() => null)]);
    meta = state.meta;
    fillMeta();
    loadRoute(route);
    renderNotices(state.notices);
    fillNotify(notify);
    renderEmitter(state);
    if (!$('t-fotos').hidden) loadPhotos();
    $('editor').hidden = false;
    $('plist').querySelectorAll('.pitem').forEach((b) => b.classList.toggle('on', b.dataset.id === id));
    $('m-view').href = `../?p=${encodeURIComponent(id)}`;
  }

  // ---------- pestañas ----------
  document.querySelectorAll('.tabs button').forEach((b) => (b.onclick = () => {
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
    document.querySelectorAll('.tab').forEach((t) => (t.hidden = t.id !== b.dataset.tab));
    if (b.dataset.tab === 't-fotos') loadPhotos();
    if (b.dataset.tab === 't-ruta') setTimeout(() => { map.invalidateSize(); fitRoute(); }, 50);
  }));

  // ---------- datos y estado ----------
  const toLocalInput = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  };
  let status = 'scheduled';
  function fillMeta() {
    $('m-name').value = meta.name;
    $('m-start').value = toLocalInput(meta.startsAt);
    $('m-desc').value = meta.description || '';
    status = meta.status;
    paintStatus();
    $('m-visible').checked = !meta.hidden;
  }
  function paintStatus() { document.querySelectorAll('#m-status button').forEach((b) => b.classList.toggle('on', b.dataset.s === status)); }
  document.querySelectorAll('#m-status button').forEach((b) => (b.onclick = () => { status = b.dataset.s; paintStatus(); }));
  $('m-save').onclick = run(async () => {
    const start = $('m-start').value;
    meta = await api('PUT', `p/${pid}/meta`, { name: $('m-name').value.trim(), startsAt: start ? new Date(start).toISOString() : null, description: $('m-desc').value.trim() || null, status, hidden: !$('m-visible').checked });
    await loadIndex();
    toast('Datos guardados');
  });

  // ---------- recorrido ----------
  const map = L.map('rmap').setView([42.0096, -4.5288], 15);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);
  const line = L.polyline([], { color: '#8f1d24', weight: 5 }).addTo(map);
  const vtxLayer = L.layerGroup().addTo(map);
  const wpLayer = L.layerGroup().addTo(map);
  let path = [], wps = [], mode = 'path', dirty = false;

  function setDirty(v) { dirty = v; $('r-dirty').hidden = !v; }
  window.addEventListener('beforeunload', (e) => { if (dirty) { e.preventDefault(); e.returnValue = ''; } });

  const R = 6371008.8, rad = (d) => (d * Math.PI) / 180;
  const dist = (a, b) => 2 * R * Math.asin(Math.min(1, Math.sqrt(Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2)));
  // Posición de cada punto a lo largo del trazado, en orden de marcha (igual que el servidor):
  // en un recorrido circular, la llegada queda al final y no junto a la salida.
  function alongsInOrder(list) {
    let prev = 0;
    return list.map((p) => {
      const kx = Math.cos(rad(p.lat)), cands = [];
      let acc = 0;
      for (let i = 0; i < path.length - 1; i++) {
        const a = path[i], b = path[i + 1], seg = dist(a, b);
        const ax = (a.lon - p.lon) * kx, ay = a.lat - p.lat, dx = (b.lon - a.lon) * kx, dy = b.lat - a.lat;
        const l2 = dx * dx + dy * dy, t = l2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0;
        cands.push({ a: acc + t * seg, off: Math.hypot(ax + t * dx, ay + t * dy) * 111195 });
        acc += seg;
      }
      if (!cands.length) return 0;
      const g = Math.min(...cands.map((c) => c.off));
      const near = cands.filter((c) => c.off <= g + 25), ahead = near.filter((c) => c.a >= prev - 5);
      const pick = ahead.length ? ahead.reduce((x, y) => (y.a < x.a ? y : x)) : near.reduce((x, y) => (y.off < x.off ? y : x));
      prev = Math.max(prev, pick.a);
      return pick.a;
    });
  }

  function loadRoute(r) {
    path = r.path.map((p) => ({ lat: p.lat, lon: p.lon }));
    wps = r.waypoints.map((w) => ({ name: w.name, lat: w.lat, lon: w.lon, id: w.id, time: w.scheduled ? toLocalInput(w.scheduled).slice(11) : '', poi: !!w.poi, info: w.info || '', img: w.img || '' }));
    setDirty(false);
    drawRoute(); drawWps(); fitRoute();
  }
  function fitRoute() {
    const pts = [...path, ...wps].map((p) => [p.lat, p.lon]);
    if (pts.length) map.fitBounds(L.latLngBounds(pts).pad(0.15), { maxZoom: 18 });
  }
  const vIcon = (first) => L.divIcon({ className: '', html: `<div class="vtx${first ? ' first' : ''}"></div>`, iconSize: [12, 12], iconAnchor: [6, 6] });
  function drawRoute() {
    line.setLatLngs(path.map((p) => [p.lat, p.lon]));
    vtxLayer.clearLayers();
    if (path.length <= 400) path.forEach((p, i) => {
      L.marker([p.lat, p.lon], { icon: vIcon(i === 0), draggable: true, title: i === 0 ? 'Salida' : `Punto ${i + 1}` })
        .on('drag', (e) => { const ll = e.target.getLatLng(); path[i] = { lat: ll.lat, lon: ll.lng }; line.setLatLngs(path.map((q) => [q.lat, q.lon])); })
        .on('dragend', () => { setDirty(true); updateLen(); })
        .addTo(vtxLayer);
    });
    updateLen();
  }
  function updateLen() {
    let m = 0;
    for (let i = 1; i < path.length; i++) m += dist(path[i - 1], path[i]);
    $('r-len').textContent = path.length > 1 ? `Trazado: ${path.length} puntos · ${(m / 1000).toFixed(2).replace('.', ',')} km` : 'Sin trazado todavía.';
  }
  function drawWps() {
    drawWpMarkers();
    drawWpTable();
  }
  function drawWpMarkers() {
    wpLayer.clearLayers();
    wps.forEach((w, i) => {
      L.marker([w.lat, w.lon], { draggable: true, icon: L.divIcon({ className: '', html: '<div class="wpm"></div>', iconSize: [16, 16], iconAnchor: [8, 8] }) })
        .bindTooltip(esc(w.name), { permanent: false, direction: 'top' })
        .on('dragend', (e) => { const ll = e.target.getLatLng(); w.lat = ll.lat; w.lon = ll.lng; setDirty(true); })
        .addTo(wpLayer);
    });
  }
  function drawWpTable() {
    $('wpl').innerHTML = wps.map((w, i) => `
      <tr data-i="${i}">
        <td><input class="wn" value="${esc(w.name)}" maxlength="120"></td>
        <td><input class="wt" type="time" value="${esc(w.time)}"></td>
        <td><input class="wp" type="checkbox" title="Punto de interés"${w.poi ? ' checked' : ''}></td>
        <td><textarea class="wi" rows="1" maxlength="2000" placeholder="Información (puntos de interés)">${esc(w.info)}</textarea></td>
        <td><button class="x" title="Quitar">×</button></td>
      </tr>`).join('') || '<tr><td colspan="5" class="hint">Elige «📍 Puntos» y toca el mapa para añadir calles, iglesias o tribunas.</td></tr>';
    $('wpl').querySelectorAll('tr[data-i]').forEach((tr) => {
      const w = wps[+tr.dataset.i];
      tr.querySelector('.wn').oninput = (e) => { w.name = e.target.value; setDirty(true); };
      tr.querySelector('.wn').onchange = () => drawWpMarkers();
      tr.querySelector('.wt').oninput = (e) => { w.time = e.target.value; setDirty(true); };
      tr.querySelector('.wp').onchange = (e) => { w.poi = e.target.checked; setDirty(true); drawWpMarkers(); };
      tr.querySelector('.wi').oninput = (e) => { w.info = e.target.value; setDirty(true); };
      tr.querySelector('.x').onclick = () => { wps.splice(+tr.dataset.i, 1); setDirty(true); drawWps(); };
    });
  }

  const HINTS = {
    path: 'Toca el mapa, en orden de marcha, para dibujar el trazado por las calles. Arrastra un punto para corregirlo.',
    wp: 'Toca el mapa donde quieras un punto destacado y ponle nombre y hora en la tabla.',
    none: 'Modo de solo mirar: el mapa no añade puntos al tocarlo.',
  };
  document.querySelectorAll('#mode button').forEach((b) => (b.onclick = () => {
    mode = b.dataset.m;
    document.querySelectorAll('#mode button').forEach((x) => x.classList.toggle('on', x === b));
    $('r-hint').textContent = HINTS[mode];
  }));
  map.on('click', (e) => {
    const p = { lat: +e.latlng.lat.toFixed(6), lon: +e.latlng.lng.toFixed(6) };
    if (mode === 'path') { path.push(p); setDirty(true); drawRoute(); }
    else if (mode === 'wp') {
      wps.push({ ...p, name: `Punto ${wps.length + 1}`, time: '' });
      setDirty(true); drawWps();
      const inputs = $('wpl').querySelectorAll('.wn');
      inputs[inputs.length - 1]?.select();
    }
  });
  $('r-undo').onclick = () => { if (path.length) { path.pop(); setDirty(true); drawRoute(); } };
  $('r-clear').onclick = () => { if (path.length && confirm('¿Borrar todo el trazado?')) { path = []; setDirty(true); drawRoute(); } };

  $('r-file').onchange = run(async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const txt = await f.text();
    let pts = [], newWps = [];
    if (/\.gpx$/i.test(f.name) || txt.trim().startsWith('<')) {
      const doc = new DOMParser().parseFromString(txt, 'application/xml');
      pts = [...doc.querySelectorAll('trkpt, rtept')].map((n) => ({ lat: +n.getAttribute('lat'), lon: +n.getAttribute('lon') }));
      newWps = [...doc.querySelectorAll('wpt')].map((n, i) => ({ lat: +n.getAttribute('lat'), lon: +n.getAttribute('lon'), name: n.querySelector('name')?.textContent || `Punto ${i + 1}`, time: '' }));
    } else {
      const gj = JSON.parse(txt);
      const feats = gj.type === 'FeatureCollection' ? gj.features : [gj.type === 'Feature' ? gj : { geometry: gj, properties: {} }];
      for (const ft of feats) {
        const g = ft.geometry || {};
        if (g.type === 'LineString') pts.push(...g.coordinates.map(([lon, lat]) => ({ lat, lon })));
        if (g.type === 'MultiLineString') g.coordinates.forEach((l) => pts.push(...l.map(([lon, lat]) => ({ lat, lon }))));
        if (g.type === 'Point') newWps.push({ lat: g.coordinates[1], lon: g.coordinates[0], name: ft.properties?.name || `Punto ${newWps.length + 1}`, time: '' });
      }
    }
    pts = pts.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon));
    if (pts.length < 2 && !newWps.length) throw new Error('No se han encontrado puntos en el archivo');
    if (pts.length >= 2) path = pts;
    wps.push(...newWps);
    setDirty(true); drawRoute(); drawWps(); fitRoute();
    toast(`Importados ${pts.length} puntos de trazado y ${newWps.length} destacados`);
    e.target.value = '';
  });

  /** Convierte "HH:MM" en fecha ISO usando el día de la salida (pasada la medianoche, día siguiente). */
  function timeToIso(t) {
    if (!t) return undefined;
    const startIn = $('m-start').value || toLocalInput(meta.startsAt);
    const day = startIn ? startIn.slice(0, 10) : toLocalInput(new Date().toISOString()).slice(0, 10);
    let d = new Date(`${day}T${t}`);
    if (startIn && d.getTime() < new Date(startIn).getTime() - 3 * 3600_000) d = new Date(d.getTime() + 86400_000);
    return d.toISOString();
  }

  $('r-save').onclick = run(async () => {
    if (path.length < 2) throw new Error('El trazado necesita al menos dos puntos');
    const al = alongsInOrder(wps);
    const sorted = wps.map((w, i) => ({ w, a: al[i] })).sort((x, y) => x.a - y.a).map((x) => x.w);
    const body = {
      path,
      waypoints: sorted.map((w, i) => ({ id: w.id || `wp${i + 1}`, name: w.name.trim() || `Punto ${i + 1}`, lat: w.lat, lon: w.lon, scheduled: timeToIso(w.time),
        ...(w.poi ? { poi: true } : {}), ...((w.info || '').trim() ? { info: w.info.trim() } : {}), ...(w.img ? { img: w.img } : {}) })),
    };
    await api('PUT', `p/${pid}/route`, body);
    wps = sorted;
    setDirty(false); drawWps();
    toast('Recorrido guardado');
  });

  // ---------- avisos ----------
  function renderNotices(list) {
    const fmt = (t) => new Date(t).toLocaleString('es-ES', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    $('nl').innerHTML = list.map((n) => `<li class="${n.level}"><span>${esc(n.text)}<small>${fmt(n.createdAt)}${n.level === 'warning' ? ' · importante' : ''}</small></span><button class="ghost" data-id="${esc(n.id)}">Quitar</button></li>`).join('')
      || '<li class="hint" style="border:0;background:none">No hay avisos publicados.</li>';
    $('nl').querySelectorAll('button[data-id]').forEach((b) => (b.onclick = run(async () => {
      await api('DELETE', `p/${pid}/notices/${b.dataset.id}`);
      renderNotices((await api('GET', `p/${pid}/state`)).notices);
      toast('Aviso retirado');
    })));
  }
  $('nf').onsubmit = run(async (e) => {
    e.preventDefault();
    await api('POST', `p/${pid}/notices`, { text: $('n-text').value.trim(), level: $('n-level').value });
    $('n-text').value = '';
    renderNotices((await api('GET', `p/${pid}/state`)).notices);
    toast('Aviso publicado');
  });

  // ---------- notificaciones automáticas ----------
  function fillNotify(c) {
    $('ntf').hidden = !c; // el servidor de Deno no las tiene
    if (!c) return;
    $('nt-count').textContent = c.followers;
    $('nt-start').value = c.beforeStart.join(', ');
    $('nt-every').value = c.everyMin;
    $('nt-points').value = c.points;
    $('nt-lead').value = c.pointsLeadMin;
    $('nt-leadl').hidden = c.points === 'none';
    $('nt-status').checked = c.statusChanges;
  }
  $('nt-points').onchange = () => { $('nt-leadl').hidden = $('nt-points').value === 'none'; };
  $('ntf').onsubmit = run(async (e) => {
    e.preventDefault();
    fillNotify(await api('PUT', `p/${pid}/notify`, {
      beforeStart: $('nt-start').value.split(/[\s,;]+/).filter(Boolean).map(Number),
      everyMin: +$('nt-every').value, points: $('nt-points').value, pointsLeadMin: +$('nt-lead').value, statusChanges: $('nt-status').checked,
    }));
    toast('Notificaciones guardadas');
  });

  // ---------- fotos ----------
  const loadPhotos = run(async () => {
    const id = pid;
    $('phl').innerHTML = '';
    const list = await api('GET', `p/${id}/photos`);
    if (id !== pid) return;
    const fmt = (t) => new Date(t).toLocaleString('es-ES', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    $('phl').innerHTML = list.map((p) => {
      const url = `${API}p/${id}/photos/${encodeURIComponent(p.id)}`;
      return `<figure><a href="${esc(url)}" target="_blank"><img src="${esc(url)}?thumb=1" alt="" loading="lazy"></a><figcaption>${fmt(p.ts)}</figcaption><button class="ghost" data-id="${esc(p.id)}">Quitar</button></figure>`;
    }).join('') || '<p class="hint">Todavía no hay fotos.</p>';
    $('phl').querySelectorAll('button[data-id]').forEach((b) => (b.onclick = run(async () => {
      if (!confirm('¿Quitar esta foto? Se borra del servidor.')) return;
      await api('DELETE', `p/${id}/photos/${b.dataset.id}`);
      toast('Foto quitada');
      loadPhotos();
    })));
  });

  // ---------- emisor ----------
  function renderEmitter(s) {
    const p = s.position;
    const ago = p ? Math.round((Date.now() - p.ts) / 1000) : null;
    const agoTxt = ago === null ? '—' : ago < 90 ? `hace ${ago} s` : `hace ${Math.round(ago / 60)} min`;
    const pr = s.progress;
    $('em').innerHTML = `
      <div><small>Señal</small><b style="color:${!p ? 'inherit' : s.stale ? '#b3261e' : '#2e7d4f'}">${!p ? 'Sin datos' : s.stale ? 'Perdida' : 'Recibiendo'}</b></div>
      <div><small>Última posición</small><b>${agoTxt}</b></div>
      <div><small>Precisión GPS</small><b>${p?.acc != null ? `${Math.round(p.acc)} m` : '—'}</b></div>
      <div><small>Batería del emisor</small><b>${p?.battery != null ? `${Math.round(p.battery)} %` : '—'}</b></div>
      <div><small>Recorrido hecho</small><b>${pr?.total ? `${Math.round((pr.along / pr.total) * 100)} %` : '—'}</b></div>
      <div><small>Fuera del trazado</small><b>${pr && p ? `${pr.offRoute} m` : '—'}</b></div>`;
  }
  setInterval(() => {
    if (!pid || $('t-emisor').hidden || document.hidden) return;
    api('GET', `p/${pid}/state`).then(renderEmitter).catch(() => {});
  }, 10000);
  $('e-reset').onclick = run(async () => {
    if (!confirm('¿Borrar todo el rastro GPS de esta procesión?')) return;
    await api('POST', `p/${pid}/reset`, {});
    renderEmitter(await api('GET', `p/${pid}/state`));
    toast('Rastro borrado');
  });

  // ---------- arranque ----------
  async function start() {
    $('login').hidden = true; $('app').hidden = false; $('logout').hidden = false;
    await loadIndex();
    const last = store.get('ss-admin-p');
    const first = index.list.find((p) => p.id === last) || index.list[0];
    if (first) await select(first.id);
  }
  if (token) api('GET', 'admin-check').then(start).catch(() => logout());
})();
