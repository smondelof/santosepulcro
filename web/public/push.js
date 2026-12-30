'use strict';
// Notificaciones en el móvil: salida, estado de la marcha y avisos de la procesión que se sigue.
(() => {
  const API = new URL('api/', document.baseURI).href;
  const box = document.getElementById('push'), btn = document.getElementById('btn-push'), msg = document.getElementById('push-msg');
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  let pid = null, key = null, busy = false;

  // Procesiones de las que este móvil recibe notificaciones.
  const load = () => { try { return JSON.parse(localStorage.getItem('ss-push')) || []; } catch { return []; } };
  const save = (l) => { try { localStorage.setItem('ss-push', JSON.stringify(l)); } catch {} };
  const isOn = () => supported && Notification.permission === 'granted' && load().includes(pid);

  function paint(text) {
    // En iPhone solo funciona con la web instalada, así que allí se ofrece instalarla.
    box.hidden = !pid || !key || (!supported && !isIOS);
    const on = isOn();
    btn.textContent = busy ? 'Un momento…' : on ? '🔔 Notificaciones activadas' : '🔔 Recibir notificaciones';
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
    btn.disabled = busy;
    msg.textContent = text || (on ? 'Toca para dejar de recibirlas.' : 'Te avisamos de la salida, de por dónde va y de los avisos de la Cofradía.');
  }

  async function send(method, id, body) {
    const r = await fetch(`${API}p/${encodeURIComponent(id)}/push`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) throw Object.assign(new Error(`${r.status}`), { status: r.status });
  }

  const toBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const sameKey = (sub) => {
    const a = sub.options?.applicationServerKey, b = toBytes(key);
    return !a || (a.byteLength === b.length && new Uint8Array(a).every((v, i) => v === b[i]));
  };

  async function subscription() {
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (sub && !sameKey(sub)) { await sub.unsubscribe(); sub = null; }
    return sub || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: toBytes(key) });
  }

  async function turnOn(id) {
    if ((await Notification.requestPermission()) !== 'granted') return 'Las notificaciones están bloqueadas. Actívalas en los ajustes del navegador para esta web.';
    await send('POST', id, await subscription());
    save([...new Set([...load(), id])]);
  }

  async function turnOff(id) {
    const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
    if (sub) await send('DELETE', id, { endpoint: sub.endpoint });
    save(load().filter((x) => x !== id));
  }

  btn.onclick = async () => {
    if (!supported) {
      if (!standalone) document.getElementById('btn-install').click();
      return paint(standalone ? 'Actualiza el iPhone a iOS 16.4 o posterior para recibirlas.' : 'En iPhone, instala primero la app y actívalas desde ella.');
    }
    busy = true; paint();
    let text;
    try { text = await (isOn() ? turnOff(pid) : turnOn(pid)); } catch { text = 'No se ha podido completar. Inténtalo de nuevo.'; }
    busy = false; paint(text);
  };

  // app.js avisa de la procesión que se está viendo (null = todas).
  window.addEventListener('ss-follow', (e) => { pid = e.detail; paint(); });

  (async () => {
    try {
      const r = await fetch(`${API}push/key`);
      if (!r.ok) return; // servidor sin notificaciones
      key = (await r.json()).key;
    } catch { return; }
    paint();
    // El navegador puede renovar la suscripción por su cuenta: se confirma al abrir.
    if (!supported || Notification.permission !== 'granted' || !load().length) return;
    const sub = await subscription();
    for (const id of load()) {
      await send('POST', id, sub).catch((e) => { if (e.status === 404) save(load().filter((x) => x !== id)); });
    }
    paint();
  })().catch(() => {});
})();
