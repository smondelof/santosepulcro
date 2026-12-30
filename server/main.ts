// Servidor para Deno Deploy: API, tiempo real por WebSocket y la web pública (../web/public).
import { Store } from "./src/store.ts";
import { memo, summarize } from "./src/summary.ts";
import * as V from "./src/validate.ts";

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
 *  Emisor (Authorization: Bearer EMITTER_TOKEN)
 *   POST /api/p/:id/positions           una posición o un lote [{lat,lon,ts,acc,...}]
 *   POST /api/p/:id/notices             aviso {text, level} (también con ADMIN_TOKEN)
 *   POST /api/p/:id/photos              {id, ts, lat, lon, full, thumb} (JPEG en base64)
 *  Administración (Authorization: Bearer ADMIN_TOKEN)
 *   PUT    /api/p/:id/meta              {name, startsAt, status, hidden}
 *   PUT    /api/p/:id/route             {path:[{lat,lon}], waypoints:[{id,name,lat,lon,scheduled}]}
 *   DELETE /api/p/:id/notices/:nid
 *   DELETE /api/p/:id/photos/:phid
 *   POST   /api/p/:id/reset             borra el rastro GPS
 *   GET    /api/admin-check             comprueba la clave
 */

const env = (k: string) => Deno.env.get(k) ?? "";
const store = new Store(await Deno.openKv(Deno.env.get("KV_PATH") || undefined));
const WEB_ROOT = new URL("../web/public/", import.meta.url);

const overview = memo(async () => {
  const list = (await store.indexGet()).filter((p) => !p.hidden);
  return Promise.all(list.map(async (p) => summarize(p.id, await store.getState(p.id))));
});

class HttpError extends Error {
  constructor(public status: number, msg: string) {
    super(msg);
  }
}

export async function handler(req: Request): Promise<Response> {
  const cors = corsHeaders(req);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const url = new URL(req.url);
  if (!url.pathname.startsWith("/api/")) return serveStatic(url.pathname);
  try {
    const res = await route(req, url);
    if (res.status === 101) return res;
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  } catch (e) {
    const status = e instanceof V.BadRequest ? 400 : e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    return json({ error: status === 500 ? "Error interno" : (e as Error).message }, status, cors);
  }
}

