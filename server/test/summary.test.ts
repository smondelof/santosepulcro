import { describe, expect, it } from "./mini.ts";
import { summarize } from "../src/summary.ts";
import * as V from "../src/validate.ts";
import type { PublicState } from "../src/types.ts";

const wp = (id: string, along: number, passed: boolean) =>
  ({ id, name: id, lat: 42, lon: -4.5, along, passed, scheduled: null, approx: false, eta: 1000 + along, poi: false });

describe("summary", () => {
  it("resume posición, próximo punto en orden de marcha y último aviso", () => {
    const s: PublicState = {
      id: "a", meta: { name: "A", status: "live" }, position: { lat: 42, lon: -4.5, ts: 5, battery: 80 },
      progress: { along: 50, total: 300, offRoute: 0, speed: 1, delayMs: 60000, plannedAlong: 0,
        waypoints: [wp("fin", 300, false), wp("inicio", 0, true), wp("medio", 100, false)] },
      notices: [{ id: "2", text: "nuevo", level: "warning", createdAt: 2 }, { id: "1", text: "viejo", level: "info", createdAt: 1 }],
      photosVer: "0-0", stale: false, serverTime: 10,
    };
    const r = summarize("a", s);
    expect(r.next!.name).toBe("medio");
    expect(r.notice!.text).toBe("nuevo");
    expect("battery" in r.position!).toBe(false);
  });

  it("hidden se conserva si no se envía y se puede quitar", () => {
    const h = V.meta({ hidden: true }, { name: "A", status: "scheduled" });
    expect(h.hidden).toBe(true);
    expect(V.meta({ status: "live" }, h).hidden).toBe(true);
    expect(V.meta({ hidden: false }, h).hidden).toBe(undefined);
  });
});
