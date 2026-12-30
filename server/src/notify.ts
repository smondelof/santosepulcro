// Qué notificaciones automáticas tocan en cada momento, según la configuración del panel.
import type { PushOptions } from "./push.ts";
import type { Notice, PublicState, Status, WaypointEta } from "./types.ts";

export interface NotifyConfig {
  /** Minutos antes de la salida en los que se avisa. */
  beforeStart: number[];
  /** Avisar al salir, detenerse, reanudar, terminar o suspenderse. */
  statusChanges: boolean;
  /** Estado de la procesión cada N minutos mientras está en la calle (0 = nunca). */
  everyMin: number;
  /** Avisar cuando se acerca a los puntos del recorrido. */
  points: "none" | "poi" | "all";
  /** Antelación de esos avisos, en minutos. */
  pointsLeadMin: number;
}

export const DEFAULT_NOTIFY: NotifyConfig = { beforeStart: [60, 15], statusChanges: true, everyMin: 30, points: "none", pointsLeadMin: 10 };

/** Memoria de lo ya avisado, para no repetir. */
export interface NotifyLog {
  /** Avisos previos a la salida: "<hora de salida>|<minutos>". */
  start: string[];
  /** Puntos del recorrido ya avisados. */
  points: string[];
  /** Último aviso periódico (o inicio de la marcha). */
  lastEvery: number;
}

export const EMPTY_LOG: NotifyLog = { start: [], points: [], lastEvery: 0 };

export interface Message extends PushOptions {
  title: string;
  body: string;
  /** Las notificaciones con la misma etiqueta se sustituyen en el móvil. */
  tag: string;
}

const MIN = 60_000;
const GRACE = 5 * MIN; // un aviso de salida atrasado más de esto ya no se envía
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Madrid" });
const moving = (s: Status) => s === "live" || s === "paused";

function mins(ms: number): string {
  const m = Math.max(1, Math.round(Math.abs(ms) / MIN));
  if (m < 60) return `${m} min`;
  return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`;
}

function delayText(delayMs: number | null | undefined): string {
  if (delayMs == null) return "";
  if (Math.abs(delayMs) < 2 * MIN) return " Va en hora.";
  return ` Lleva ${mins(delayMs)} de ${delayMs > 0 ? "retraso" : "adelanto"}.`;
}

/** Avisos automáticos que tocan en `now` y memoria actualizada. */
export function dueMessages(s: PublicState, cfg: NotifyConfig, prev: NotifyLog, now: number): { messages: Message[]; log: NotifyLog } {
  const log: NotifyLog = { ...prev, start: [...prev.start], points: [...prev.points] };
  const messages: Message[] = [];
  const { meta } = s;
  if (meta.hidden) return { messages, log };

  if (meta.status === "scheduled" && meta.startsAt) {
    const at = Date.parse(meta.startsAt);
    // Si coinciden varios, un solo mensaje.
    const due = cfg.beforeStart.filter((m) => {
      const t = at - m * MIN;
      return now >= t && now < Math.min(at, t + GRACE) && !log.start.includes(`${at}|${m}`);
    });
    if (due.length) {
      log.start = [...log.start, ...due.map((m) => `${at}|${m}`)].slice(-20);
      messages.push({ title: meta.name, body: `Sale a las ${hhmm(at)} (faltan ${mins(at - now)}).`, tag: "salida", topic: "salida", ttl: Math.max(60, Math.round((at - now) / 1000)), urgency: "high" });
    }
  }

  // Con la señal perdida no se informa de la marcha: los datos serían antiguos.
  if (moving(meta.status) && s.position && s.progress && !s.stale) {
    const ahead = s.progress.waypoints.filter((w) => !w.passed).sort((a, b) => a.along - b.along);
    const at = (w: WaypointEta) => (w.eta ? ` ${w.eta <= now ? "en breve" : `hacia las ${hhmm(w.eta)}`}` : "");

    if (cfg.points !== "none" && meta.status === "live") {
      const near = ahead.filter((w) => (cfg.points === "all" || w.poi) && w.eta !== null && w.eta - now <= cfg.pointsLeadMin * MIN && !log.points.includes(w.id));
      if (near.length) {
        log.points.push(...near.map((w) => w.id));
        messages.push({ title: meta.name, body: `Se acerca a ${near.slice(0, 3).map((w) => `${w.name}${at(w)}`).join(" · ")}.`, tag: "punto", topic: "punto", ttl: 10 * 60, urgency: "high" });
      }
    }

    if (cfg.everyMin > 0 && now - log.lastEvery >= cfg.everyMin * MIN) {
      log.lastEvery = now;
      const next = ahead[0];
      const head = meta.status === "paused" ? "Está detenida. " : "";
      const body = `${head}${next ? `Próximo punto: ${next.name}${at(next)}.` : "Llegando al final del recorrido."}${delayText(s.progress.delayMs)}`;
      messages.push({ title: meta.name, body, tag: "estado", topic: "estado", ttl: 10 * 60, urgency: "normal" });
    }
  }
  return { messages, log };
}

/** Próximo momento en que hay que volver a mirar, o null si no hay nada pendiente. */
export function nextCheck(s: PublicState, cfg: NotifyConfig, log: NotifyLog, now: number): number | null {
  if (s.meta.hidden) return null;
  if (s.meta.status === "scheduled" && s.meta.startsAt) {
    const at = Date.parse(s.meta.startsAt);
    const times = cfg.beforeStart.filter((m) => !log.start.includes(`${at}|${m}`)).map((m) => at - m * MIN).filter((t) => t > now);
    return times.length ? Math.min(...times) : null;
  }
  if (moving(s.meta.status) && (cfg.everyMin > 0 || cfg.points !== "none")) return now + MIN;
  return null;
}

/** Aviso por cambio de estado, o null si ese cambio no se anuncia. */
export function statusMessage(name: string, from: Status, to: Status): Message | null {
  if (from === to) return null;
  const body: Record<Status, string | null> = {
    scheduled: null,
    live: from === "paused" ? "La procesión reanuda la marcha." : "La procesión ha comenzado. Síguela en directo.",
    paused: "La procesión se ha detenido.",
    finished: "La procesión ha finalizado su recorrido.",
    cancelled: "La procesión se ha suspendido.",
  };
  const text = body[to];
  return text ? { title: name, body: text, tag: "estado", ttl: 2 * 3600, urgency: "high" } : null;
}

export function noticeMessage(name: string, n: Notice): Message {
  return { title: n.level === "warning" ? `⚠ ${name}` : name, body: n.text, tag: `aviso-${n.id}`, ttl: 4 * 3600, urgency: "high" };
}
