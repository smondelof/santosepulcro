// Notificaciones Web Push (RFC 8030, 8291 y 8292) solo con WebCrypto, sin dependencias.

export interface PushSub {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface VapidKeys {
  /** Clave pública sin comprimir, base64url (applicationServerKey del navegador). */
  publicKey: string;
  jwk: JsonWebKey;
}

export interface PushOptions {
  ttl: number; // segundos que el servicio guarda el mensaje si el móvil está apagado
  urgency: "normal" | "high";
  /** Un mensaje pendiente con el mismo topic se sustituye por el nuevo. */
  topic?: string;
}

const enc = new TextEncoder();
const EC = { name: "ECDH", namedCurve: "P-256" };

export function b64u(data: ArrayBuffer | Uint8Array): string {
  let s = "";
  for (const b of data instanceof Uint8Array ? data : new Uint8Array(data)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function unb64u(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** Solo se admiten los servicios push de los navegadores, para que nadie use el servidor contra otras webs. */
export function isPushEndpoint(v: unknown): v is string {
  if (typeof v !== "string" || v.length > 1000) return false;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !u.port && !u.username &&
      (u.hostname === "fcm.googleapis.com" ||
        /\.(push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/.test(u.hostname));
  } catch {
    return false;
  }
}

export async function generateVapid(): Promise<VapidKeys> {
  const k = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return {
    publicKey: b64u((await crypto.subtle.exportKey("raw", k.publicKey)) as ArrayBuffer),
    jwk: (await crypto.subtle.exportKey("jwk", k.privateKey)) as JsonWebKey,
  };
}

/** Firma con la que el servidor se identifica ante el servicio push `aud`. Vale 12 horas. */
export async function vapidJwt(keys: VapidKeys, aud: string, sub: string, now = Date.now()): Promise<string> {
  const { kty, crv, x, y, d } = keys.jwk;
  const key = await crypto.subtle.importKey("jwk", { kty, crv, x, y, d }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const part = (o: unknown) => b64u(enc.encode(JSON.stringify(o)));
  const body = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub })}`;
  return `${body}.${b64u(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(body)))}`;
}

async function hkdf(salt: Uint8Array<ArrayBuffer>, ikm: Uint8Array<ArrayBuffer>, info: Uint8Array<ArrayBuffer>, len: number) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, len * 8));
}

/** Cifra el mensaje para un móvil concreto (aes128gcm). */
export async function encrypt(sub: PushSub, payload: string): Promise<Uint8Array<ArrayBuffer>> {
  const uaPublic = unb64u(sub.p256dh);
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, EC, false, []);
  const eph = (await crypto.subtle.generateKey(EC, true, ["deriveBits"])) as CryptoKeyPair;
  const asPublic = new Uint8Array((await crypto.subtle.exportKey("raw", eph.publicKey)) as ArrayBuffer);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey } as any, eph.privateKey, 256));
  const ikm = await hkdf(unb64u(sub.auth), secret, concat(enc.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const data = concat(enc.encode(payload), new Uint8Array([2])); // 2 = último registro
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, data));
  // Cabecera: salt (16) | tamaño de registro (4) | longitud de clave (1) | clave pública (65)
  return concat(salt, new Uint8Array([0, 0, 16, 0, asPublic.length]), asPublic, ct);
}

/** Envía un mensaje. Devuelve el código HTTP, o 0 si no hubo respuesta. */
export async function sendPush(sub: PushSub, payload: string, opt: PushOptions, jwt: string, publicKey: string): Promise<number> {
  const headers: Record<string, string> = {
    "Content-Type": "application/octet-stream",
    "Content-Encoding": "aes128gcm",
    Authorization: `vapid t=${jwt}, k=${publicKey}`,
    TTL: String(opt.ttl),
    Urgency: opt.urgency,
  };
  if (opt.topic) headers.Topic = opt.topic;
  const body = await encrypt(sub, payload);
  try {
    const r = await fetch(sub.endpoint, { method: "POST", headers, body, signal: AbortSignal.timeout(10_000) });
    await r.body?.cancel();
    return r.status;
  } catch {
    return 0;
  }
}
