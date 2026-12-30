// Almacenamiento en Deno KV y tiempo real entre instancias (kv.watch).
import { computeProgress, cumulative, project, type TrackSample } from "./geo.ts";
import type { LatLon, Meta, Notice, Photo, PhotoUpload, Position, PublicState, Route, Waypoint } from "./types.ts";
import type { IndexEntry } from "./summary.ts";
import * as V from "./validate.ts";

const STALE_MS = 2 * 60_000; // sin datos del emisor en 2 min => "sin señal"
const SPEED_WINDOW_MS = 10 * 60_000; // ventana de la velocidad media
const MAX_ACC = 150; // posiciones con peor precisión no mueven el paso
const PHOTO_CHUNK = 60_000; // bytes de imagen por clave
const CHUNK = 1000; // puntos del trazado por clave (límite de 64 KiB por valor)

type StoredPos = Position & { along: number | null };

export class Store {
  constructor(private kv: Deno.Kv) {}

  // ---------- lectura ----------

  async getMeta(id: string): Promise<Meta> {
    return (await this.kv.get<Meta>(["p", id, "meta"])).value ?? { name: id, status: "scheduled" };
  }

  async getRoute(id: string): Promise<Route> {
    const head = (await this.kv.get<{ chunks: number; waypoints: Waypoint[] }>(["p", id, "route"])).value;
    if (!head) return { path: [], waypoints: [] };
    const keys = Array.from({ length: head.chunks }, (_, i) => ["p", id, "routeChunk", i]);
    const path: LatLon[] = [];
    for (let i = 0; i < keys.length; i += 10) {
      for (const r of await this.kv.getMany<LatLon[][]>(keys.slice(i, i + 10))) path.push(...(r.value ?? []));
    }
    return { path, waypoints: head.waypoints };
  }

  private async getNotices(id: string): Promise<Notice[]> {
    return (await this.kv.get<Notice[]>(["p", id, "notices"])).value ?? [];
  }

  private async latest(id: string): Promise<StoredPos | null> {
    return (await this.kv.get<StoredPos>(["p", id, "last"])).value;
  }

  private async history(id: string, until: number): Promise<TrackSample[]> {
    const out: TrackSample[] = [];
    const it = this.kv.list<StoredPos>({ start: ["p", id, "pos", until - SPEED_WINDOW_MS], end: ["p", id, "pos", until + 1] });
    for await (const e of it) if (e.value.along !== null) out.push({ ts: e.value.ts, along: e.value.along });
    return out;
  }

  async getState(id: string): Promise<PublicState> {
    const now = Date.now();
    const [meta, route, notices, last, photos] = await Promise.all([
      this.getMeta(id), this.getRoute(id), this.getNotices(id), this.latest(id), this.photoList(id),
    ]);
    let position: Position | null = null;
    if (last) {
      const { along: _a, ...rest } = last;
      position = rest;
    }
    const progress = computeProgress(route, position, last ? await this.history(id, last.ts) : [], now, last?.along ?? undefined);
    return { id, meta, position, progress, notices, photosVer: V.photosVer(photos.list.length, photos.added), stale: !last || now - last.ts > STALE_MS, serverTime: now };
  }

  /** Rastro recorrido, un punto cada `stepS` segundos. */
  async getTrack(id: string, stepS = 15): Promise<[number, number, number][]> {
    const out: [number, number, number][] = [];
    const step = Math.max(1, stepS) * 1000;
    let lastBucket = -1;
    for await (const e of this.kv.list<StoredPos>({ prefix: ["p", id, "pos"] })) {
      const p = e.value;
      if (p.acc !== undefined && p.acc > MAX_ACC) continue;
      const b = Math.floor(p.ts / step);
      if (b !== lastBucket) out.push([p.ts, p.lat, p.lon]);
      lastBucket = b;
    }
    return out;
  }

  private async photoList(id: string): Promise<{ list: Photo[]; added: number }> {
    return (await this.kv.get<{ list: Photo[]; added: number }>(["p", id, "photos"])).value ?? { list: [], added: 0 };
  }

  async getPhotos(id: string): Promise<Photo[]> {
    return (await this.photoList(id)).list;
  }

  async getPhotoImage(id: string, phid: string, thumb: boolean): Promise<Uint8Array<ArrayBuffer> | null> {
    const parts: Uint8Array[] = [];
    for await (const e of this.kv.list<Uint8Array>({ prefix: ["p", id, thumb ? "photoThumb" : "photoFull", phid] })) parts.push(e.value);
    if (!parts.length) return null;
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }

