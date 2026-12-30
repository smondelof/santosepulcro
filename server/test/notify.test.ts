import { describe, expect, it } from "./mini.ts";
import { DEFAULT_NOTIFY, dueMessages, EMPTY_LOG, nextCheck, statusMessage, type NotifyConfig } from "../src/notify.ts";
import { encrypt, generateVapid, isPushEndpoint, b64u, unb64u, vapidJwt } from "../src/push.ts";
import type { PublicState, Status } from "../src/types.ts";

const MIN = 60_000;
const T = Date.parse("2027-03-26T19:00:00Z"); // 20:00 en Palencia
const st = (status: Status, now: number, extra: Partial<PublicState> = {}): PublicState => ({
  id: "a", meta: { name: "A", status, startsAt: new Date(T).toISOString() }, position: { lat: 42, lon: -4.5, ts: now },
  progress: { along: 50, total: 300, offRoute: 0, speed: 1, delayMs: 5 * MIN, plannedAlong: 0, waypoints: [
    { id: "w1", name: "Catedral", lat: 0, lon: 0, along: 100, scheduled: null, approx: false, eta: now + 8 * MIN, passed: false, poi: true },
    { id: "w2", name: "Calle Mayor", lat: 0, lon: 0, along: 200, scheduled: null, approx: false, eta: now + 9 * MIN, passed: false, poi: false },
  ] },
  notices: [], photosVer: "0-0", stale: false, serverTime: now, ...extra,
});
const cfg = (c: Partial<NotifyConfig>): NotifyConfig => ({ ...DEFAULT_NOTIFY, ...c });

describe("notificaciones", () => {
  it("avisa antes de la salida una sola vez, con la hora de Madrid", () => {
    const c = cfg({ beforeStart: [60, 15] });
    expect(nextCheck(st("scheduled", 0), c, EMPTY_LOG, T - 90 * MIN)).toBe(T - 60 * MIN);
    const a = dueMessages(st("scheduled", 0), c, EMPTY_LOG, T - 60 * MIN);
    expect(a.messages[0].body).toBe("Sale a las 20:00 (faltan 1 h).");
    expect(dueMessages(st("scheduled", 0), c, a.log, T - 59 * MIN).messages.length).toBe(0);
    expect(nextCheck(st("scheduled", 0), c, a.log, T - 59 * MIN)).toBe(T - 15 * MIN);
    expect(dueMessages(st("scheduled", 0), c, EMPTY_LOG, T - 40 * MIN).messages.length).toBe(0);
  });

  it("estado periódico solo con señal y al ritmo configurado", () => {
    const now = T + 40 * MIN, c = cfg({ everyMin: 30 }), log = { ...EMPTY_LOG, lastEvery: T };
    const a = dueMessages(st("live", now), c, log, now);
    expect(a.messages[0].body).toBe("Próximo punto: Catedral hacia las 20:48. Lleva 5 min de retraso.");
    expect(dueMessages(st("live", now), c, a.log, now + 29 * MIN).messages.length).toBe(0);
    expect(dueMessages(st("live", now, { stale: true }), c, log, now).messages.length).toBe(0);
    expect(dueMessages(st("finished", now), c, log, now).messages.length).toBe(0);
  });

  it("puntos: filtra los de interés, agrupa y no repite", () => {
    const c = cfg({ everyMin: 0, points: "poi", pointsLeadMin: 10 }), now = T;
    const a = dueMessages(st("live", now), c, EMPTY_LOG, now);
    expect(a.messages[0].body).toBe("Se acerca a Catedral hacia las 20:08.");
    expect(dueMessages(st("live", now), c, a.log, now).messages.length).toBe(0);
    expect(dueMessages(st("live", now), { ...c, points: "all" }, EMPTY_LOG, now).messages.length).toBe(1);
  });

  it("cambios de estado", () => {
    expect(statusMessage("A", "paused", "live")!.body).toBe("La procesión reanuda la marcha.");
    expect(statusMessage("A", "live", "live")).toBe(null);
  });

  it("solo admite servicios push conocidos", () => {
    expect(isPushEndpoint("https://fcm.googleapis.com/fcm/send/x")).toBe(true);
    expect(isPushEndpoint("https://web.push.apple.com/x")).toBe(true);
    expect(isPushEndpoint("https://fcm.googleapis.com.malo.es/x")).toBe(false);
    expect(isPushEndpoint("http://fcm.googleapis.com/x")).toBe(false);
  });

  it("firma VAPID verificable", async () => {
    const k = await generateVapid();
    const [h, p, s] = (await vapidJwt(k, "https://web.push.apple.com", "https://x.es")).split(".");
    const pub = await crypto.subtle.importKey("raw", unb64u(k.publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, unb64u(s), new TextEncoder().encode(`${h}.${p}`))).toBe(true);
  });

  it("cabecera del cifrado aes128gcm", async () => {
    const ua = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    const p256dh = b64u(await crypto.subtle.exportKey("raw", ua.publicKey) as ArrayBuffer);
    const out = await encrypt({ endpoint: "", p256dh, auth: b64u(new Uint8Array(16)) }, "hola");
    expect(out.length).toBe(16 + 4 + 1 + 65 + 4 + 1 + 16);
    expect(out[20]).toBe(65);
  });
});
