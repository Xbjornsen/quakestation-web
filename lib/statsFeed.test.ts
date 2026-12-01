import { describe, expect, it } from "vitest";
import { DAY_MS, decodeStatsFeed, encodeStatsFeed, planChunks, regionOf } from "./statsFeed";
import { q } from "@/tests/helpers";

describe("regionOf", () => {
  it("keeps the part after the last ' of '", () => {
    expect(regionOf("12 km SW of Nikolski, Alaska")).toBe("Nikolski, Alaska");
    expect(regionOf("Fiji region")).toBe("Fiji region");
  });
  it("is idempotent", () => {
    for (const p of ["5 km N of Gulf of Alaska", "Türkiye", "100 km E of Port-Olry, Vanuatu"]) {
      expect(regionOf(regionOf(p))).toBe(regionOf(p));
    }
  });
});

describe("stats feed encoding", () => {
  it("round-trips the fields the stats page uses, with regions deduplicated", () => {
    const quakes = [
      q({ time: 1000, mag: 4.3, lat: 51.2345, lon: -178.9876, depth: 33.27, place: "10 km S of Adak, Alaska" }),
      q({ time: 2000, mag: 2.6, lat: 51.3, lon: -178.5, depth: 5, place: "20 km W of Adak, Alaska" }),
      q({ time: 3000, mag: 6.1, lat: -8.8, lon: 121.6, depth: 120, place: "40 km N of Ende, Indonesia" }),
    ];
    const feed = encodeStatsFeed(quakes, 9999);
    expect(feed.count).toBe(3);
    expect(feed.regions).toEqual(["Adak, Alaska", "Ende, Indonesia"]);
    const back = decodeStatsFeed(JSON.parse(JSON.stringify(feed)));
    expect(back.map((e) => [e.time, e.mag, e.place])).toEqual([
      [1000, 4.3, "Adak, Alaska"],
      [2000, 2.6, "Adak, Alaska"],
      [3000, 6.1, "Ende, Indonesia"],
    ]);
    expect(back[0].lat).toBe(51.23);
    expect(back[0].lon).toBe(-178.99);
    expect(back[0].depth).toBe(33.3);
  });
});

describe("planChunks", () => {
  const C = 30 * DAY_MS;

  it("covers the window on fixed boundaries, only the last chunk open", () => {
    const end = 20 * C + 5 * DAY_MS;
    const start = end - 365 * DAY_MS;
    const chunks = planChunks(start, end, C);
    expect(chunks[0].from).toBeLessThanOrEqual(start);
    expect(chunks.at(-1)!.to).toBe(end + 1);
    for (let i = 1; i < chunks.length; i++) expect(chunks[i].from).toBe(chunks[i - 1].to);
    expect(chunks.every((c) => c.from % C === 0)).toBe(true);
    expect(chunks.filter((c) => !c.complete)).toEqual([chunks.at(-1)]);
  });

  it("is a single open chunk for a short window", () => {
    const end = 3 * C + 10 * DAY_MS;
    expect(planChunks(end - DAY_MS, end, C)).toEqual([{ from: 3 * C, to: end + 1, complete: false }]);
  });

  it("keeps past chunk requests stable as now moves", () => {
    const a = planChunks(10 * C + 1000, 22 * C + 1000, C).filter((c) => c.complete);
    const b = planChunks(10 * C + 5000, 22 * C + 5000, C).filter((c) => c.complete);
    expect(a).toEqual(b);
  });
});