  // ---------- escritura ----------

  /** Cambia la lista de fotos sin perder cambios simultáneos. `fn` devuelve null para no tocarla. */
  private async editPhotos(id: string, fn: (list: Photo[]) => Photo[] | null, added?: number): Promise<boolean> {
    while (true) {
      const cur = await this.kv.get<{ list: Photo[]; added: number }>(["p", id, "photos"]);
      const list = fn(cur.value?.list ?? []);
      if (!list) return false;
      const value = { list, added: added ?? cur.value?.added ?? 0 };
      if ((await this.kv.atomic().check(cur).set(["p", id, "photos"], value).commit()).ok) return true;
    }
  }

  private async deletePhotoData(id: string, phid: string): Promise<void> {
    for (const kind of ["photoFull", "photoThumb"])
      for await (const e of this.kv.list({ prefix: ["p", id, kind, phid] })) await this.kv.delete(e.key);
  }

  /** Devuelve false si ya no caben más fotos. Repetir el mismo id no duplica. */
  async addPhoto(id: string, p: PhotoUpload): Promise<boolean> {
    const { full, thumb, ...info } = p;
    const before = await this.getPhotos(id);
    if (before.some((x) => x.id === p.id)) return true;
    if (before.length >= V.MAX_PHOTOS) return false;
    // Primero las imágenes (en trozos: 64 KiB por valor) y al final la lista, que es lo que las hace visibles.
    for (let i = 0; i * PHOTO_CHUNK < full.length; i++)
      await this.kv.set(["p", id, "photoFull", p.id, i], full.slice(i * PHOTO_CHUNK, (i + 1) * PHOTO_CHUNK));
    await this.kv.set(["p", id, "photoThumb", p.id, 0], thumb);
    await this.editPhotos(id, (l) => [info, ...l.filter((x) => x.id !== p.id)].sort((a, b) => b.ts - a.ts), Date.now());
    await this.bump(id);
    return true;
  }

  async deletePhoto(id: string, phid: string): Promise<boolean> {
    if (!(await this.editPhotos(id, (l) => (l.some((x) => x.id === phid) ? l.filter((x) => x.id !== phid) : null)))) return false;
    await this.deletePhotoData(id, phid);
    await this.bump(id);
    return true;
  }

  /** Avisa a todas las instancias de que el estado de la procesión ha cambiado. */
  private async bump(id: string, kind: "state" | "route" = "state") {
    await this.kv.set(["p", id, "ver"], { t: Date.now(), kind, r: Math.random() });
  }

  async addPositions(id: string, list: Position[]): Promise<{ accepted: number; status: Meta["status"] }> {
    const route = await this.getRoute(id);
    const cum = route.path.length >= 2 ? cumulative(route.path) : null;
    let last = await this.latest(id);
    let hint = last?.along ?? undefined;
    let accepted = 0;
    const sorted = [...list].sort((a, b) => a.ts - b.ts);
    for (let i = 0; i < sorted.length; i += 100) {
      const op = this.kv.atomic();
      for (const p of sorted.slice(i, i + 100)) {
        const good = p.acc === undefined || p.acc <= MAX_ACC;
        let along: number | null = null;
        if (cum && good) {
          along = project(p, route.path, cum, hint).along;
          hint = along;
        }
        const sp: StoredPos = { ...p, along };
        op.set(["p", id, "pos", p.ts], sp);
        if (good && (!last || p.ts >= last.ts)) last = sp;
        accepted++;
      }
      if (last) op.set(["p", id, "last"], last);
      await op.commit();
    }
    if (accepted) await this.bump(id);
    return { accepted, status: (await this.getMeta(id)).status };
  }

  async setMeta(id: string, patch: unknown): Promise<Meta> {
    const meta = V.meta(patch, await this.getMeta(id));
    await this.kv.set(["p", id, "meta"], meta);
    await this.indexUpsert({ id, name: meta.name, status: meta.status, startsAt: meta.startsAt, hidden: meta.hidden });
    await this.bump(id);
    return meta;
  }

