import { DurableObject } from "cloudflare:workers";
import { computeProgress, cumulative, project, type TrackSample } from "../src/geo.ts";
import type { Meta, Notice, Photo, PhotoUpload, Position, PublicState, Route } from "../src/types.ts";
import type { IndexEntry } from "../src/summary.ts";
import { DEFAULT_NOTIFY, dueMessages, EMPTY_LOG, nextCheck, noticeMessage, statusMessage, type Message, type NotifyConfig, type NotifyLog } from "../src/notify.ts";
import { generateVapid, sendPush, vapidJwt, type PushSub, type VapidKeys } from "../src/push.ts";
import * as V from "../src/validate.ts";

export interface Env {
  PROCESSION: DurableObjectNamespace<Procession>;
  EMITTER_TOKEN: string;
  ADMIN_TOKEN: string;
  ALLOWED_ORIGINS: string;
  BASE_PATH?: string;
  ASSETS: Fetcher;
}

const STALE_MS = 2 * 60_000; // sin datos del emisor durante 2 min => "señal perdida"
const SPEED_WINDOW_MS = 10 * 60_000; // ventana para la velocidad media
const MAX_SUBS = 20_000; // seguidores con notificaciones por procesión
const SEND_BATCH = 40; // el plan gratuito de Cloudflare admite 50 peticiones externas por ejecución
const SEND_MAX = 48;
const JWT_REUSE_MS = 6 * 3600_000; // la firma vale 12 h
const MAX_ACC = 150; // posiciones con peor precisión no mueven el paso

/**
 * Un Durable Object por procesión: guarda recorrido, horario, avisos y el rastro GPS,
 * y reparte el estado a los espectadores por WebSocket (con hibernación).
 * La instancia llamada "__index" guarda además la lista de procesiones.
 */
