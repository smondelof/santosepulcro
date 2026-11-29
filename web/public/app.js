'use strict';
// Web pública: muestra en directo por dónde va la procesión.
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
  let ws = null, wsRetry = 0, pollTimer = null, currentWps = [];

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
  const pasoIcon = (lost) => L.divIcon({ className: '', html: `<div class="paso${lost ? ' lost' : ''}"></div>`, iconSize: [26, 26], iconAnchor: [13, 13] });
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
  $('btn-follow').onclick = () => setFollow(true);

  // ---------- datos ----------
  async function getJSON(path) {
    const r = await fetch(API + path, { cache: 'no-store' });
    if (!r.ok) throw new Error(`${r.status}`);
    return r.json();
  }

  async function loadIndex() {
    try {
      const idx = await getJSON('processions');
      if (!pid) pid = idx.active || idx.list[0]?.id || null;
      const sel = $('psel');
      if (idx.list.length > 1) {
        sel.innerHTML = idx.list.map((p) => `<option value="${esc(p.id)}"${p.id === pid ? ' selected' : ''}>${esc(p.name)}</option>`).join('');
        sel.hidden = false;
        sel.onchange = () => switchTo(sel.value);
      }
    } catch { /* sin conexión: se usa lo que haya en la URL */ }
  }

  async function loadRoute() {
    route = await getJSON(`p/${pid}/route`);
    cum = route.path.length > 1 ? cumulative(route.path) : null;
    const ll = route.path.map((p) => [p.lat, p.lon]);
    routeLine.setLatLngs(ll);
    if (ll.length > 1 && !state?.position) fit(routeLine.getBounds());
    try {
      track = (await getJSON(`p/${pid}/track?step=10`)).map(([ts, lat, lon]) => ({ ts, lat, lon }));
    } catch { track = []; }
    realLine.setLatLngs(track.map((p) => [p.lat, p.lon]));
  }

  async function switchTo(id) {
    pid = id;
    history.replaceState(null, '', `?p=${encodeURIComponent(id)}`);
    state = null; follow = true;
    closeWS();
    await start();
  }

  // ---------- tiempo real ----------
  function connectWS() {
    closeWS();
    const url = new URL(`p/${pid}/ws`, API);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(url);
    ws.onopen = () => { wsRetry = 0; stopPolling(); };
    ws.onmessage = (e) => {
      if (e.data === 'pong') return;
      const m = JSON.parse(e.data);
      if (m.type === 'state') render(m.state);
      else if (m.type === 'route') loadRoute().then(() => state && render(state));
    };
    ws.onclose = () => {
      ws = null;
      startPolling();
      const wait = Math.min(30000, 1000 * 2 ** wsRetry++);
      setTimeout(() => { if (!ws && document.visibilityState === 'visible') connectWS(); }, wait);
    };
  }
  function closeWS() { if (ws) { ws.onclose = null; ws.close(); ws = null; } }
  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(() => getJSON(`p/${pid}/state`).then(render).catch(() => {}), 15000);
  }
  function stopPolling() { clearInterval(pollTimer); pollTimer = null; }
  // Mantiene viva la conexión a través de proxies móviles.
  setInterval(() => ws?.readyState === 1 && ws.send('ping'), 25000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !pid) return;
    getJSON(`p/${pid}/state`).then(render).catch(() => {});
    if (!ws) connectWS();
  });

  // ---------- pintado ----------
  const STATUS = { scheduled: 'Programada', live: 'En directo', paused: 'Detenida', finished: 'Finalizada', cancelled: 'Suspendida' };

  function render(s) {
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
    try { seen = localStorage.getItem('ss-notice'); } catch {}
    $('notices').innerHTML = n && n.id !== seen ? `<div class="notice ${n.level}" role="button" title="Toca para ocultar">${esc(n.text)}</div>` : '';
    const el = $('notices').firstChild;
    if (el) el.onclick = () => { try { localStorage.setItem('ss-notice', n.id); } catch {} el.remove(); };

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
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { $('poi').hidden = true; $('inst').hidden = true; } });
  $('btn-info').onclick = () => state && showSheet({ title: state.meta.name, text: state.meta.description,
    when: state.meta.startsAt ? `Salida: <b>${new Date(state.meta.startsAt).toLocaleString('es-ES', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: TZ })}</b>` : '' });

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
  if (!isMobile && window.qrcode) {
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
    if (!pid) {
      $('pname').textContent = 'Sin procesiones activas';
      $('now').innerHTML = '<span class="big">No hay ninguna procesión publicada todavía.</span>';
      return;
    }
    try {
      await loadRoute();
      render(await getJSON(`p/${pid}/state`));
    } catch {
      $('now').innerHTML = '<span class="big">Sin conexión. Reintentando…</span>';
    }
    connectWS();
  }
  setFollow(true);
  loadIndex().then(start);
})();
