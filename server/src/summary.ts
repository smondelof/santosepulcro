import type { PublicState, Status } from "./types.ts";

/** Entrada del índice de procesiones. */
export interface IndexEntry {
  id: string;
  name: string;
  status: Status;
  startsAt?: string;
  /** No se muestra al público en el mapa general. */
  hidden?: boolean;
}

/** Resumen de una procesión para el mapa general, que las muestra todas a la vez. */
export interface Summary {
  id: string;
  name: string;
  status: Status;
  startsAt?: string;
  position: { lat: number; lon: number; ts: number } | null;
  stale: boolean;
  delayMs: number | null;
  /** Próximo punto del recorrido. */
  next: { name: string; eta: number | null } | null;
  /** Aviso más reciente. */
  notice: { text: string; level: "info" | "warning" } | null;
}

export function summarize(id: string, s: PublicState): Summary {
  const next = s.progress?.waypoints.slice().sort((a, b) => a.along - b.along).find((w) => !w.passed);
  const n = s.notices[0];
  return {
    id,
    name: s.meta.name,
    status: s.meta.status,
    startsAt: s.meta.startsAt,
    position: s.position ? { lat: s.position.lat, lon: s.position.lon, ts: s.position.ts } : null,
    stale: s.stale,
    delayMs: s.progress?.delayMs ?? null,
    next: next ? { name: next.name, eta: next.eta } : null,
    notice: n ? { text: n.text, level: n.level } : null,
  };
}

const TTL_MS = 3000;

/** Reutiliza el último resultado unos segundos para que muchos espectadores no multipliquen las lecturas. */
export function memo<T>(load: () => Promise<T>): () => Promise<T> {
  let last: { t: number; data: T } | null = null;
  return async () => {
    if (last && Date.now() - last.t < TTL_MS) return last.data;
    const data = await load();
    last = { t: Date.now(), data };
    return data;
  };
}
