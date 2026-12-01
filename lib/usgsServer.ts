// Server-only USGS helpers (uses node:fs — never import from a client
// component; lib/usgs.ts is the shared, client-safe module).
//
// Offline fixture mode for the USGS proxy. With USGS_FIXTURE set, /api/usgs
// and deep-link metadata read a committed JSON catalogue instead of the live
// feed, so tests, screenshots and agents see identical data on every run.
//
//   USGS_FIXTURE=1 | synthetic  -> fixtures/usgs-synthetic.json (default)
//   USGS_FIXTURE=recorded       -> fixtures/usgs-recorded.json
//
// Each fixture carries a `generated` timestamp: the frozen "now" its events
// are relative to. Freeze the browser clock there too, or relative times
// ("35m ago") and the replay bar will drift.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { buildUsgsUrl, parseUsgs, type Quake } from "./usgs";
import { DAY_MS, USGS_MAX_LIMIT, planChunks, type Chunk } from "./statsFeed";

export interface FixtureFile {
  generated: number;
  count: number;
  quakes: Quake[];
}

export function fixtureName(env: string | undefined = process.env.USGS_FIXTURE): string | null {
  if (!env || env === "0" || env === "false") return null;
  if (env === "1" || env === "true") return "synthetic";
  if (!/^[a-z0-9-]+$/i.test(env)) throw new Error(`Invalid USGS_FIXTURE name: ${env}`);
  return env;
}

const cache = new Map<string, Promise<FixtureFile>>();

export function loadFixture(name: string): Promise<FixtureFile> {
  let p = cache.get(name);
  if (!p) {
    const file = path.join(process.cwd(), "fixtures", `usgs-${name}.json`);
    p = readFile(file, "utf8").then((s) => JSON.parse(s) as FixtureFile);
    cache.set(name, p);
  }
  return p;
}

// Same filtering the live query applies: magnitude floor, a window of `days`
// ending at the fixture's own "now", newest first, capped at `limit`.
export function queryFixture(
  fx: FixtureFile,
  { minMagnitude, days, limit }: { minMagnitude: number; days: number; limit: number },
): Quake[] {
  const start = fx.generated - days * 24 * 60 * 60 * 1000;
  return fx.quakes
    .filter((q) => q.mag >= minMagnitude && q.time >= start && q.time <= fx.generated)
    .sort((a, b) => b.time - a.time)
    .slice(0, limit);
}

// --- Full-window fetch for the stats page --------------------------------
//
// One USGS query returns at most USGS_MAX_LIMIT events, newest first, so a
// long window (a year of M2.5+ is ~30k events) has to be fetched in pieces.
// The window is split on fixed 30-day boundaries; a piece that still hits the
// cap (a huge aftershock sequence) is halved until it doesn't.

const CHUNK_MS = 30 * DAY_MS;
// Past chunks only change when USGS revises an event, so they're reused for
// an hour per server instance; the chunk containing "now" is always fetched
// fresh (the route's own Cache-Control covers that).
const COMPLETE_CHUNK_TTL_MS = 60 * 60 * 1000;
const MIN_SPLIT_MS = 60 * 60 * 1000;
const CONCURRENCY = 4;

type FetchLike = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const chunkCache = new Map<string, { expires: number; quakes: Promise<Quake[]> }>();

export function clearChunkCache() {
  chunkCache.clear();
}

async function fetchRange(
  minMagnitude: number,
  from: number,
  to: number,
  fetchImpl: FetchLike,
): Promise<Quake[]> {
  const url = buildUsgsUrl({
    minMagnitude,
    startTime: new Date(from).toISOString(),
    // USGS end times are inclusive; chunks are half-open.
    endTime: new Date(to - 1).toISOString(),
    limit: USGS_MAX_LIMIT,
  });
  const res = await fetchImpl(url);
  if (!res.ok) throw new Error(`USGS ${res.status}`);
  const quakes = parseUsgs((await res.json()) as Parameters<typeof parseUsgs>[0]);
  if (quakes.length >= USGS_MAX_LIMIT && to - from > MIN_SPLIT_MS) {
    const mid = from + Math.floor((to - from) / 2);
    const [a, b] = await Promise.all([
      fetchRange(minMagnitude, from, mid, fetchImpl),
      fetchRange(minMagnitude, mid, to, fetchImpl),
    ]);
    return [...a, ...b];
  }
  return quakes;
}

function fetchChunk(
  minMagnitude: number,
  chunk: Chunk,
  fetchImpl: FetchLike,
  now: number,
): Promise<Quake[]> {
  if (!chunk.complete) return fetchRange(minMagnitude, chunk.from, chunk.to, fetchImpl);
  const key = `${minMagnitude}|${chunk.from}`;
  for (const [k, v] of chunkCache) if (v.expires <= now) chunkCache.delete(k);
  const hit = chunkCache.get(key);
  if (hit) return hit.quakes;
  const quakes = fetchRange(minMagnitude, chunk.from, chunk.to, fetchImpl);
  chunkCache.set(key, { expires: now + COMPLETE_CHUNK_TTL_MS, quakes });
  quakes.catch(() => chunkCache.delete(key));
  return quakes;
}

// Every event of magnitude >= minMagnitude in the last `days`, newest first.
export async function fetchWindow(
  { minMagnitude, days, now = Date.now() }: { minMagnitude: number; days: number; now?: number },
  fetchImpl: FetchLike = (url) => fetch(url, { cache: "no-store" }),
): Promise<Quake[]> {
  const start = now - days * DAY_MS;
  const chunks = planChunks(start, now, CHUNK_MS);
  const results: Quake[][] = new Array(chunks.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, chunks.length) }, async () => {
      while (next < chunks.length) {
        const i = next++;
        results[i] = await fetchChunk(minMagnitude, chunks[i], fetchImpl, now);
      }
    }),
  );
  const seen = new Set<string>();
  return results
    .flat()
    .filter((q) => {
      if (q.time < start || q.time > now || seen.has(q.id)) return false;
      seen.add(q.id);
      return true;
    })
    .sort((a, b) => b.time - a.time);
}

// Fetch a single event's headline fields by USGS id, for server-side deep-link
// metadata (so a shared ?quake=<id> link gets a relevant title/description).
export async function fetchQuakeById(
  id: string,
): Promise<{ mag: number; place: string } | null> {
  const fixture = fixtureName();
  if (fixture) {
    const q = (await loadFixture(fixture)).quakes.find((e) => e.id === id);
    return q ? { mag: q.mag, place: q.place } : null;
  }
  const url = `https://earthquake.usgs.gov/fdsnws/event/1/query?eventid=${encodeURIComponent(
    id,
  )}&format=geojson`;
  const res = await fetch(url, { next: { revalidate: 300 } });
  if (!res.ok) return null;
  const j = (await res.json()) as {
    properties?: { mag: number | null; place: string | null };
  };
  if (!j.properties || j.properties.mag == null) return null;
  return { mag: j.properties.mag, place: j.properties.place ?? "Unknown location" };
}
