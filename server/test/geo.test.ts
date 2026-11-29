import { describe, expect, it } from "./mini.ts";
import { computeProgress, cumulative, distance, project, projectInOrder } from "../src/geo.ts";
import type { Route } from "../src/types.ts";

// Recorrido en línea recta hacia el norte: ~1112 m (0.01º de latitud), en Palencia.
const A = { lat: 42.0, lon: -4.53 };
const B = { lat: 42.01, lon: -4.53 };
const T0 = Date.parse("2027-03-26T20:00:00Z");

const route: Route = {
  path: [A, B],
  waypoints: [
    { id: "salida", name: "Salida", ...A, scheduled: new Date(T0).toISOString() },
    { id: "mitad", name: "Mitad", lat: 42.005, lon: -4.53, scheduled: new Date(T0 + 30 * 60_000).toISOString() },
    { id: "llegada", name: "Llegada", ...B, scheduled: new Date(T0 + 60 * 60_000).toISOString() },
  ],
};

describe("geo", () => {
  it("distancia haversine", () => {
    expect(distance(A, B)).toBeGreaterThan(1110);
    expect(distance(A, B)).toBeLessThan(1113);
  });

  it("proyecta sobre el trazado", () => {
    const cum = cumulative(route.path);
    const p = project({ lat: 42.0025, lon: -4.5301 }, route.path, cum);
    expect(p.along).toBeGreaterThan(270);
    expect(p.along).toBeLessThan(290);
    expect(p.offset).toBeLessThan(10);
  });

  it("el hint evita saltos en recorridos que se cruzan", () => {
    // Ida y vuelta por la misma calle: sin hint el punto cae en la ida.
    const path = [A, B, A];
    const cum = cumulative(path);
    const p = { lat: 42.002, lon: -4.53 };
    expect(project(p, path, cum).along).toBeLessThan(300);
    expect(project(p, path, cum, 1900).along).toBeGreaterThan(1800);
  });

  it("ETA con horario: aplica el retraso actual", () => {
    // A las 20:20 el paso está a 1/4 (debería estar ahí a las 20:15) => 5 min tarde.
    const now = T0 + 20 * 60_000;
    const pos = { lat: 42.0025, lon: -4.53, ts: now };
    const pr = computeProgress(route, pos, [], now)!;
    expect(pr.delayMs! / 60_000).toBeCloseTo(5, 0);
    const mitad = pr.waypoints.find((w) => w.id === "mitad")!;
    expect(mitad.passed).toBe(false);
    expect((mitad.eta! - T0) / 60_000).toBeCloseTo(35, 0);
    expect(pr.waypoints[0].passed).toBe(true);
  });

  it("ETA sin horario: usa la velocidad media", () => {
    const r: Route = { path: route.path, waypoints: [{ id: "fin", name: "Fin", ...B }] };
    const now = T0 + 600_000;
    // 1 m/s durante 10 min => 600 m recorridos, faltan ~512 m => ~512 s.
    const history = [
      { ts: T0, along: 0 },
      { ts: now, along: 600 },
    ];
    const pos = { lat: 42.0 + (600 / 1112) * 0.01, lon: -4.53, ts: now };
    const pr = computeProgress(r, pos, history, now)!;
    expect(pr.speed).toBeCloseTo(1, 1);
    expect((pr.waypoints[0].eta! - now) / 1000).toBeGreaterThan(480);
    expect((pr.waypoints[0].eta! - now) / 1000).toBeLessThan(540);
  });

  it("sin posición devuelve horarios previstos", () => {
    const pr = computeProgress(route, null, [], T0)!;
    expect(pr.waypoints.every((w) => !w.passed && w.eta === w.scheduled)).toBe(true);
  });

  it("estima la hora de los puntos sin horario y la posición prevista", () => {
    const r: Route = { ...route, waypoints: [...route.waypoints, { id: "x", name: "Calle sin hora", lat: 42.0025, lon: -4.53 }] };
    const now = T0 + 30 * 60_000;
    const pr = computeProgress(r, null, [], now)!;
    const x = pr.waypoints.find((w) => w.id === "x")!;
    expect(x.approx).toBe(true);
    expect((x.scheduled! - T0) / 60_000).toBeCloseTo(15, 0);
    // A mitad de horario, la posición prevista está a mitad de recorrido.
    expect(pr.plannedAlong!).toBeGreaterThan(540);
    expect(pr.plannedAlong!).toBeLessThan(572);
  });
});

describe("projectInOrder", () => {
  it("en un recorrido circular sitúa la llegada al final", () => {
    const C = { lat: 42.01, lon: -4.52 };
    const loop = [A, B, C, A];
    const cum = cumulative(loop);
    const [s, m, e] = projectInOrder([A, B, A], loop, cum);
    expect(s).toBe(0);
    expect(Math.round(m)).toBe(Math.round(cum[1]));
    expect(Math.round(e)).toBe(Math.round(cum[3]));
  });
});
