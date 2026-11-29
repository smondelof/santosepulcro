import type { LatLon, Position, Progress, Route, WaypointEta } from "./types.ts";

const R = 6371008.8; // radio medio terrestre (m)
const rad = (d: number) => (d * Math.PI) / 180;

export function distance(a: LatLon, b: LatLon): number {
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Distancia acumulada en cada vértice del trazado. */
export function cumulative(path: LatLon[]): number[] {
  const out = [0];
  for (let i = 1; i < path.length; i++) out.push(out[i - 1] + distance(path[i - 1], path[i]));
  return out;
}

export interface Projection {
  along: number; // metros desde el inicio del trazado
  offset: number; // distancia perpendicular al trazado
}

/**
 * Proyecta un punto sobre el trazado. Si se da `hint` (último `along` conocido),
 * se prefieren tramos cercanos para que un recorrido que se cruza a sí mismo
 * no haga "saltar" la posición hacia atrás o hacia delante.
 */
export function project(p: LatLon, path: LatLon[], cum: number[], hint?: number): Projection {
  if (path.length === 0) return { along: 0, offset: 0 };
  if (path.length === 1) return { along: 0, offset: distance(p, path[0]) };

  const kx = R * Math.cos(rad(p.lat)) * (Math.PI / 180);
  const ky = R * (Math.PI / 180);
  let best: Projection | null = null;
  let bestScore = Infinity;

  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i];
    const b = path[i + 1];
    const ax = (a.lon - p.lon) * kx, ay = (a.lat - p.lat) * ky;
    const bx = (b.lon - p.lon) * kx, by = (b.lat - p.lat) * ky;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
    const cx = ax + t * dx, cy = ay + t * dy;
    const offset = Math.hypot(cx, cy);
    const along = cum[i] + t * (cum[i + 1] - cum[i]);
    // Penaliza candidatos lejos del último punto conocido (más atrás que 30 m o más de 400 m delante).
    let score = offset;
    if (hint !== undefined) {
      const d = along - hint;
      if (d < -30) score += (-d - 30) * 2;
      else if (d > 400) score += d - 400;
    }
    if (score < bestScore) {
      bestScore = score;
      best = { along, offset };
    }
  }
  return best!;
}

/** Hora prevista interpolada en un punto `along` a partir de los puntos con horario. */
function scheduledAt(along: number, sched: { along: number; t: number }[]): number | null {
  if (sched.length < 2) return null;
  let i = 0;
  while (i < sched.length - 2 && along > sched[i + 1].along) i++;
  const a = sched[i], b = sched[i + 1];
  if (b.along === a.along) return a.t;
  return a.t + ((along - a.along) / (b.along - a.along)) * (b.t - a.t);
}

export interface TrackSample {
  ts: number;
  along: number;
}

/**
 * Calcula el avance y las horas estimadas de paso.
 * - Con horario (≥2 puntos con hora): ETA = hora prevista + retraso actual.
 * - Sin horario: ETA = distancia restante / velocidad media de los últimos minutos.
 */
export function computeProgress(
  route: Route,
  pos: Position | null,
  history: TrackSample[],
  now: number,
  hint?: number,
): Progress | null {
  if (route.path.length < 2) return null;
  const cum = cumulative(route.path);
  const total = cum[cum.length - 1];

  const wps = route.waypoints.map((w) => ({
    w,
    along: project(w, route.path, cum).along,
    t: w.scheduled ? Date.parse(w.scheduled) : NaN,
  }));
  const sched = wps
    .filter((x) => !Number.isNaN(x.t))
    .map((x) => ({ along: x.along, t: x.t }))
    .sort((a, b) => a.along - b.along);

  const proj = pos ? project(pos, route.path, cum, hint) : null;
  const along = proj?.along ?? 0;

  // Velocidad media sobre el trazado en la ventana de historial recibida.
  let speed: number | null = null;
  if (history.length >= 2) {
    const first = history[0], last = history[history.length - 1];
    const dt = (last.ts - first.ts) / 1000;
    if (dt >= 60) speed = Math.max(0, (last.along - first.along) / dt);
  }

  let delayMs: number | null = null;
  if (proj && pos) {
    const s = scheduledAt(along, sched);
    if (s !== null) delayMs = pos.ts - s;
  }

  const waypoints: WaypointEta[] = wps.map(({ w, along: wa, t }) => {
    const passed = proj !== null && along >= wa - 15;
    let eta: number | null = null;
    if (!passed) {
      if (!Number.isNaN(t) && delayMs !== null) eta = t + delayMs;
      else if (proj && speed && speed > 0.05) eta = now + ((wa - along) / speed) * 1000;
      else if (!Number.isNaN(t)) eta = t;
    }
    return {
      id: w.id,
      name: w.name,
      lat: w.lat,
      lon: w.lon,
      along: Math.round(wa),
      scheduled: Number.isNaN(t) ? null : t,
      eta: eta === null ? null : Math.round(eta),
      passed,
    };
  });

  return {
    along: Math.round(along),
    total: Math.round(total),
    offRoute: Math.round(proj?.offset ?? 0),
    speed: speed === null ? null : Math.round(speed * 100) / 100,
    delayMs: delayMs === null ? null : Math.round(delayMs),
    waypoints,
  };
}