async function route(req: Request, url: URL): Promise<Response> {
  const parts = url.pathname.split("/").filter(Boolean);
  const m = req.method;

  if (parts[1] === "processions" && parts.length === 2 && m === "GET") {
    return json({ list: await store.indexGet() }, 200, { "Cache-Control": "public, max-age=15" });
  }
  if (parts[1] === "overview" && parts.length === 2 && m === "GET") {
    return json({ list: await overview(), serverTime: Date.now() }, 200, { "Cache-Control": "no-store" });
  }
  if (parts[1] === "emitter-check" && parts.length === 2 && m === "GET") {
    auth(req, env("EMITTER_TOKEN"));
    return json({ ok: true });
  }
  if (parts[1] === "admin-check" && parts.length === 2 && m === "GET") {
    auth(req, env("ADMIN_TOKEN"));
    return json({ ok: true });
  }

  if (parts[1] !== "p" || !parts[2]) throw new HttpError(404, "No encontrado");
  const id = parts[2];
  if (!V.ID_RE.test(id)) throw new V.BadRequest("id de procesión no válido (a-z, 0-9, -)");
  const action = parts[3] ?? "state";
  const sub = parts[4];

  switch (`${m} ${action}${sub ? "/:sub" : ""}`) {
    case "GET state":
      return json(await store.getState(id), 200, { "Cache-Control": "no-store" });
    case "GET route":
      return json(await store.getRoute(id), 200, { "Cache-Control": "public, max-age=30" });
    case "GET track": {
      const step = Number(url.searchParams.get("step") ?? 15);
      return json(await store.getTrack(id, Number.isFinite(step) ? step : 15), 200, { "Cache-Control": "no-store" });
    }
    case "GET photos":
      return json(await store.getPhotos(id), 200, { "Cache-Control": "no-store" });
    case "GET photos/:sub": {
      const img = V.PHOTO_RE.test(sub!) ? await store.getPhotoImage(id, sub!, url.searchParams.has("thumb")) : null;
      if (!img) throw new HttpError(404, "Foto no encontrada");
      return new Response(img, {
        headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" },
      });
    }
    case "GET ws": {
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") throw new HttpError(426, "Se esperaba WebSocket");
      const { socket, response } = Deno.upgradeWebSocket(req, { idleTimeout: 60 });
      socket.onopen = async () => {
        await store.join(id, socket);
        socket.send(JSON.stringify({ type: "state", state: await store.getState(id) }));
      };
      socket.onmessage = async (e) => {
        if (e.data === "ping") socket.send("pong");
        else if (e.data === "state") socket.send(JSON.stringify({ type: "state", state: await store.getState(id) }));
      };
      return response;
    }

    case "POST positions":
      auth(req, env("EMITTER_TOKEN"));
      return json({ ok: true, ...(await store.addPositions(id, V.positions(await readJson(req)))) });

    case "POST photos": {
      auth(req, env("EMITTER_TOKEN"));
      const photo = V.photo(await readJson(req));
      if (!(await store.addPhoto(id, photo))) throw new HttpError(409, `Límite de ${V.MAX_PHOTOS} fotos alcanzado`);
      return json({ ok: true }, 201);
    }

    case "PUT meta":
      auth(req, env("ADMIN_TOKEN"));
      return json(await store.setMeta(id, await readJson(req)));
    case "PUT route":
      auth(req, env("ADMIN_TOKEN"));
      await store.setRoute(id, V.route(await readJson(req)));
      return json({ ok: true });
    case "POST notices":
      auth(req, env("ADMIN_TOKEN"), env("EMITTER_TOKEN"));
      return json(await store.addNotice(id, V.notice(await readJson(req))), 201);
    case "DELETE notices/:sub":
      auth(req, env("ADMIN_TOKEN"));
      if (!(await store.deleteNotice(id, sub!))) throw new HttpError(404, "Aviso no encontrado");
      return json({ ok: true });
    case "DELETE photos/:sub":
      auth(req, env("ADMIN_TOKEN"));
      if (!(await store.deletePhoto(id, sub!))) throw new HttpError(404, "Foto no encontrada");
      return json({ ok: true });
    case "POST reset":
      auth(req, env("ADMIN_TOKEN"));
      await store.resetTrack(id);
      return json({ ok: true });
  }
  throw new HttpError(404, "No encontrado");
}

// ---------- web estática ----------

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8",
  json: "application/json", webmanifest: "application/manifest+json", png: "image/png", svg: "image/svg+xml",
  ico: "image/x-icon", txt: "text/plain; charset=utf-8",
};

async function serveStatic(pathname: string): Promise<Response> {
  let rel = decodeURIComponent(pathname).replace(/^\/+/, "");
  if (rel === "" || rel.endsWith("/")) rel += "index.html";
  if (rel.split("/").some((s) => s === ".." || s.startsWith("."))) return new Response("No encontrado", { status: 404 });
  try {
    const file = await Deno.open(new URL(rel, WEB_ROOT));
    const ext = rel.split(".").pop()!.toLowerCase();
    const cache = ext === "png" || rel.startsWith("vendor/") ? "public, max-age=86400" : "no-cache";
    return new Response(file.readable, { headers: { "Content-Type": TYPES[ext] ?? "application/octet-stream", "Cache-Control": cache } });
  } catch {
    return new Response("No encontrado", { status: 404 });
  }
}

// ---------- utilidades ----------

function auth(req: Request, ...tokens: string[]) {
  const got = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!tokens.some((t) => t && safeEqual(got, t))) throw new HttpError(401, "No autorizado");
}

function safeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a), eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}

async function readJson(req: Request): Promise<any> {
  if (Number(req.headers.get("Content-Length") ?? 0) > 2_000_000) throw new HttpError(413, "Cuerpo demasiado grande");
  try {
    return await req.json();
  } catch {
    throw new V.BadRequest("JSON no válido");
  }
}

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("Origin");
  const allowed = (env("ALLOWED_ORIGINS") || "*").split(",").map((s) => s.trim());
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

if (import.meta.main) Deno.serve(handler);