  async setRoute(id: string, route: Route): Promise<void> {
    const old = (await this.kv.get<{ chunks: number }>(["p", id, "route"])).value?.chunks ?? 0;
    const chunks = Math.ceil(route.path.length / CHUNK);
    for (let i = 0; i < chunks; i++) await this.kv.set(["p", id, "routeChunk", i], route.path.slice(i * CHUNK, (i + 1) * CHUNK));
    await this.kv.set(["p", id, "route"], { chunks, waypoints: route.waypoints });
    for (let i = chunks; i < old; i++) await this.kv.delete(["p", id, "routeChunk", i]);
    // Recalcula el avance de las posiciones guardadas con el nuevo trazado.
    const cum = route.path.length >= 2 ? cumulative(route.path) : null;
    let hint: number | undefined;
    let last: StoredPos | null = null;
    let op = this.kv.atomic(), n = 0;
    for await (const e of this.kv.list<StoredPos>({ prefix: ["p", id, "pos"] })) {
      const p = e.value;
      const good = p.acc === undefined || p.acc <= MAX_ACC;
      p.along = cum && good ? project(p, route.path, cum, hint).along : null;
      if (p.along !== null) hint = p.along;
      if (good) last = p;
      op.set(e.key, p);
      if (++n % 100 === 0) { await op.commit(); op = this.kv.atomic(); }
    }
    if (last) op.set(["p", id, "last"], last);
    await op.commit();
    await this.bump(id, "route");
  }

  async addNotice(id: string, n: Omit<Notice, "id" | "createdAt">): Promise<Notice> {
    const notice: Notice = { ...n, id: crypto.randomUUID().slice(0, 8), createdAt: Date.now() };
    await this.kv.set(["p", id, "notices"], [notice, ...(await this.getNotices(id))].slice(0, 50));
    await this.bump(id);
    return notice;
  }

  async deleteNotice(id: string, nid: string): Promise<boolean> {
    const list = await this.getNotices(id);
    const next = list.filter((n) => n.id !== nid);
    if (next.length === list.length) return false;
    await this.kv.set(["p", id, "notices"], next);
    await this.bump(id);
    return true;
  }

  /** Borra el rastro GPS (tras una prueba). Recorrido, horario y avisos se conservan. */
  async resetTrack(id: string): Promise<void> {
    let op = this.kv.atomic(), n = 0;
    for await (const e of this.kv.list({ prefix: ["p", id, "pos"] })) {
      op.delete(e.key);
      if (++n % 100 === 0) { await op.commit(); op = this.kv.atomic(); }
    }
    op.delete(["p", id, "last"]);
    await op.commit();
    await this.bump(id);
  }

  // ---------- índice ----------

  async indexGet(): Promise<IndexEntry[]> {
    return (await this.kv.get<IndexEntry[]>(["index", "list"])).value ?? [];
  }

  private async indexUpsert(e: IndexEntry): Promise<void> {
    const list = ((await this.kv.get<IndexEntry[]>(["index", "list"])).value ?? []).filter((x) => x.id !== e.id);
    list.push(e);
    list.sort((a, b) => (a.startsAt ?? "").localeCompare(b.startsAt ?? "") || a.id.localeCompare(b.id));
    await this.kv.set(["index", "list"], list);
  }

  // ---------- tiempo real ----------

  private rooms = new Map<string, { sockets: Set<WebSocket>; stop: () => void }>();

  /** Registra un espectador. Cada instancia vigila con kv.watch las procesiones que tiene abiertas. */
  async join(id: string, ws: WebSocket) {
    let room = this.rooms.get(id);
    if (!room) {
      const stream = this.kv.watch([["p", id, "ver"]]);
      const reader = stream.getReader();
      room = { sockets: new Set(), stop: () => reader.cancel().catch(() => {}) };
      this.rooms.set(id, room);
      const r = room;
      (async () => {
        let first = true;
        while (true) {
          const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
          if (done) break;
          if (first) { first = false; continue; } // el primer valor es el actual
          const kind = (value?.[0]?.value as { kind?: string } | null)?.kind;
          const msgs = [JSON.stringify({ type: "state", state: await this.getState(id) })];
          if (kind === "route") msgs.unshift(JSON.stringify({ type: "route" }));
          for (const s of r.sockets) {
            try { for (const m of msgs) s.send(m); } catch { /* socket cerrado */ }
          }
        }
      })();
    }
    room.sockets.add(ws);
    ws.addEventListener("close", () => {
      room!.sockets.delete(ws);
      if (room!.sockets.size === 0) { room!.stop(); this.rooms.delete(id); }
    });
  }
}
