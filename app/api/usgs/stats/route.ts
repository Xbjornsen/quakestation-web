import { NextResponse } from "next/server";
import { encodeStatsFeed } from "@/lib/statsFeed";
import { fetchWindow, fixtureName, loadFixture, queryFixture } from "@/lib/usgsServer";

// Up to ~13 USGS requests on a cold 1y load.
export const maxDuration = 60;

const MAX_DAYS = 366;

// Every event in the window, in the compact stats format. Unlike /api/usgs
// (newest N events, for the globe) this never truncates: see lib/statsFeed.ts.
export async function GET(req: Request) {
  const url = new URL(req.url);
  const minMagnitude = Number(url.searchParams.get("min") ?? 2.5);
  const rawDays = Number(url.searchParams.get("days") ?? 1);
  if (!Number.isFinite(minMagnitude) || !Number.isFinite(rawDays)) {
    return NextResponse.json({ error: "bad query" }, { status: 400 });
  }
  const days = Math.min(Math.max(rawDays, 1), MAX_DAYS);

  const fixture = fixtureName();
  if (fixture) {
    const fx = await loadFixture(fixture);
    const quakes = queryFixture(fx, { minMagnitude, days, limit: Infinity });
    return NextResponse.json(encodeStatsFeed(quakes, fx.generated), {
      headers: { "Cache-Control": "no-store" },
    });
  }

  try {
    const now = Date.now();
    const quakes = await fetchWindow({ minMagnitude, days, now });
    // Long windows barely move minute to minute; let the CDN hold them longer.
    const maxAge = days <= 1 ? 60 : 300;
    return NextResponse.json(encodeStatsFeed(quakes, now), {
      headers: {
        "Cache-Control": `public, s-maxage=${maxAge}, stale-while-revalidate=${maxAge * 10}`,
      },
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "fetch failed" },
      { status: 502 },
    );
  }
}
