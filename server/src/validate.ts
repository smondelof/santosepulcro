import type { LatLon, Meta, Notice, PhotoUpload, Position, Route, Status, Waypoint } from "./types.ts";

export class BadRequest extends Error {}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const optNum = (v: unknown, min: number, max: number) =>
  isNum(v) && v >= min && v <= max ? v : undefined;
const isIso = (v: unknown) => typeof v === "string" && !Number.isNaN(Date.parse(v));

export const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function latLon(v: any, what = "punto"): LatLon {
  if (!v || !isNum(v.lat) || !isNum(v.lon) || Math.abs(v.lat) > 90 || Math.abs(v.lon) > 180)
    throw new BadRequest(`${what}: lat/lon no válidos`);
  return { lat: v.lat, lon: v.lon };
}

export function position(v: any): Position {
  const p = latLon(v, "posición");
  if (!isNum(v.ts) || v.ts < 1.6e12 || v.ts > Date.now() + 60_000)
    throw new BadRequest("posición: ts no válido (milisegundos)");
  return {
    ...p,
    ts: Math.round(v.ts),
    acc: optNum(v.acc, 0, 10_000),
    speed: optNum(v.speed, 0, 100),
    heading: optNum(v.heading, 0, 360),
    battery: optNum(v.battery, 0, 100),
  };
}

export function positions(body: any): Position[] {
  const arr = Array.isArray(body) ? body : Array.isArray(body?.positions) ? body.positions : [body];
  if (arr.length === 0 || arr.length > 2000) throw new BadRequest("entre 1 y 2000 posiciones");
  return arr.map(position);
}

export function route(v: any): Route {
  if (!v || !Array.isArray(v.path) || v.path.length < 2 || v.path.length > 20_000)
    throw new BadRequest("path: se necesitan entre 2 y 20000 puntos");
  const path = v.path.map((p: any, i: number) => latLon(p, `path[${i}]`));
  const wpsIn = Array.isArray(v.waypoints) ? v.waypoints : [];
  if (wpsIn.length > 200) throw new BadRequest("demasiados puntos destacados");
  const waypoints: Waypoint[] = wpsIn.map((w: any, i: number) => {
    const ll = latLon(w, `waypoints[${i}]`);
    if (typeof w.name !== "string" || !w.name.trim()) throw new BadRequest(`waypoints[${i}]: falta name`);
    if (w.scheduled !== undefined && !isIso(w.scheduled))
      throw new BadRequest(`waypoints[${i}]: scheduled debe ser fecha ISO`);
    if (w.img !== undefined && (typeof w.img !== "string" || w.img.length > 300 || /^(javascript|data):/i.test(w.img)))
      throw new BadRequest(`waypoints[${i}]: img no válida`);
    const out: Waypoint = {
      ...ll,
      id: typeof w.id === "string" && w.id ? w.id.slice(0, 40) : `wp${i + 1}`,
      name: w.name.trim().slice(0, 120),
      scheduled: w.scheduled,
    };
    if (w.poi === true) out.poi = true;
    if (typeof w.info === "string" && w.info.trim()) out.info = w.info.trim().slice(0, 2000);
    if (w.img) out.img = w.img;
    return out;
  });
  return { path, waypoints };
}

const STATUSES: Status[] = ["scheduled", "live", "paused", "finished", "cancelled"];

export function meta(v: any, prev: Meta): Meta {
  const out = { ...prev };
  if (v?.name !== undefined) {
    if (typeof v.name !== "string" || !v.name.trim()) throw new BadRequest("name no válido");
    out.name = v.name.trim().slice(0, 120);
  }
  if (v?.description !== undefined) {
    if (v.description !== null && typeof v.description !== "string") throw new BadRequest("description no válida");
    out.description = v.description ? String(v.description).trim().slice(0, 3000) : undefined;
  }
  if (v?.startsAt !== undefined) {
    if (v.startsAt !== null && !isIso(v.startsAt)) throw new BadRequest("startsAt debe ser fecha ISO");
    out.startsAt = v.startsAt ?? undefined;
  }
  if (v?.status !== undefined) {
    if (!STATUSES.includes(v.status)) throw new BadRequest(`status: ${STATUSES.join(", ")}`);
    out.status = v.status;
  }
  if (v?.hidden !== undefined) {
    if (typeof v.hidden !== "boolean") throw new BadRequest("hidden no válido");
    out.hidden = v.hidden || undefined;
  }
  return out;
}

export function notice(v: any): Omit<Notice, "id" | "createdAt"> {
  if (typeof v?.text !== "string" || !v.text.trim() || v.text.length > 500)
    throw new BadRequest("text: entre 1 y 500 caracteres");
  return { text: v.text.trim(), level: v.level === "warning" ? "warning" : "info" };
}

export const PHOTO_RE = /^[a-z0-9-]{8,40}$/;
export const MAX_PHOTOS = 300; // por procesión
const MAX_FULL = 1_300_000; // una fila de SQLite en Durable Objects admite 2 MB
const MAX_THUMB = 60_000; // un valor de Deno KV admite 64 KiB

function jpeg(v: unknown, max: number, what: string): Uint8Array<ArrayBuffer> {
  if (typeof v !== "string" || v.length > Math.ceil(max / 3) * 4 + 4) throw new BadRequest(`${what}: falta o es demasiado grande`);
  let bin: string;
  try {
    bin = atob(v);
  } catch {
    throw new BadRequest(`${what}: base64 no válido`);
  }
  const out = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  if (out.length < 4 || out[0] !== 0xff || out[1] !== 0xd8 || out[2] !== 0xff) throw new BadRequest(`${what}: no es un JPEG`);
  return out;
}

/** {id, ts, lat?, lon?, full, thumb}, con las imágenes en base64. El id lo pone el móvil para poder reintentar sin duplicar. */
export function photo(v: any): PhotoUpload {
  if (typeof v?.id !== "string" || !PHOTO_RE.test(v.id)) throw new BadRequest("foto: id no válido");
  if (!isNum(v.ts) || v.ts < 1.6e12) throw new BadRequest("foto: ts no válido (milisegundos)");
  return {
    id: v.id,
    ts: Math.min(Math.round(v.ts), Date.now()),
    ...(v.lat !== undefined || v.lon !== undefined ? latLon(v, "foto") : {}),
    full: jpeg(v.full, MAX_FULL, "full"),
    thumb: jpeg(v.thumb, MAX_THUMB, "thumb"),
  };
}

/** Versión de la lista de fotos (la más reciente primero). */
export const photosVer = (count: number, lastAdded: number) => `${count}-${lastAdded}`;
