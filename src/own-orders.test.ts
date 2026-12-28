import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRecipe } from "./index.js";

// ============================================================
// The recipe's own orders must not read as somebody at the switch.
// Here an order never changes the state a light reports: only its echo does,
// so a test decides what reaches the recipe between the order and the echo.
// ============================================================

const ZONE = "zone-1";
const A = "light-a";
const B = "light-b";
const ENTERED_OFF = "Light turned off manually while motion active — entering override mode";
const IGNORING = "Motion detected but override mode active — ignoring";

function start(params: Record<string, unknown> = {}) {
  type Handler = (e: Record<string, unknown>) => void;
  const handlers: Record<string, Handler[]> = {};
  const reported: Record<string, boolean> = { [A]: false, [B]: false };
  const state = new Map<string, unknown>();
  const logs: string[] = [];
  const orders: string[] = [];
  let motion = false;

  const emit = (type: string, event: Record<string, unknown>) => {
    for (const h of handlers[type] ?? []) h(event);
  };
  const order = (name: string) => () => {
    orders.push(name);
    return [];
  };

  const ctx = {
    eventBus: {
      onType(type: string, handler: Handler) {
        (handlers[type] ??= []).push(handler);
        return () => {
          handlers[type] = (handlers[type] ?? []).filter((h) => h !== handler);
        };
      },
    },
    equipmentManager: { getByZone: () => [], getDataBindingsWithValues: () => [] },
    zoneManager: { getDescendantIds: (id: string) => [id] },
    zoneAggregator: { getByZoneId: () => ({ motion, luminosity: null, isDaylight: null }) },
    state: {
      get: (k: string) => state.get(k) ?? null,
      set: (k: string, v: unknown) => void state.set(k, v),
      delete: (k: string) => void state.delete(k),
    },
    log: (m: string) => void logs.push(m),
    helpers: {
      isAnyLightOn: (ids: string[]) => ids.some((id) => reported[id]),
      turnOnLights: order("on"),
      turnOffLights: order("off"),
      setLightsBrightness: order("brightness"),
      parseDuration: (v: unknown) => Number.parseInt(String(v), 10) * 60_000,
      formatDuration: (ms: number) => `${ms}ms`,
    },
  } as unknown as Parameters<ReturnType<typeof createRecipe>["createInstance"]>[1];

  const inst = createRecipe().createInstance(
    { zone: ZONE, lights: [A, B], timeout: "2m", ...params },
    ctx,
  );
  orders.length = 0; // the sync at start
  logs.length = 0;

  return {
    inst,
    logs,
    orders,
    inOverride: () => state.get("overrideMode") === true,
    count: (line: string) => logs.filter((l) => l === line).length,
    zone(m: boolean, luminosity: number | null = 100) {
      motion = m;
      emit("zone.data.changed", { zoneId: ZONE, aggregatedData: { motion: m, luminosity } });
    },
    report(id: string, on: boolean) {
      reported[id] = on;
      emit("equipment.data.changed", { equipmentId: id, alias: "state", value: on ? "ON" : "OFF" });
    },
    brightness(id: string, value: number) {
      emit("equipment.data.changed", { equipmentId: id, alias: "brightness", value });
    },
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("own switch-on, before the echo", () => {
  it("a zone update is not a manual switch-off", () => {
    const h = start();
    h.zone(true, 100);
    vi.advanceTimersByTime(100);
    h.zone(true, 101);
    h.report(A, true);
    h.report(B, true);
    h.zone(true, 102);
    expect(h.inOverride()).toBe(false);
    expect(h.orders.filter((o) => o === "on")).toHaveLength(1);
    h.inst.stop();
  });

  it("a light re-reporting its old OFF is not a manual switch-off", () => {
    const h = start();
    h.zone(true);
    h.report(A, true);
    h.report(B, false); // B has not echoed yet
    expect(h.inOverride()).toBe(false);
    h.inst.stop();
  });

  it("the end of motion still arms the off-timer", () => {
    const h = start();
    h.zone(true);
    h.zone(false);
    h.report(A, true);
    h.report(B, true);
    vi.advanceTimersByTime(2 * 60_000 + 10);
    expect(h.orders.at(-1)).toBe("off");
    h.inst.stop();
  });

  it("luminosity rising above the threshold switches the lights off again", () => {
    const h = start({ luxThreshold: 1000 });
    h.zone(true, 100);
    h.zone(true, 5000);
    expect(h.orders.at(-1)).toBe("off");
    expect(h.inOverride()).toBe(false);
    h.inst.stop();
  });
});

describe("a real switch-off by hand still enters override", () => {
  it("within the grace, once the light has echoed ON", () => {
    const h = start();
    h.zone(true);
    h.report(A, true);
    h.report(B, true);
    vi.advanceTimersByTime(1000);
    h.report(A, false);
    expect(h.inOverride()).toBe(true);
    expect(h.count(ENTERED_OFF)).toBe(1);
    h.inst.stop();
  });

  it("within the grace, even if another light never echoed", () => {
    const h = start();
    h.zone(true);
    h.report(A, true);
    vi.advanceTimersByTime(1000);
    h.report(A, false);
    h.zone(true);
    expect(h.inOverride()).toBe(true);
    h.inst.stop();
  });

  it("after the grace", () => {
    const h = start();
    h.zone(true);
    h.report(A, true);
    h.report(B, true);
    vi.advanceTimersByTime(60_000);
    h.report(A, false);
    expect(h.inOverride()).toBe(true);
    h.inst.stop();
  });

  it("lights that never come on are not waited for beyond the grace", () => {
    const h = start();
    h.zone(true);
    vi.advanceTimersByTime(5001);
    h.zone(true);
    expect(h.inOverride()).toBe(true);
    h.inst.stop();
  });
});

describe("the override line in the log", () => {
  it("is written once per override period, not on every zone update", () => {
    const h = start();
    const enterOverride = () => {
      h.zone(true);
      h.report(A, true);
      h.report(B, true);
      vi.advanceTimersByTime(60_000);
      h.report(A, false);
      h.report(B, false);
      expect(h.inOverride()).toBe(true);
    };
    enterOverride();
    for (let i = 0; i < 5; i++) h.zone(true, 100 + i);
    expect(h.count(IGNORING)).toBe(1);

    h.zone(false);
    vi.advanceTimersByTime(2 * 60_000 + 10); // the room is empty: override cleared
    expect(h.inOverride()).toBe(false);

    enterOverride();
    for (let i = 0; i < 5; i++) h.zone(true, 100 + i);
    expect(h.count(IGNORING)).toBe(2);
    h.inst.stop();
  });
});