export class Procession extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS positions (
      ts INTEGER PRIMARY KEY, lat REAL NOT NULL, lon REAL NOT NULL,
      acc REAL, speed REAL, heading REAL, battery REAL, along REAL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS subs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL
    )`);
    // Mensajes por repartir; last = último seguidor al que ya se le ha enviado.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT, msg TEXT NOT NULL, created INTEGER NOT NULL, last INTEGER NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS photos (
      id TEXT PRIMARY KEY, ts INTEGER NOT NULL, added INTEGER NOT NULL, lat REAL, lon REAL,
      full BLOB NOT NULL, thumb BLOB NOT NULL
    )`);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // ---------- lectura ----------

  private async id(): Promise<string> {
    return (await this.ctx.storage.get<string>("id")) ?? "";
  }

  async getMeta(): Promise<Meta> {
    return (await this.ctx.storage.get<Meta>("meta")) ?? { name: await this.id(), status: "scheduled" };
  }

  async getRoute(): Promise<Route> {
    return (await this.ctx.storage.get<Route>("route")) ?? { path: [], waypoints: [] };
  }

  private async getNotices(): Promise<Notice[]> {
    return (await this.ctx.storage.get<Notice[]>("notices")) ?? [];
  }

  private latest(): (Position & { along: number | null }) | null {
    const rows = this.sql
      .exec("SELECT * FROM positions WHERE acc IS NULL OR acc <= ? ORDER BY ts DESC LIMIT 1", MAX_ACC)
      .toArray();
    return rows.length ? (rowToPos(rows[0]) as Position & { along: number | null }) : null;
  }

  private history(until: number): TrackSample[] {
    return this.sql
      .exec(
        "SELECT ts, along FROM positions WHERE along IS NOT NULL AND ts >= ? AND ts <= ? ORDER BY ts",
        until - SPEED_WINDOW_MS,
        until,
      )
      .toArray()
      .map((r) => ({ ts: r.ts as number, along: r.along as number }));
  }

  async getState(): Promise<PublicState> {
    const now = Date.now();
    const [meta, route, notices] = await Promise.all([this.getMeta(), this.getRoute(), this.getNotices()]);
    const last = this.latest();
    const position: Position | null = last ? stripAlong(last) : null;
    const progress = computeProgress(
      route,
      position,
      last ? this.history(last.ts) : [],
      now,
      last?.along ?? undefined,
    );
    return {
      id: await this.id(),
      meta,
      position,
      progress,
      notices,
      photosVer: this.photosVer(),
      stale: !last || now - last.ts > STALE_MS,
      serverTime: now,
    };
  }

  /** Rastro recorrido (reducido a un punto cada `stepS` segundos). */
  async getTrack(stepS = 15): Promise<[number, number, number][]> {
    return this.sql
      .exec(
        `SELECT MIN(ts) AS ts, lat, lon FROM positions WHERE acc IS NULL OR acc <= ?
         GROUP BY ts / ? ORDER BY ts`,
        MAX_ACC,
        Math.max(1, stepS) * 1000,
      )
      .toArray()
      .map((r) => [r.ts as number, r.lat as number, r.lon as number]);
  }

  private photosVer(): string {
    const r = this.sql.exec("SELECT COUNT(*) AS n, MAX(added) AS last FROM photos").one();
    return V.photosVer(r.n as number, (r.last as number) ?? 0);
  }

  async getPhotos(): Promise<Photo[]> {
    return this.sql.exec("SELECT id, ts, lat, lon FROM photos ORDER BY ts DESC").toArray().map((r) => ({
      id: r.id as string,
      ts: r.ts as number,
      ...(r.lat !== null ? { lat: r.lat as number, lon: r.lon as number } : {}),
    }));
  }

  async getPhotoImage(phid: string, thumb: boolean): Promise<ArrayBuffer | null> {
    const rows = this.sql.exec(`SELECT ${thumb ? "thumb" : "full"} AS img FROM photos WHERE id = ?`, phid).toArray();
    return rows.length ? (rows[0].img as ArrayBuffer) : null;
  }

  // ---------- escritura ----------

  /** Devuelve false si ya no caben más fotos. Repetir el mismo id no duplica. */
  async addPhoto(p: PhotoUpload): Promise<boolean> {
    if (this.sql.exec("SELECT 1 FROM photos WHERE id = ?", p.id).toArray().length) return true;
    if ((this.sql.exec("SELECT COUNT(*) AS n FROM photos").one().n as number) >= V.MAX_PHOTOS) return false;
    this.sql.exec(
      "INSERT INTO photos (id, ts, added, lat, lon, full, thumb) VALUES (?, ?, ?, ?, ?, ?, ?)",
      p.id, p.ts, Date.now(), p.lat ?? null, p.lon ?? null, p.full, p.thumb,
    );
    await this.broadcast();
    return true;
  }

  async deletePhoto(phid: string): Promise<boolean> {
    if (this.sql.exec("DELETE FROM photos WHERE id = ?", phid).rowsWritten === 0) return false;
    await this.broadcast();
    return true;
  }

  async init(id: string): Promise<void> {
    if (!(await this.ctx.storage.get("id"))) await this.ctx.storage.put("id", id);
  }

  /** Recibe una o varias posiciones (el emisor reenvía en lote lo que acumuló sin cobertura). */
  async addPositions(list: Position[]): Promise<{ accepted: number; status: Meta["status"] }> {
    const route = await this.getRoute();
    const cum = route.path.length >= 2 ? cumulative(route.path) : null;
    let hint = this.latest()?.along ?? undefined;
    let accepted = 0;
    for (const p of [...list].sort((a, b) => a.ts - b.ts)) {
      let along: number | null = null;
      if (cum && (p.acc === undefined || p.acc <= MAX_ACC)) {
        along = project(p, route.path, cum, hint).along;
        hint = along;
      }
      const r = this.sql.exec(
        `INSERT OR IGNORE INTO positions (ts, lat, lon, acc, speed, heading, battery, along)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        p.ts, p.lat, p.lon, p.acc ?? null, p.speed ?? null, p.heading ?? null, p.battery ?? null, along,
      );
      accepted += r.rowsWritten > 0 ? 1 : 0;
    }
    const meta = await this.getMeta();
    if (accepted > 0) await this.broadcast();
    return { accepted, status: meta.status };
  }

  async setMeta(patch: unknown): Promise<Meta> {
    const prev = await this.getMeta();
    const meta = V.meta(patch, prev);
    await this.ctx.storage.put("meta", meta);
    // Empieza la marcha: los puntos vuelven a avisarse y el estado periódico cuenta desde ahora.
    if (meta.status === "live" && prev.status !== "live" && prev.status !== "paused") {
      await this.ctx.storage.put("notifyLog", { ...(await this.getLog()), points: [], lastEvery: Date.now() });
    }
    const m = statusMessage(meta.name, prev.status, meta.status);
    if (m && !meta.hidden && (await this.getNotify()).statusChanges) this.enqueue(m);
    await this.broadcast();
    await this.schedule();
    return meta;
  }

  async setRoute(route: Route): Promise<void> {
    await this.ctx.storage.put("route", route);
    // Recalcula el avance de las posiciones ya guardadas con el nuevo trazado.
    const cum = route.path.length >= 2 ? cumulative(route.path) : null;
    let hint: number | undefined;
    for (const r of this.sql.exec("SELECT ts, lat, lon, acc FROM positions ORDER BY ts").toArray()) {
      let along: number | null = null;
      if (cum && (r.acc === null || (r.acc as number) <= MAX_ACC)) {
        along = project({ lat: r.lat as number, lon: r.lon as number }, route.path, cum, hint).along;
        hint = along;
      }
      this.sql.exec("UPDATE positions SET along = ? WHERE ts = ?", along, r.ts);
    }
    await this.broadcast({ type: "route" });
  }

  async addNotice(n: Omit<Notice, "id" | "createdAt">): Promise<Notice> {
    const notice: Notice = { ...n, id: crypto.randomUUID().slice(0, 8), createdAt: Date.now() };
    const list = [notice, ...(await this.getNotices())].slice(0, 50);
    await this.ctx.storage.put("notices", list);
    this.enqueue(noticeMessage((await this.getMeta()).name, notice));
    await this.broadcast();
    await this.schedule();
    return notice;
  }

  async deleteNotice(nid: string): Promise<boolean> {
    const list = await this.getNotices();
    const next = list.filter((n) => n.id !== nid);
    await this.ctx.storage.put("notices", next);
    if (next.length !== list.length) await this.broadcast();
    return next.length !== list.length;
  }

  /** Borra el rastro GPS (p. ej. tras una prueba). Recorrido, horario y avisos se conservan. */
  async resetTrack(): Promise<void> {
    this.sql.exec("DELETE FROM positions");
    await this.ctx.storage.put("notifyLog", { ...(await this.getLog()), points: [] });
    await this.broadcast();
  }

  // ---------- notificaciones ----------

  async getNotify(): Promise<NotifyConfig> {
    return { ...DEFAULT_NOTIFY, ...(await this.ctx.storage.get<Partial<NotifyConfig>>("notify")) };
  }

  async notifyInfo(): Promise<NotifyConfig & { followers: number }> {
    return { ...(await this.getNotify()), followers: this.followers() };
  }

  async setNotify(patch: unknown): Promise<NotifyConfig & { followers: number }> {
    await this.ctx.storage.put("notify", V.notify(patch, await this.getNotify()));
    await this.schedule();
    return this.notifyInfo();
  }

  private async getLog(): Promise<NotifyLog> {
    return (await this.ctx.storage.get<NotifyLog>("notifyLog")) ?? EMPTY_LOG;
  }

  private followers(): number {
    return this.sql.exec("SELECT COUNT(*) AS n FROM subs").one().n as number;
  }

  /** Apunta un móvil. `site` identifica al remitente ante los servicios push. */
  async subscribe(s: PushSub, site: string): Promise<"ok" | "missing" | "full"> {
    if (!(await this.ctx.storage.get("meta"))) return "missing";
    if (this.followers() >= MAX_SUBS) return "full";
    this.sql.exec(
      `INSERT INTO subs (endpoint, p256dh, auth) VALUES (?, ?, ?)
       ON CONFLICT (endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth`,
      s.endpoint, s.p256dh, s.auth,
    );
    await this.ctx.storage.put("site", site);
    await this.schedule();
    return "ok";
  }

  async unsubscribe(endpoint: string): Promise<void> {
    this.sql.exec("DELETE FROM subs WHERE endpoint = ?", endpoint);
  }

  private enqueue(m: Message): void {
    if (this.followers() > 0) this.sql.exec("INSERT INTO outbox (msg, created, last) VALUES (?, ?, 0)", JSON.stringify(m), Date.now());
  }

  /** Programa el próximo despertar: ya mismo si hay envíos pendientes, o cuando toque el siguiente aviso. */
  private async schedule(): Promise<void> {
    const now = Date.now();
    let at: number | null = null;
    if (this.sql.exec("SELECT 1 FROM outbox LIMIT 1").toArray().length) at = now;
    else if (this.followers() > 0) at = nextCheck(await this.getState(), await this.getNotify(), await this.getLog(), now);
    if (at === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(at);
  }

  async alarm(): Promise<void> {
    if (this.followers() > 0) {
      const { messages, log } = dueMessages(await this.getState(), await this.getNotify(), await this.getLog(), Date.now());
      if (messages.length) {
        await this.ctx.storage.put("notifyLog", log);
        for (const m of messages) this.enqueue(m);
      }
    }
    try {
      await this.deliver();
    } finally {
      await this.schedule();
    }
  }

  /** Reparte una tanda del mensaje más antiguo; si quedan seguidores, sigue en el próximo despertar. */
  private async deliver(): Promise<void> {
    const row = this.sql.exec("SELECT * FROM outbox ORDER BY id LIMIT 1").toArray()[0];
    if (!row) return;
    const m = JSON.parse(row.msg as string) as Message;
    const ttl = m.ttl - Math.round((Date.now() - (row.created as number)) / 1000);
    const subs = ttl > 0
      ? this.sql.exec("SELECT * FROM subs WHERE id > ? ORDER BY id LIMIT ?", row.last, SEND_BATCH).toArray()
      : [];
    if (subs.length) {
      const id = await this.id();
      const keys = await this.vapidKeys();
      const payload = JSON.stringify({ title: m.title, body: m.body, tag: `${id}-${m.tag}`, p: id });
      const jwts = new Map<string, string>();
      for (const s of subs) {
        const aud = new URL(s.endpoint as string).origin;
        if (!jwts.has(aud)) jwts.set(aud, await this.jwt(keys, aud));
      }
      // Cuenta la tanda entera para que los reintentos no superen el límite de peticiones.
      let sent = subs.length;
      const send = async (s: Record<string, SqlStorageValue>) => {
        const sub = s as unknown as PushSub;
        const go = () => sendPush(sub, payload, { ...m, ttl }, jwts.get(new URL(sub.endpoint).origin)!, keys.publicKey);
        let code = await go();
        if ((code === 0 || code === 429 || code >= 500) && sent++ < SEND_MAX) code = await go();
        // El móvil ha desinstalado la app o retirado el permiso.
        if (code === 404 || code === 410) await this.unsubscribe(sub.endpoint);
        else if (code < 200 || code >= 300) console.warn("push", new URL(sub.endpoint).hostname, code);
      };
      await Promise.all(subs.map((s) => send(s).catch((e) => console.warn("push", e))));
    }
    if (subs.length < SEND_BATCH) this.sql.exec("DELETE FROM outbox WHERE id = ?", row.id);
    else this.sql.exec("UPDATE outbox SET last = ? WHERE id = ?", subs[subs.length - 1].id, row.id);
  }

  private async jwt(keys: VapidKeys, aud: string): Promise<string> {
    const k = `jwt:${aud}`;
    const old = await this.ctx.storage.get<{ t: number; jwt: string }>(k);
    if (old && Date.now() - old.t < JWT_REUSE_MS) return old.jwt;
    const jwt = await vapidJwt(keys, aud, (await this.ctx.storage.get<string>("site")) ?? "https://localhost");
    await this.ctx.storage.put(k, { t: Date.now(), jwt });
    return jwt;
  }

  private async vapidKeys(): Promise<VapidKeys> {
    const own = await this.ctx.storage.get<VapidKeys>("vapid");
    if (own) return own;
    const keys = await this.env.PROCESSION.get(this.env.PROCESSION.idFromName("__index")).indexVapid();
    await this.ctx.storage.put("vapid", keys);
    return keys;
  }

  // ---------- índice (solo en la instancia "__index") ----------

  async indexGet(): Promise<IndexEntry[]> {
    return (await this.ctx.storage.get<IndexEntry[]>("list")) ?? [];
  }

  /** Claves del servidor para las notificaciones: se crean solas la primera vez. */
  async indexVapid(): Promise<VapidKeys> {
    return this.ctx.blockConcurrencyWhile(async () => {
      let keys = await this.ctx.storage.get<VapidKeys>("vapid");
      if (!keys) await this.ctx.storage.put("vapid", (keys = await generateVapid()));
      return keys;
    });
  }

  async indexUpsert(e: IndexEntry): Promise<void> {
    const list = ((await this.ctx.storage.get<IndexEntry[]>("list")) ?? []).filter((x) => x.id !== e.id);
    list.push(e);
    list.sort((a, b) => (a.startsAt ?? "").localeCompare(b.startsAt ?? "") || a.id.localeCompare(b.id));
    await this.ctx.storage.put("list", list);
  }

  // ---------- tiempo real ----------

  async fetch(req: Request): Promise<Response> {
    if (req.headers.get("Upgrade") !== "websocket") return new Response("Se esperaba WebSocket", { status: 426 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].send(JSON.stringify({ type: "state", state: await this.getState() }));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer): Promise<void> {
    if (msg === "state") ws.send(JSON.stringify({ type: "state", state: await this.getState() }));
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 ? 1000 : code, "bye");
    } catch {}
  }

  private async broadcast(extra?: { type: string }): Promise<void> {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return;
    const msgs = [JSON.stringify({ type: "state", state: await this.getState() })];
    if (extra) msgs.unshift(JSON.stringify(extra));
    for (const ws of sockets) {
      try {
        for (const m of msgs) ws.send(m);
      } catch {}
    }
  }
}

function rowToPos(r: Record<string, SqlStorageValue>) {
  const p: any = { ts: r.ts, lat: r.lat, lon: r.lon, along: r.along };
  for (const k of ["acc", "speed", "heading", "battery"]) if (r[k] !== null) p[k] = r[k];
  return p;
}

function stripAlong(p: Position & { along: number | null }): Position {
  const { along: _a, ...rest } = p;
  return rest;
}
