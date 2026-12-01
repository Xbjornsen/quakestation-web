// Compact catalogue for the stats page (client-safe: no Node APIs).
//
// The stats page needs every event in its window — up to a year of global
// M2.5+ data, ~30k events. USGS caps a single query at 20,000 results and
// returns newest first, so one big query silently drops the older part of
// the window (a "1y" view that is really the last ~4 months). The server
// fetches the window in chunks instead (lib/usgsServer.ts) and sends only
// the fields the stats page uses, as rows, so a year stays around 1–2 MB
// rather than ~10 MB of full Quake objects.

import type { Quake } from "./usgs";

export const DAY_MS = 24 * 60 * 60 * 1000;

// Largest `limit` the USGS FDSN event service accepts for one query.
export const USGS_MAX_LIMIT = 20_000;

// The part of a USGS place string after the last " of ":
// "12 km SW of Nikolski, Alaska" → "Nikolski, Alaska". Idempotent, so it is
// safe to apply to a place that has already been reduced to its region.
export function regionOf(place: string): string {
  const idx = place.toLowerCase().lastIndexOf(" of ");
  if (idx === -1) return place.trim();
  return place.slice(idx + 4).trim();
}

// [time ms, mag, lat, lon, depth km, index into `regions`]
export type StatsRow = [number, number, number, number, number, number];

export interface StatsFeed {
  generated: number;
  count: number;
  regions: string[];
  rows: StatsRow[];
}

const round = (v: number, dp: number) => {
  const f = 10 ** dp;
  return Math.round(v * f) / f;
};

export function encodeStatsFeed(quakes: Quake[], generated: number): StatsFeed {
  const regions: string[] = [];
  const index = new Map<string, number>();
  const rows: StatsRow[] = quakes.map((q) => {
    const region = regionOf(q.place);
    let i = index.get(region);
    if (i === undefined) {
      i = regions.length;
      regions.push(region);
      index.set(region, i);
    }
    // ~1 km of position is plenty for regional stats and the 200 km swarm radius.
    return [q.time, q.mag, round(q.lat, 2), round(q.lon, 2), round(q.depth, 1), i];
  });
  return { generated, count: rows.length, regions, rows };
}

// Back to Quake objects so the stats page's aggregation and the swarm
// detector run unchanged. `place` holds the region; fields the stats page
// never reads are left empty.
export function decodeStatsFeed(feed: StatsFeed): Quake[] {
  return feed.rows.map(([time, mag, lat, lon, depth, r], i) => ({
    id: `s${i}`,
    mag,
    place: feed.regions[r] ?? "Unknown location",
    time,
    updated: time,
    url: "",
    tsunami: 0,
    alert: null,
    felt: null,
    sig: 0,
    depth,
    lat,
    lon,
  }));
}

// Split [start, end] into chunks on fixed CHUNK boundaries (multiples of
// `chunkMs` since the epoch). Fixed boundaries mean a past chunk is the
// same request every time, so the server can cache it for longer than
// the open-ended chunk that contains "now".
export interface Chunk {
  from: number; // inclusive, aligned to chunkMs
  to: number; // exclusive; the chunk containing `end` stops at end + 1
  complete: boolean; // ends before `end`, so its contents no longer grow
}

export function planChunks(start: number, end: number, chunkMs: number): Chunk[] {
  const chunks: Chunk[] = [];
  for (let from = Math.floor(start / chunkMs) * chunkMs; from <= end; from += chunkMs) {
    const alignedTo = from + chunkMs;
    const complete = alignedTo <= end;
    chunks.push({ from, to: complete ? alignedTo : end + 1, complete });
  }
  return chunks;
}
