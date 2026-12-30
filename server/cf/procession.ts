import { DurableObject } from "cloudflare:workers";
import { computeProgress, cumulative, project, type TrackSample } from "../src/geo.ts";
import type { Meta, Notice, Photo, PhotoUpload, Position, PublicState, Route } from "../src/types.ts";
import type { IndexEntry } from "../src/summary.ts";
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
    const meta = V.meta(patch, await this.getMeta());
    await this.ctx.storage.put("meta", meta);
    await this.broadcast();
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
    await this.broadcast();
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
    await this.broadcast();
  }

  // ---------- índice (solo en la instancia "__index") ----------

  async indexGet(): Promise<IndexEntry[]> {
    return (await this.ctx.storage.get<IndexEntry[]>("list")) ?? [];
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
