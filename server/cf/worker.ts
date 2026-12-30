import { Procession, type Env } from "./procession.ts";
import { memo, summarize, type Summary } from "../src/summary.ts";
import { DEFAULT_NOTIFY } from "../src/notify.ts";
import * as V from "../src/validate.ts";

export { Procession };

const INDEX = "__index";
let overview: (() => Promise<Summary[]>) | null = null;

/**
 * API
 *  Público
 *   GET  /api/processions               lista de procesiones (también las ocultas)
 *   GET  /api/overview                  resumen en directo de todas las procesiones visibles
 *   GET  /api/p/:id/state               estado actual (posición, avance, horarios, avisos)
 *   GET  /api/p/:id/route               trazado y puntos destacados
 *   GET  /api/p/:id/track               rastro recorrido [[ts,lat,lon],...]
 *   GET  /api/p/:id/photos              fotos del recorrido [{id,ts,lat,lon}], la más reciente primero
 *   GET  /api/p/:id/photos/:phid        imagen JPEG (?thumb=1, miniatura)
 *   GET  /api/p/:id/ws                  WebSocket: mensajes {type:"state"} y {type:"route"}
 *   GET  /api/push/key                  clave pública para las notificaciones
 *   POST /api/p/:id/push                recibir notificaciones (PushSubscription en JSON)
 *   DELETE /api/p/:id/push              dejar de recibirlas {endpoint}
 *  Emisor (Authorization: Bearer EMITTER_TOKEN)
 *   POST /api/p/:id/positions           una posición o un lote [{lat,lon,ts,acc,...}]
 *   POST /api/p/:id/notices             aviso a los seguidores {text, level} (también con ADMIN_TOKEN)
 *   POST /api/p/:id/photos              {id, ts, lat, lon, full, thumb} (JPEG en base64)
 *  Administración (Authorization: Bearer ADMIN_TOKEN)
 *   PUT    /api/p/:id/meta              {name, startsAt, status, hidden}
 *   PUT    /api/p/:id/route             {path:[{lat,lon}], waypoints:[{id,name,lat,lon,scheduled}]}
 *   GET|PUT /api/p/:id/notify           tiempos de las notificaciones automáticas (src/notify.ts)
 *   DELETE /api/p/:id/notices/:nid
 *   DELETE /api/p/:id/photos/:phid
 *   POST   /api/p/:id/reset             borra el rastro GPS
 */
export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const cors = corsHeaders(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    try {
      // Si se publica bajo una subruta de otro dominio (p. ej. /santosepulcro), se quita el prefijo.
      const base = (env.BASE_PATH ?? "").replace(/\/+$/, "");
      if (base) {
        const u = new URL(req.url);
        if (u.pathname === base) return Response.redirect(`${u.origin}${base}/${u.search}`, 301);
        if (u.pathname.startsWith(base + "/")) {
          u.pathname = u.pathname.slice(base.length);
          req = new Request(u, req);
        }
      }
      if (!new URL(req.url).pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
      const res = await route(req, env);
      // Las respuestas WebSocket (101) no admiten cabeceras extra.
      if (res.status === 101) return res;
      const out = new Response(res.body, res);
      for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
      return out;
    } catch (e) {
      const status = e instanceof V.BadRequest ? 400 : e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      return json({ error: status === 500 ? "Error interno" : (e as Error).message }, status, cors);
    }
  },
} satisfies ExportedHandler<Env>;

