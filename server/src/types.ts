export interface LatLon {
  lat: number;
  lon: number;
}

/** Posición enviada por el móvil emisor. ts en milisegundos (epoch). */
export interface Position extends LatLon {
  ts: number;
  acc?: number; // precisión en metros
  speed?: number; // m/s según el GPS
  heading?: number; // grados
  battery?: number; // 0-100, batería del emisor
}

/** Punto destacado del recorrido (calle, iglesia, tribuna...). */
export interface Waypoint extends LatLon {
  id: string;
  name: string;
  /** Hora prevista de paso, ISO 8601 (opcional). */
  scheduled?: string;
}

export interface Route {
  /** Trazado completo, en orden de marcha. */
  path: LatLon[];
  waypoints: Waypoint[];
}

export type Status = "scheduled" | "live" | "paused" | "finished" | "cancelled";

export interface Meta {
  name: string;
  /** Hora prevista de salida, ISO 8601. */
  startsAt?: string;
  status: Status;
}

export interface Notice {
  id: string;
  text: string;
  level: "info" | "warning";
  createdAt: number;
}

export interface WaypointEta {
  id: string;
  name: string;
  lat: number;
  lon: number;
  along: number; // metros desde el inicio
  scheduled: number | null; // ms
  eta: number | null; // ms
  passed: boolean;
}

export interface Progress {
  along: number; // metros recorridos sobre el trazado
  total: number; // longitud total del trazado
  offRoute: number; // distancia de la posición al trazado (m)
  speed: number | null; // velocidad media reciente sobre el trazado (m/s)
  delayMs: number | null; // retraso respecto al horario (+ = tarde)
  waypoints: WaypointEta[];
}

export interface PublicState {
  id: string;
  meta: Meta;
  position: Position | null;
  progress: Progress | null;
  notices: Notice[];
  /** El emisor se considera desconectado si no envía en este tiempo. */
  stale: boolean;
  serverTime: number;
}
