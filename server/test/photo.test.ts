import { describe, expect, it } from "./mini.ts";
import * as V from "../src/validate.ts";

const jpg = btoa("\xff\xd8\xff\xe0foto");
const ok = { id: "3f0c2a10-aaaa", ts: 1.7e12, lat: 42, lon: -4.5, full: jpg, thumb: jpg };
const rejects = (v: unknown) => {
  try { V.photo(v); return false; } catch (e) { return e instanceof V.BadRequest; }
};

describe("photo", () => {
  it("acepta un JPEG, con o sin posición", () => {
    expect(V.photo(ok).full.length).toBe(8);
    expect(V.photo({ ...ok, lat: undefined, lon: undefined }).lat).toBe(undefined);
  });
  it("si el reloj del móvil va adelantado, usa la hora del servidor", () => {
    expect(V.photo({ ...ok, ts: Date.now() + 9e6 }).ts <= Date.now()).toBe(true);
  });
  it("rechaza lo que no es una foto válida", () => {
    expect(rejects({ ...ok, full: btoa("<svg onload=1>") })).toBe(true);
    expect(rejects({ ...ok, full: "%%%" })).toBe(true);
    expect(rejects({ ...ok, thumb: "A".repeat(90_000) })).toBe(true);
    expect(rejects({ ...ok, id: "../x" })).toBe(true);
    expect(rejects({ ...ok, lat: 200 })).toBe(true);
  });
});
