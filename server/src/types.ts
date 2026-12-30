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
  /** Punto de interés: se destaca en el mapa y abre una ficha al pulsarlo. */
  poi?: boolean;
  /** Texto de la ficha. */
  info?: string;
  /** Imagen de la ficha (ruta relativa a la web o URL https). */
  img?: string;
}

export interface Route {
  /** Trazado completo, en orden de marcha. */
  path: LatLon[];
  waypoints: Waypoint[];
}

export type Status = "scheduled" | "live" | "paused" | "finished" | "cancelled";

export interface Meta {
  name: string;
  /** Texto sobre la procesión. */
  description?: string;
  /** Hora prevista de salida, ISO 8601. */
  startsAt?: string;
  status: Status;
  /** No se muestra al público en el mapa general. */
  hidden?: boolean;
}

export interface Notice {
  id: string;
  text: string;
  level: "info" | "warning";
  createdAt: number;
}

/** Foto del recorrido hecha por el emisor. */
export interface Photo {
  id: string;
  ts: number; // momento de la foto (ms)
  lat?: number;
  lon?: number;
}

/** Foto con sus imágenes JPEG: la completa y la miniatura. */
export interface PhotoUpload extends Photo {
  full: Uint8Array;
  thumb: Uint8Array;
}

export interface WaypointEta {
  id: string;
  name: string;
  lat: number;
  lon: number;
  along: number; // metros desde el inicio
  scheduled: number | null; // ms
  /** La hora prevista es estimada (interpolada entre puntos con hora). */
  approx: boolean;
  eta: number | null; // ms
  passed: boolean;
  poi: boolean;
  info?: string;
  img?: string;
}

export interface Progress {
  along: number; // metros recorridos sobre el trazado
  total: number; // longitud total del trazado
  offRoute: number; // distancia de la posición al trazado (m)
  speed: number | null; // velocidad media reciente sobre el trazado (m/s)
  delayMs: number | null; // retraso respecto al horario (+ = tarde)
  plannedAlong: number | null; // dónde debería estar ahora según el horario (m)
  waypoints: WaypointEta[];
}

export interface PublicState {
  id: string;
  meta: Meta;
  position: Position | null;
  progress: Progress | null;
  notices: Notice[];
  /** Cambia cuando se añade o se quita una foto; la web pide entonces la lista. */
  photosVer: string;
  /** El emisor se considera desconectado si no envía en este tiempo. */
  stale: boolean;
  serverTime: number;
}
