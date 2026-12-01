"use client";

import { useQuery } from "@tanstack/react-query";
import { decodeStatsFeed, type StatsFeed } from "@/lib/statsFeed";
import type { Quake } from "@/lib/usgs";

// Every event in the window for the stats page (no result cap — see
// lib/statsFeed.ts). The globe keeps using useQuakes.
export function useStatsQuakes({ minMagnitude, days }: { minMagnitude: number; days: number }) {
  return useQuery<{ quakes: Quake[]; generated: number }>({
    queryKey: ["stats-quakes", minMagnitude, days],
    queryFn: async () => {
      const res = await fetch(`/api/usgs/stats?min=${minMagnitude}&days=${days}`);
      if (!res.ok) throw new Error(`USGS proxy ${res.status}`);
      const feed = (await res.json()) as StatsFeed;
      return { quakes: decodeStatsFeed(feed), generated: feed.generated };
    },
    refetchInterval: days <= 1 ? 60_000 : 5 * 60_000,
  });
}
