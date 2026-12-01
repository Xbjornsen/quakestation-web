import { describe, expect, it } from "vitest";
import { fixtureName, loadFixture, queryFixture } from "./usgsServer";
import { detectSwarms } from "./swarm";

describe("fixtureName", () => {
  it("is off by default", () => {
    expect(fixtureName(undefined)).toBeNull();
    expect(fixtureName("0")).toBeNull();
  });
  it("maps 1/true to the synthetic fixture", () => {
    expect(fixtureName("1")).toBe("synthetic");
    expect(fixtureName("true")).toBe("synthetic");
  });
  it("rejects path-like names", () => {
    expect(() => fixtureName("../secrets")).toThrow();
  });
});

describe("synthetic fixture", async () => {
  const fx = await loadFixture("synthetic");

  it("count matches its quakes", () => {
    expect(fx.count).toBe(fx.quakes.length);
  });

  it("windows differ: 1d < 7d < 30d", () => {
    const n = (days: number) => queryFixture(fx, { minMagnitude: 2.5, days, limit: 5000 }).length;
    expect(n(1)).toBeGreaterThan(10);
    expect(n(1)).toBeLessThan(n(7));
    expect(n(7)).toBeLessThan(n(30));
  });

  it("applies the magnitude floor and limit, newest first", () => {
    const r = queryFixture(fx, { minMagnitude: 5, days: 30, limit: 3 });
    expect(r).toHaveLength(3);
    expect(r.every((e) => e.mag >= 5)).toBe(true);
    expect(r[0].time).toBeGreaterThanOrEqual(r[1].time);
  });

  it("contains the edge cases the UI depends on", () => {
    const day = queryFixture(fx, { minMagnitude: 2.5, days: 1, limit: 5000 });
    expect(detectSwarms(day).swarms.length).toBeGreaterThanOrEqual(2);
    expect(fx.quakes.some((e) => e.tsunami === 1)).toBe(true);
    expect(new Set(fx.quakes.map((e) => e.alert))).toEqual(new Set([null, "green", "yellow", "orange", "red"]));
    expect(fx.quakes.some((e) => e.depth > 300)).toBe(true);
    expect(fx.quakes.some((e) => e.lon > 179) && fx.quakes.some((e) => e.lon < -179)).toBe(true);
  });
});

describe("fetchWindow", async () => {
  const { fetchWindow, clearChunkCache } = await import("./usgsServer");
  const { DAY_MS, USGS_MAX_LIMIT } = await import("./statsFeed");

  // Fake USGS: `perDay` events a day, honours starttime/endtime/limit and
  // returns newest first, like the real service.
  function fakeUsgs(perDay: number, now: number, days: number) {
    const all = Array.from({ length: perDay * (days + 40) }, (_, i) => ({
      id: `e${i}`,
      time: now - Math.floor((i * DAY_MS) / perDay),
    }));
    const calls: string[] = [];
    const impl = async (url: string) => {
      calls.push(url);
      const p = new URL(url).searchParams;
      const from = Date.parse(p.get("starttime")!);
      const to = Date.parse(p.get("endtime")!);
      const limit = Number(p.get("limit"));
      const features = all
        .filter((e) => e.time >= from && e.time <= to)
        .slice(0, limit)
        .map((e) => ({
          id: e.id,
          properties: { mag: 3, place: "1 km N of Here", time: e.time, updated: e.time, url: "", tsunami: 0, alert: null, felt: null, sig: 1 },
          geometry: { coordinates: [0, 0, 10] },
        }));
      return { ok: true, status: 200, json: async () => ({ features, metadata: { generated: now, count: features.length } }) };
    };
    return { all, calls, impl };
  }

  it("returns the whole year, not just the newest capped batch", async () => {
    clearChunkCache();
    const now = Date.UTC(2026, 11, 1, 3, 40);
    const usgs = fakeUsgs(100, now, 365); // 36.5k events/year > one query's cap
    const got = await fetchWindow({ minMagnitude: 2.5, days: 365, now }, usgs.impl);
    const expected = usgs.all.filter((e) => e.time >= now - 365 * DAY_MS && e.time <= now);
    expect(got).toHaveLength(expected.length);
    expect(got.length).toBeGreaterThan(USGS_MAX_LIMIT);
    expect(new Set(got.map((e) => e.id)).size).toBe(got.length);
    expect(got[0].time).toBeGreaterThan(got.at(-1)!.time);
  });

  it("splits a chunk that hits the per-query cap", async () => {
    clearChunkCache();
    const now = Date.UTC(2026, 11, 1);
    const usgs = fakeUsgs(800, now, 60); // 24k per 30-day chunk
    const got = await fetchWindow({ minMagnitude: 2.5, days: 60, now }, usgs.impl);
    expect(got).toHaveLength(usgs.all.filter((e) => e.time >= now - 60 * DAY_MS && e.time <= now).length);
  });

  it("reuses past chunks and refetches only the open one", async () => {
    clearChunkCache();
    const now = Date.UTC(2026, 11, 1);
    const usgs = fakeUsgs(10, now, 365);
    await fetchWindow({ minMagnitude: 2.5, days: 365, now }, usgs.impl);
    const first = usgs.calls.length;
    await fetchWindow({ minMagnitude: 2.5, days: 365, now: now + 60_000 }, usgs.impl);
    expect(usgs.calls.length - first).toBe(1);
  });
});
