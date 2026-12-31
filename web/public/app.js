'use strict';
// Web pública: muestra todas las procesiones en el mapa y permite seguir una en directo.
(() => {
  const API = new URL('api/', document.baseURI).href;
  const TZ = 'Europe/Madrid';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const hhmm = (ms) => new Date(ms).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', timeZone: TZ });
  const fmtDist = (m) => (m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1).replace('.', ',')} km`);
  const fmtMin = (ms) => {
    const m = Math.round(Math.abs(ms) / 60000);
    return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
  };

  // ---------- geometría (igual que en el servidor) ----------
  const R = 6371008.8, rad = (d) => (d * Math.PI) / 180;
  function dist(a, b) {
    const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function cumulative(path) {
    const c = [0];
    for (let i = 1; i < path.length; i++) c.push(c[i - 1] + dist(path[i - 1], path[i]));
    return c;
  }
  function project(p, path, cum) {
    const kx = R * Math.cos(rad(p.lat)) * (Math.PI / 180), ky = R * (Math.PI / 180);
    let best = { along: 0, offset: Infinity, lat: path[0].lat, lon: path[0].lon };
    for (let i = 0; i < path.length - 1; i++) {
      const a = path[i], b = path[i + 1];
      const ax = (a.lon - p.lon) * kx, ay = (a.lat - p.lat) * ky, dx = (b.lon - a.lon) * kx, dy = (b.lat - a.lat) * ky;
      const l2 = dx * dx + dy * dy;
      const t = l2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0;
      const off = Math.hypot(ax + t * dx, ay + t * dy);
      if (off < best.offset) best = { along: cum[i] + t * (cum[i + 1] - cum[i]), offset: off, lat: a.lat + t * (b.lat - a.lat), lon: a.lon + t * (b.lon - a.lon) };
    }
    return best;
  }
  /** Trozo del trazado entre 0 y `along` metros. */
  function slice(path, cum, along) {
    const out = [path[0]];
    for (let i = 1; i < path.length; i++) {
      if (cum[i] <= along) { out.push(path[i]); continue; }
      const t = (along - cum[i - 1]) / (cum[i] - cum[i - 1] || 1);
      out.push({ lat: path[i - 1].lat + t * (path[i].lat - path[i - 1].lat), lon: path[i - 1].lon + t * (path[i].lon - path[i - 1].lon) });
      break;
    }
    return out;
  }

  // ---------- estado ----------
  let pid = new URLSearchParams(location.search).get('p');
  let state = null, route = null, cum = null, me = null, follow = true;
  let pollTimer = null, currentWps = [];

  // ---------- mapa ----------
  const map = L.map('map', { zoomControl: false, attributionControl: true }).setView([42.0096, -4.5288], 15);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);
  // Tres capas: recorrido completo, avance teórico según horario y recorrido real del emisor.
  const routeLine = L.polyline([], { color: '#6b5a5e', weight: 8, opacity: 0.45 }).addTo(map);
  const planLine = L.polyline([], { color: '#d4ae5c', weight: 5, opacity: 0.95, dashArray: '10 8' }).addTo(map);
  const realLine = L.polyline([], { color: '#a3222a', weight: 5, opacity: 0.95 }).addTo(map);
  let planMarker = null, track = [];
  const wpLayer = L.layerGroup().addTo(map);
  const photoLayer = L.layerGroup().addTo(map);
  const pasoIcon = (lost, color) => L.divIcon({ className: '', html: `<div class="paso${lost ? ' lost' : ''}"${color && !lost ? ` style="background:${color}"` : ''}></div>`, iconSize: [26, 26], iconAnchor: [13, 13] });
  let pasoMarker = null, meMarker = null, meLine = null;
  map.on('dragstart', () => setFollow(false));

  /** Encuadra dejando libre la cabecera y la hoja inferior. */
  function fit(bounds) {
    const wide = innerWidth >= 820;
    const sheet = wide ? 0 : $('sheet').offsetHeight;
    map.fitBounds(bounds, { paddingTopLeft: [24, 90], paddingBottomRight: [wide ? 420 : 24, sheet + 24], maxZoom: 17 });
  }

  function setFollow(v) {
    follow = v;
    $('btn-follow').classList.toggle('on', v);
    if (v && state?.position) map.panTo([state.position.lat, state.position.lon]);
  }
  $('btn-follow').onclick = () => { if (pid) setFollow(true); else { ovFitted = false; renderOverview(); } };

  // ---------- datos ----------
  async function getJSON(path) {
    const r = await fetch(API + path, { cache: 'no-store' });
    if (!r.ok) throw new Error(`${r.status}`);
    return r.json();
  }

  async function loadRoute() {
    const id = pid;
    const r = await getJSON(`p/${id}/route`);
    const t = await getJSON(`p/${id}/track?step=10`).catch(() => []);
    if (id !== pid) return; // se ha elegido otra mientras cargaba
    route = r;
    cum = route.path.length > 1 ? cumulative(route.path) : null;
    const ll = route.path.map((p) => [p.lat, p.lon]);
    routeLine.setLatLngs(ll);
    if (ll.length > 1 && !state?.position) fit(routeLine.getBounds());
    track = t.map(([ts, lat, lon]) => ({ ts, lat, lon }));
    realLine.setLatLngs(track.map((p) => [p.lat, p.lon]));
  }

  // ---------- todas las procesiones a la vez ----------
  const COLORS = ['#a3222a', '#2a5fa3', '#2e7d4f', '#8a4fa3', '#c26a12', '#0f7c80'];
  const ORDER = { live: 0, paused: 1, scheduled: 2, finished: 3, cancelled: 4 };
  const ovLayer = L.layerGroup();
  const ovItems = new Map(); // id -> { color, path, line, marker }
  let ovList = null, ovFitted = false;

  const moving = (p) => p.status === 'live' || p.status === 'paused';
  const longDate = (iso) => new Date(iso).toLocaleString('es-ES', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: TZ });

  async function loadOverview() {
    ovList = (await getLive('overview', 'overview', (d) => d.list.some(moving))).list;
    ovList.forEach((p) => { if (!ovItems.has(p.id)) ovItems.set(p.id, { color: COLORS[ovItems.size % COLORS.length] }); });
    $('btn-all').hidden = !pid || !ovList.some((p) => p.id !== pid);
    if (!pid) renderOverview();
  }

  /** Los trazados cambian poco: se piden una vez al entrar en el mapa general. */
  async function loadOverviewRoutes() {
    await Promise.all((ovList || []).map(async (p) => {
      const it = ovItems.get(p.id);
      if (it.path) return;
      const r = await getJSON(`p/${p.id}/route`).catch(() => null);
      if (r?.path.length > 1) it.path = r.path.map((q) => [q.lat, q.lon]);
    }));
    if (!pid) renderOverview();
  }

  function renderOverview() {
    if (!ovList) return;
    document.title = 'Santo Sepulcro · En directo';
    const n = ovList.filter(moving).length;
    $('pname').textContent = ovList.length ? 'Procesiones' : 'Sin procesiones';
    $('status').textContent = n ? `${n} en directo` : 'Programadas';
    $('status').className = `chip${n ? ' live' : ''}`;
    $('status').hidden = !ovList.length;
    if (!ovList.length) $('ov-list').innerHTML = '<p class="empty">No hay ninguna procesión publicada todavía.</p>';

    ovLayer.clearLayers();
    const all = [], active = [];
    // Las que están en la calle se dibujan encima de las demás.
    ovList.slice().sort((a, b) => moving(a) - moving(b)).forEach((p) => {
      const it = ovItems.get(p.id), on = moving(p);
      const pick = () => go(p.id);
      const pos = on && p.position ? [p.position.lat, p.position.lon] : null;
      if (it.path) {
        L.polyline(it.path, { color: it.color, weight: on ? 6 : 4, opacity: on ? 0.9 : 0.5 }).bindTooltip(esc(p.name), { sticky: true }).on('click', pick).addTo(ovLayer);
        all.push(...it.path);
        if (on) active.push(...it.path);
      }
      if (pos) {
        L.marker(pos, { icon: pasoIcon(p.stale, it.color), zIndexOffset: 1000, title: p.name })
          .bindTooltip(esc(p.name), { permanent: true, direction: 'top', offset: [0, -14], className: 'ov-tip' }).on('click', pick).addTo(ovLayer);
        all.push(pos); active.push(pos);
      }
    });
    if (!ovFitted && all.length) {
      ovFitted = ovList.every((p) => ovItems.get(p.id).path);
      fit(L.latLngBounds(active.length ? active : all));
    }

    if (!ovList.length) return;
    $('ov-list').innerHTML = ovList.slice()
      .sort((a, b) => ORDER[a.status] - ORDER[b.status] || (a.startsAt || '9').localeCompare(b.startsAt || '9'))
      .map((p) => {
        const lost = p.status === 'live' && p.stale;
        let line = '';
        if (p.status === 'scheduled') line = p.startsAt ? longDate(p.startsAt) : 'Fecha por confirmar';
        else if (moving(p)) {
          line = !p.position ? 'Esperando la señal del paso…'
            : p.next ? `Próximo: ${esc(p.next.name)}${p.next.eta ? ` · ${hhmm(p.next.eta)}` : ''}` : 'Llegando al final del recorrido';
        }
        return `<button class="ov-card" data-id="${esc(p.id)}">
          <i style="background:${ovItems.get(p.id).color}"></i>
          <span class="ov-main"><b>${esc(p.name)}</b>${line ? `<small>${line}</small>` : ''}${p.notice ? `<small class="ov-notice">⚠ ${esc(p.notice.text)}</small>` : ''}</span>
          <span class="chip${lost ? ' lost' : p.status === 'live' ? ' live' : ''}">${lost ? 'Sin señal' : STATUS[p.status]}</span></button>`;
      }).join('');
    $('ov-list').querySelectorAll('.ov-card').forEach((b) => { b.onclick = () => go(b.dataset.id); });
  }

  // El mapa general se refresca cada 10 s; siguiendo una, basta con saber de vez en cuando si hay más.
  let ovTicks = 0;
  setInterval(() => {
    if (document.visibilityState !== 'visible' || (pid && ++ovTicks % 6)) return;
    loadOverview().then(() => { if (!pid) return loadOverviewRoutes(); }).catch(() => {});
  }, 10000);

  // ---------- cambiar de vista ----------
  /** Sigue una procesión, o muestra todas si `id` es null. */
  function go(id, push = true) {
    if (push) history.pushState(null, '', id ? `?p=${encodeURIComponent(id)}` : './');
    pid = id;
    stopPolling();
    state = route = cum = null; track = []; currentWps = [];
    routeLine.setLatLngs([]); planLine.setLatLngs([]); realLine.setLatLngs([]);
    wpLayer.clearLayers();
    clearPhotos();
    [pasoMarker, planMarker, meMarker, meLine].forEach((l) => l?.remove());
    pasoMarker = planMarker = meMarker = meLine = me = null;
    $('notices').innerHTML = ''; $('mine').hidden = true; $('poi').hidden = true;
    $('wps').innerHTML = ''; $('now').innerHTML = '';
    $('sheet').scrollTop = 0;
    document.body.classList.toggle('overview', !id);
    $('ov').hidden = !!id;
    $('status').hidden = false;
    $('btn-all').hidden = !id || !ovList?.some((p) => p.id !== id);
    drawQr();
    window.dispatchEvent(new CustomEvent('ss-follow', { detail: id })); // push.js
    setFollow(!!id);
    if (id) {
      ovLayer.remove();
      $('pname').textContent = ovList?.find((p) => p.id === id)?.name || 'Cargando…';
      $('status').textContent = '…'; $('status').className = 'chip';
      return start();
    }
    ovLayer.addTo(map);
    ovFitted = false;
    renderOverview();
    return loadOverview().then(loadOverviewRoutes).catch(() => {
      if (!pid && !ovList) $('ov-list').innerHTML = '<p class="empty">Sin conexión. Reintentando…</p>';
    });
  }
  $('btn-all').onclick = () => go(null);
  window.addEventListener('popstate', () => go(new URLSearchParams(location.search).get('p'), false));

  // ---------- tiempo real ----------
  // El servidor deja el estado en un archivo cada vez que cambia: leerlo no le cuesta nada.
  // Si con la procesión en marcha se queda antiguo (emisor sin señal), se le pide que lo rehaga.
  async function getLive(file, path, isMoving) {
    const r = await fetch(`${API}live/${file}.json`, { cache: 'no-cache' }).catch(() => null);
    if (r?.ok) {
      const d = await r.json().catch(() => null);
      const now = Date.parse(r.headers.get('Date')) || Date.now();
      if (d && (!isMoving(d) || now - d.serverTime < 30000)) return d;
    }
    return getJSON(path);
  }
  const getState = (id) => getLive(`p-${id}`, `p/${id}/state`, (s) => moving(s.meta));

  function refresh() {
    const id = pid;
    return getState(id).then((s) => {
      if (id !== pid) return;
      const changed = state && s.routeVer !== state.routeVer;
      render(s);
      if (changed) return loadRoute().then(() => id === pid && render(s));
    }).catch(() => {});
  }
  function startPolling() {
    stopPolling();
    const next = () => {
      pollTimer = setTimeout(async () => {
        const t = pollTimer;
        if (document.visibilityState === 'visible') await refresh();
        if (t === pollTimer) next(); // no se ha cambiado de vista mientras tanto
      }, state && moving(state.meta) ? 6000 : 20000);
    };
    next();
  }
  function stopPolling() { clearTimeout(pollTimer); pollTimer = null; }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (!pid) { loadOverview().catch(() => {}); return; }
    refresh();
  });

  // ---------- pintado ----------
  const STATUS = { scheduled: 'Programada', live: 'En directo', paused: 'Detenida', finished: 'Finalizada', cancelled: 'Suspendida' };

  function render(s) {
    if (!pid || (s.id && s.id !== pid)) return; // respuesta tardía de otra procesión
    state = s;
    document.title = `${s.meta.name} · En directo`;
    $('pname').textContent = s.meta.name;
    const live = s.meta.status === 'live';
    const lost = live && s.stale;
    const chip = $('status');
    chip.textContent = lost ? 'Sin señal' : STATUS[s.meta.status] || s.meta.status;
    chip.className = `chip${lost ? ' lost' : live ? ' live' : ''}`;

    // Solo el aviso más reciente; al tocarlo se oculta hasta que llegue otro nuevo.
    const n = s.notices[0];
    let seen = null;
    try { seen = localStorage.getItem(`ss-notice-${pid}`); } catch {}
    $('notices').innerHTML = n && n.id !== seen ? `<div class="notice ${n.level}" role="button" title="Toca para ocultar">${esc(n.text)}</div>` : '';
    const el = $('notices').firstChild;
    if (el) el.onclick = () => { try { localStorage.setItem(`ss-notice-${s.id}`, n.id); } catch {} el.remove(); };

    if (s.photosVer && s.photosVer !== photosVer) loadPhotos(s.photosVer);

    const pr = s.progress;
    // Posición del paso
    if (s.position && s.meta.status !== 'scheduled') {
      const ll = [s.position.lat, s.position.lon];
      if (!pasoMarker) pasoMarker = L.marker(ll, { icon: pasoIcon(lost), zIndexOffset: 1000, title: 'Paso' }).addTo(map);
      else { pasoMarker.setLatLng(ll); pasoMarker.setIcon(pasoIcon(lost)); }
      if (follow) map.panTo(ll, { animate: true });
    } else if (pasoMarker) { map.removeLayer(pasoMarker); pasoMarker = null; }

    // Recorrido real: rastro GPS del emisor (se va alargando con cada posición).
    if (s.position && (!track.length || s.position.ts > track[track.length - 1].ts)) {
      track.push({ ts: s.position.ts, lat: s.position.lat, lon: s.position.lon });
      realLine.addLatLng([s.position.lat, s.position.lon]);
    }
    if (!s.position && track.length) { track = []; realLine.setLatLngs([]); }

    // Avance teórico: hasta dónde debería haber llegado según el horario.
    const inCourse = s.meta.status === 'live' || s.meta.status === 'paused';
    if (route && cum && pr?.plannedAlong != null && inCourse) {
      const pl = slice(route.path, cum, pr.plannedAlong);
      planLine.setLatLngs(pl.map((p) => [p.lat, p.lon]));
      const end = pl[pl.length - 1];
      if (!planMarker) planMarker = L.marker([end.lat, end.lon], { icon: L.divIcon({ className: '', html: '<div class="planm"></div>', iconSize: [16, 16], iconAnchor: [8, 8] }) })
        .bindTooltip('Posición prevista según el horario', { direction: 'top', offset: [0, -8] }).addTo(map);
      else planMarker.setLatLng([end.lat, end.lon]);
    } else {
      planLine.setLatLngs([]);
      if (planMarker) { planMarker.remove(); planMarker = null; }
    }

    // Puntos destacados y puntos de interés
    wpLayer.clearLayers();
    const wps = (pr?.waypoints || (route?.waypoints || []).map((w) => ({ ...w, eta: w.scheduled ? Date.parse(w.scheduled) : null, scheduled: w.scheduled ? Date.parse(w.scheduled) : null, passed: false, along: 0 })))
      .slice().sort((a, b) => a.along - b.along);
    currentWps = wps;
    const nextIdx = wps.findIndex((w) => !w.passed);
    wps.forEach((w, i) => {
      const icon = w.poi
        ? L.divIcon({ className: '', html: `<div class="poim${w.passed ? ' passed' : ''}">✚</div>`, iconSize: [30, 30], iconAnchor: [15, 15] })
        : L.divIcon({ className: '', html: `<div class="wpm${w.passed ? ' passed' : ''}"></div>`, iconSize: [12, 12], iconAnchor: [6, 6] });
      L.marker([w.lat, w.lon], { icon, zIndexOffset: w.poi ? 500 : 0, title: w.name })
        .bindTooltip(`${esc(w.name)}${w.eta && !w.passed ? ` · ${w.approx ? '≈ ' : ''}${hhmm(w.eta)}` : ''}`, { direction: 'top', offset: [0, w.poi ? -14 : -6] })
        .on('click', () => openPoi(i))
        .addTo(wpLayer);
    });

    $('wps').innerHTML = wps.length
      ? wps.map((w, i) => {
          const cls = [w.passed ? 'passed' : i === nextIdx && s.position ? 'next' : '', w.poi ? 'poi' : ''].join(' ');
          const t = w.passed ? '<small>ya ha pasado</small>' : w.eta ? `${w.approx ? '≈ ' : ''}${hhmm(w.eta)}${w.scheduled && !w.approx && Math.abs(w.eta - w.scheduled) >= 120000 ? `<small>prevista ${hhmm(w.scheduled)}</small>` : ''}` : '';
          return `<li class="${cls}" data-i="${i}" role="button" tabindex="0"><span class="dot">${w.poi ? '✚' : ''}</span><span class="name">${esc(w.name)}</span><span class="t">${t}</span></li>`;
        }).join('')
      : '<li class="empty">Recorrido pendiente de publicar.</li>';
    $('wps').querySelectorAll('li[data-i]').forEach((li) => {
      li.onclick = () => openPoi(+li.dataset.i);
      li.onkeydown = (e) => { if (e.key === 'Enter') openPoi(+li.dataset.i); };
    });
    $('btn-info').hidden = !s.meta.description;

    // Resumen
    let html;
    if (s.meta.status === 'scheduled') {
      html = `<span class="label">Próxima salida</span><span class="big">${s.meta.startsAt ? new Date(s.meta.startsAt).toLocaleString('es-ES', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: TZ }) : 'Fecha por confirmar'}</span>`;
    } else if (s.meta.status === 'finished') {
      html = '<span class="label">Procesión</span><span class="big">Ha finalizado el recorrido</span>';
    } else if (s.meta.status === 'cancelled') {
      html = '<span class="label">Procesión</span><span class="big">Suspendida</span>';
    } else if (!s.position) {
      html = '<span class="label">En directo</span><span class="big">Esperando la señal del paso…</span>';
    } else {
      const nx = wps[nextIdx];
      const parts = [];
      if (pr?.delayMs != null && Math.abs(pr.delayMs) >= 120000) parts.push(pr.delayMs > 0 ? `<b>${fmtMin(pr.delayMs)}</b> de retraso` : `<b>${fmtMin(pr.delayMs)}</b> adelantada`);
      else if (pr?.delayMs != null) parts.push('<b>En hora</b>');
      if (lost) parts.push(`última señal a las ${hhmm(s.position.ts)}`);
      html = nx
        ? `<span class="label">Próximo punto</span><span class="big">${esc(nx.name)}${nx.eta ? ` · ${hhmm(nx.eta)}` : ''}</span>`
        : '<span class="label">En directo</span><span class="big">Llegando al final del recorrido</span>';
      if (parts.length) html += `<span class="meta">${parts.join(' · ')}</span>`;
      if (pr?.total) html += `<div class="bar" title="Recorrido completado"><i style="width:${Math.min(100, (pr.along / pr.total) * 100).toFixed(1)}%"></i></div>`;
    }
    $('now').innerHTML = html;
    if (me) renderMine();
  }

  // ---------- ficha de un punto de interés ----------
  function showSheet({ title, when, text, img }) {
    $('poi-title').textContent = title;
    $('poi-when').innerHTML = when || '';
    $('poi-when').hidden = !when;
    $('poi-text').textContent = text || '';
    const im = $('poi-img');
    if (img) { im.src = img; im.hidden = false; } else { im.hidden = true; im.removeAttribute('src'); }
    $('poi').hidden = false;
    $('poi-close').focus();
  }
  function openPoi(i) {
    const w = currentWps[i];
    if (!w) return;
    setFollow(false);
    map.flyTo([w.lat, w.lon], Math.max(map.getZoom(), 18), { duration: 0.6 });
    let when = '';
    if (w.passed) when = 'El cortejo ya ha pasado por aquí.';
    else if (w.eta) {
      when = `Paso estimado: <b>${w.approx ? '≈ ' : ''}${hhmm(w.eta)}</b>`;
      if (w.scheduled && !w.approx && Math.abs(w.eta - w.scheduled) >= 120000) when += ` · prevista ${hhmm(w.scheduled)}`;
    }
    showSheet({ title: w.name, when, text: w.info || (w.poi ? '' : 'Calle del recorrido.'), img: w.img });
  }
  $('poi-close').onclick = () => { $('poi').hidden = true; };
  $('poi').onclick = (e) => { if (e.target.id === 'poi') $('poi').hidden = true; };
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { $('poi').hidden = true; $('inst').hidden = true; closePhoto(); } });
  $('btn-info').onclick = () => state && showSheet({ title: state.meta.name, text: state.meta.description,
    when: state.meta.startsAt ? `Salida: <b>${new Date(state.meta.startsAt).toLocaleString('es-ES', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: TZ })}</b>` : '' });

  // ---------- fotos del recorrido ----------
  let photos = [], photosVer = null, photoId = null; // photoId: la foto abierta
  const photoUrl = (p, thumb) => `${API}p/${encodeURIComponent(pid)}/photos/${encodeURIComponent(p.id)}${thumb ? '?thumb=1' : ''}`;

  async function loadPhotos(ver) {
    const id = pid;
    photosVer = ver;
    try {
      const list = await getJSON(`p/${id}/photos`);
      if (id !== pid || ver !== photosVer) return;
      photos = list;
      drawPhotos();
    } catch { if (id === pid && ver === photosVer) photosVer = null; } // se reintenta con el siguiente estado
  }
  function clearPhotos() { photos = []; photosVer = null; drawPhotos(); }
  function drawPhotos() {
    $('photos').hidden = !photos.length;
    $('ph-strip').innerHTML = photos.map((p) => `<button data-id="${esc(p.id)}" aria-label="Foto de las ${hhmm(p.ts)}"><img src="${esc(photoUrl(p, true))}" alt="" loading="lazy"><small>${hhmm(p.ts)}</small></button>`).join('');
    $('ph-strip').querySelectorAll('button').forEach((b) => { b.onclick = () => openPhoto(b.dataset.id); });
    photoLayer.clearLayers();
    photos.filter((p) => p.lat != null).forEach((p) => {
      L.marker([p.lat, p.lon], { icon: L.divIcon({ className: '', html: '<div class="phm">📷</div>', iconSize: [26, 26], iconAnchor: [13, 13] }), zIndexOffset: 300, title: `Foto de las ${hhmm(p.ts)}` })
        .on('click', () => openPhoto(p.id)).addTo(photoLayer);
    });
    if (photoId) { if (photos.some((p) => p.id === photoId)) navPhoto(0); else closePhoto(); }
  }
  function openPhoto(id) {
    const i = photos.findIndex((p) => p.id === id);
    if (i < 0) return;
    if (photoId !== id) {
      $('phv-img').src = photoUrl(photos[i], true); // la miniatura, mientras llega la grande
      const big = new Image();
      big.onload = () => { if (photoId === id) $('phv-img').src = big.src; };
      big.src = photoUrl(photos[i]);
    }
    photoId = id;
    $('phv-cap').textContent = `${hhmm(photos[i].ts)} · ${i + 1} de ${photos.length}`;
    $('phv-prev').hidden = i === 0;
    $('phv-next').hidden = i === photos.length - 1;
    $('phv').hidden = false;
  }
  function closePhoto() { photoId = null; $('phv').hidden = true; $('phv-img').removeAttribute('src'); }
  function navPhoto(d) { const p = photos[photos.findIndex((q) => q.id === photoId) + d]; if (p) openPhoto(p.id); }
  $('phv-close').onclick = closePhoto;
  $('phv-prev').onclick = () => navPhoto(-1);
  $('phv-next').onclick = () => navPhoto(1);
  document.addEventListener('keydown', (e) => { if (photoId && e.key === 'ArrowLeft') navPhoto(-1); else if (photoId && e.key === 'ArrowRight') navPhoto(1); });
  let swipeX = null;
  $('phv').addEventListener('touchstart', (e) => { swipeX = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
  $('phv').addEventListener('touchend', (e) => {
    if (swipeX === null) return;
    const dx = e.changedTouches[0].clientX - swipeX;
    if (Math.abs(dx) > 50) navPhoto(dx < 0 ? 1 : -1);
    swipeX = null;
  });

  // ---------- ¿cuándo pasa cerca de mí? ----------
  /** Hora estimada en un punto `along` interpolando las horas de los puntos destacados. */
  function etaAt(along) {
    const pr = state?.progress;
    if (!pr) return null;
    if (state.position && along <= pr.along) return { passed: true };
    const pts = pr.waypoints.filter((w) => w.eta && !w.passed).map((w) => ({ a: w.along, t: w.eta }));
    if (state.position && state.meta.status === 'live') pts.unshift({ a: pr.along, t: state.position.ts });
    pts.sort((x, y) => x.a - y.a);
    if (pr.speed > 0.05 && state.position && (pts.length < 2 || along > pts[pts.length - 1].a))
      return { t: Date.now() + ((along - pr.along) / pr.speed) * 1000 };
    if (pts.length < 2) return null;
    let i = 0;
    while (i < pts.length - 2 && along > pts[i + 1].a) i++;
    const a = pts[i], b = pts[i + 1];
    return { t: a.t + ((along - a.a) / (b.a - a.a || 1)) * (b.t - a.t) };
  }

  function renderMine() {
    const box = $('mine');
    if (!route || !cum) { box.hidden = false; box.innerHTML = 'El recorrido aún no está publicado.'; return; }
    const pj = project(me, route.path, cum);
    const e = etaAt(pj.along);
    let txt;
    if (e?.passed) txt = 'El paso <b>ya ha pasado</b> por el punto del recorrido más cercano a ti.';
    else if (e?.t) {
      const mins = (e.t - Date.now()) / 60000;
      txt = `Pasará por el punto más cercano a ti hacia las <b>${hhmm(e.t)}</b>${mins > 0 && mins < 600 ? ` (en unos ${fmtMin(e.t - Date.now())})` : ''}.`;
    } else txt = 'Todavía no se puede estimar la hora de paso.';
    if (pj.offset > 60) txt += ` Ese punto está a ${fmtDist(pj.offset)} de ti.`;
    box.hidden = false;
    box.innerHTML = `<button class="x" aria-label="Cerrar">×</button>${txt}`;
    box.querySelector('.x').onclick = () => { me = null; box.hidden = true; meMarker?.remove(); meLine?.remove(); meMarker = meLine = null; };
    const ll = [me.lat, me.lon];
    if (!meMarker) meMarker = L.marker(ll, { icon: L.divIcon({ className: '', html: '<div class="me"></div>', iconSize: [16, 16], iconAnchor: [8, 8] }) }).addTo(map);
    else meMarker.setLatLng(ll);
    const seg = [ll, [pj.lat, pj.lon]];
    if (!meLine) meLine = L.polyline(seg, { color: '#2a7bf6', weight: 3, dashArray: '4 6' }).addTo(map);
    else meLine.setLatLngs(seg);
  }

  $('btn-me').onclick = () => {
    if (!navigator.geolocation) return alertMine('Tu navegador no permite obtener la ubicación.');
    alertMine('Buscando tu ubicación…');
    navigator.geolocation.getCurrentPosition(
      (p) => {
        me = { lat: p.coords.latitude, lon: p.coords.longitude };
        renderMine();
        setFollow(false);
        fit(L.latLngBounds([[me.lat, me.lon], state?.position ? [state.position.lat, state.position.lon] : [me.lat, me.lon]]));
        document.body.classList.remove('collapsed');
      },
      () => alertMine('No se ha podido obtener tu ubicación. Revisa los permisos del navegador.'),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 },
    );
  };
  function alertMine(t) { const b = $('mine'); b.hidden = false; b.textContent = t; }

  // ---------- hoja inferior ----------
  $('grab').onclick = () => document.body.classList.toggle('collapsed');

  // ---------- QR para el móvil ----------
  // En el ordenador se muestra un QR de esta misma página para abrir el mapa en el móvil.
  const isMobile = matchMedia('(pointer: coarse)').matches || /android|iphone|ipad|ipod/i.test(navigator.userAgent);
  function drawQr() {
    if (isMobile || !window.qrcode) return;
    const u = new URL(location.href);
    u.searchParams.delete('src');
    u.searchParams.set('src', 'qr-pc');
    const q = qrcode(0, 'M'); q.addData(u.href); q.make();
    $('qr-code').innerHTML = q.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
    $('qr-box').hidden = false;
    // Fase de pruebas: QR para descargar la app del emisor.
    const apk = qrcode(0, 'M'); apk.addData('https://github.com/smondelof/santosepulcro/releases/tag/emisor'); apk.make();
    $('qr-apk').innerHTML = apk.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
    $('qr-apk-box').hidden = false;
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

  // ---------- instalar en el móvil ----------
  // Al llegar desde el QR se ofrece instalar la web como app. Los navegadores exigen un toque
  // del usuario: en Android se usa el aviso nativo; en iPhone se explica Compartir → Añadir.
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  let deferredPrompt = null;
  const steps = (list) => { $('inst-steps').innerHTML = list.map((t) => `<li>${t}</li>`).join(''); $('inst-steps').hidden = false; };
  const openInstall = () => { $('inst').hidden = false; };
  const closeInstall = (remember) => {
    $('inst').hidden = true;
    if (remember) try { localStorage.setItem('ss-inst-no', String(Date.now())); } catch {}
  };
  if (isMobile && !standalone) {
    const fromQr = /^qr/.test(new URLSearchParams(location.search).get('src') || '');
    let dismissed = false;
    try { dismissed = Date.now() - Number(localStorage.getItem('ss-inst-no') || 0) < 7 * 864e5; } catch {}
    $('btn-install').hidden = false;
    $('btn-install').onclick = openInstall;
    $('inst-close').onclick = () => closeInstall(true);
    $('inst-later').onclick = () => closeInstall(true);
    $('inst').onclick = (e) => { if (e.target === $('inst')) closeInstall(true); };
    if (isIOS) {
      steps(['Pulsa <b>Compartir</b> <span class="ios-share" aria-hidden="true">⬆︎</span> en la barra del navegador.', 'Elige <b>«Añadir a pantalla de inicio»</b>.', 'Pulsa <b>«Añadir»</b>.']);
    } else {
      // Si el navegador no ofrece el aviso nativo, se explica el menú.
      setTimeout(() => { if (!deferredPrompt) steps(['Abre el menú <b>⋮</b> del navegador.', 'Pulsa <b>«Instalar aplicación»</b> o <b>«Añadir a pantalla de inicio»</b>.']); }, 2500);
    }
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredPrompt = e;
      $('inst-steps').hidden = true;
      $('inst-go').hidden = false;
    });
    $('inst-go').onclick = async () => {
      if (!deferredPrompt) return;
      deferredPrompt.prompt();
      const { outcome } = await deferredPrompt.userChoice.catch(() => ({}));
      deferredPrompt = null;
      $('inst-go').hidden = true;
      closeInstall(outcome !== 'accepted');
    };
    window.addEventListener('appinstalled', () => { closeInstall(false); $('btn-install').hidden = true; });
    if (fromQr || !dismissed) setTimeout(openInstall, 1200);
  }

  // ---------- arranque ----------
  async function start() {
    const id = pid;
    try {
      await loadRoute();
      if (id !== pid) return;
      render(await getState(id));
    } catch {
      if (id === pid) $('now').innerHTML = '<span class="big">Sin conexión. Reintentando…</span>';
    }
    if (id === pid) startPolling();
  }
  // El QR puede llevar a una procesión concreta (?p=). Si solo hay una publicada, se abre directamente.
  (async () => {
    if (pid) { go(pid, false); loadOverview().catch(() => {}); return; }
    await go(null, false);
    if (!pid && ovList?.length === 1) go(ovList[0].id, false);
  })();
})();