class HttpError extends Error {
  constructor(public status: number, msg: string) {
    super(msg);
  }
}

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const parts = url.pathname.split("/").filter(Boolean);
  const m = req.method;

  if (parts[0] !== "api") return json({ ok: true, service: "santosepulcro-tracker" });

  const index = env.PROCESSION.get(env.PROCESSION.idFromName(INDEX));

  if (parts[1] === "processions" && parts.length === 2 && m === "GET") {
    return json({ list: await index.indexGet() }, 200, { "Cache-Control": "public, max-age=15" });
  }
  if (parts[1] === "overview" && parts.length === 2 && m === "GET") {
    overview ??= memo(async () => {
      const ns = env.PROCESSION;
      const list = (await ns.get(ns.idFromName(INDEX)).indexGet()).filter((p) => !p.hidden);
      return Promise.all(list.map(async (p) => summarize(p.id, await ns.get(ns.idFromName(p.id)).getState())));
    });
    return json({ list: await overview(), serverTime: Date.now() }, 200, { "Cache-Control": "no-store" });
  }

  if (parts[1] === "push" && parts[2] === "key" && parts.length === 3 && m === "GET") {
    return json({ key: (await index.indexVapid()).publicKey }, 200, { "Cache-Control": "no-store" });
  }
  if (parts[1] === "emitter-check" && parts.length === 2 && m === "GET") {
    auth(req, env.EMITTER_TOKEN);
    return json({ ok: true });
  }
  if (parts[1] === "admin-check" && parts.length === 2 && m === "GET") {
    auth(req, env.ADMIN_TOKEN);
    return json({ ok: true });
  }

  if (parts[1] !== "p" || !parts[2]) throw new HttpError(404, "No encontrado");
  const id = parts[2];
  if (!V.ID_RE.test(id) || id === INDEX) throw new V.BadRequest("id de procesión no válido (a-z, 0-9, -)");
  const stub = env.PROCESSION.get(env.PROCESSION.idFromName(id));
  const action = parts[3] ?? "state";
  const sub = parts[4];

  switch (`${m} ${action}${sub ? "/:sub" : ""}`) {
    case "GET state":
      return json({ ...(await stub.getState()), id }, 200, { "Cache-Control": "no-store" });
    case "GET route":
      return json(await stub.getRoute(), 200, { "Cache-Control": "public, max-age=30" });
    case "GET track": {
      const step = Number(url.searchParams.get("step") ?? 15);
      return json(await stub.getTrack(Number.isFinite(step) ? step : 15), 200, { "Cache-Control": "no-store" });
    }
    case "GET photos":
      return json(await stub.getPhotos(), 200, { "Cache-Control": "no-store" });
    case "GET photos/:sub": {
      const img = V.PHOTO_RE.test(sub!) ? await stub.getPhotoImage(sub!, url.searchParams.has("thumb")) : null;
      if (!img) throw new HttpError(404, "Foto no encontrada");
      return new Response(img, {
        headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" },
      });
    }
    case "GET ws":
      if (req.headers.get("Upgrade") !== "websocket") throw new HttpError(426, "Se esperaba WebSocket");
      return stub.fetch(req);

    case "POST positions":
      auth(req, env.EMITTER_TOKEN);
      await stub.init(id);
      return json({ ok: true, ...(await stub.addPositions(V.positions(await readJson(req)))) });

    case "POST photos": {
      auth(req, env.EMITTER_TOKEN);
      const photo = V.photo(await readJson(req));
      await stub.init(id);
      if (!(await stub.addPhoto(photo))) throw new HttpError(409, `Límite de ${V.MAX_PHOTOS} fotos alcanzado`);
      return json({ ok: true }, 201);
    }

    case "PUT meta": {
      auth(req, env.ADMIN_TOKEN);
      await stub.init(id);
      const meta = await stub.setMeta(await readJson(req));
      await index.indexUpsert({ id, name: meta.name, status: meta.status, startsAt: meta.startsAt, hidden: meta.hidden });
      return json(meta);
    }
    case "PUT route":
      auth(req, env.ADMIN_TOKEN);
      await stub.init(id);
      await stub.setRoute(V.route(await readJson(req)));
      return json({ ok: true });
    case "POST push": {
      const r = await stub.subscribe(V.pushSub(await readJson(req)), url.origin);
      if (r === "missing") throw new HttpError(404, "Procesión no encontrada");
      if (r === "full") throw new HttpError(503, "No se admiten más suscripciones");
      return json({ ok: true }, 201);
    }
    case "DELETE push":
      await stub.unsubscribe(String((await readJson(req))?.endpoint ?? ""));
      return json({ ok: true });
    case "GET notify":
      auth(req, env.ADMIN_TOKEN);
      return json(await stub.notifyInfo(), 200, { "Cache-Control": "no-store" });
    case "PUT notify": {
      auth(req, env.ADMIN_TOKEN);
      const cfg = await readJson(req);
      V.notify(cfg, DEFAULT_NOTIFY); // aquí, para responder 400 con el motivo
      return json(await stub.setNotify(cfg));
    }
    case "POST notices":
      auth(req, env.ADMIN_TOKEN, env.EMITTER_TOKEN);
      return json(await stub.addNotice(V.notice(await readJson(req))), 201);
    case "DELETE notices/:sub":
      auth(req, env.ADMIN_TOKEN);
      if (!(await stub.deleteNotice(sub!))) throw new HttpError(404, "Aviso no encontrado");
      return json({ ok: true });
    case "DELETE photos/:sub":
      auth(req, env.ADMIN_TOKEN);
      if (!(await stub.deletePhoto(sub!))) throw new HttpError(404, "Foto no encontrada");
      return json({ ok: true });
    case "POST reset":
      auth(req, env.ADMIN_TOKEN);
      await stub.resetTrack();
      return json({ ok: true });
  }
  throw new HttpError(404, "No encontrado");
}

function auth(req: Request, ...tokens: (string | undefined)[]) {
  const got = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!tokens.some((t) => t && safeEqual(got, t))) throw new HttpError(401, "No autorizado");
}

function safeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}

async function readJson(req: Request): Promise<any> {
  const len = Number(req.headers.get("Content-Length") ?? 0);
  if (len > 2_000_000) throw new HttpError(413, "Cuerpo demasiado grande");
  try {
    return await req.json();
  } catch {
    throw new V.BadRequest("JSON no válido");
  }
}

function corsHeaders(req: Request, env: Env): Record<string, string> {
  const origin = req.headers.get("Origin");
  const allowed = (env.ALLOWED_ORIGINS ?? "*").split(",").map((s) => s.trim());
  const allow = allowed.includes("*") ? "*" : origin && allowed.includes(origin) ? origin : "";
  const h: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
  };
  if (allow) h["Access-Control-Allow-Origin"] = allow;
  if (allow !== "*") h["Vary"] = "Origin";
  return h;
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}
