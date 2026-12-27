import { expect, it } from "vitest";
import { Ingestor } from "../src/core/ingest.js";

it("health keeps the last full scan when later polls only read the newest page", async () => {
  const ndrs = Array.from({ length: 120 }, (_, i) => ({ ndr_id: `N${i}` }));
  const known = new Set<string>();
  const deps = {
    repo: { upsertNdr: async (_t: string, n: { ndr_id: string }) => !known.has(n.ndr_id) && !!known.add(n.ndr_id) },
    config: { BACKFILL_ON_BOOT: true },
    logger: { info() {}, error() {} },
    bus: { publish() {} },
  };
  let down = false;
  const tms = {
    listNdrPage: async (_s: string, page: number, per: number) => {
      if (down) throw new Error("tms down");
      return { data: ndrs.slice((page - 1) * per, page * per), total: ndrs.length, next_page: page * per < ndrs.length ? page + 1 : null };
    },
  };
  const ing = new Ingestor(deps as never, { id: "t" } as never, tms as never, 0);

  const boot = ing.pollOnce();
  expect(ing.current).toMatchObject({ mode: "full" });
  await boot;
  expect(ing.current).toBeNull();
  await ing.pollOnce();
  expect(ing.lastPoll!.mode).toBe("tail");
  expect(ing.lastPoll!.seen).toBeLessThan(120);
  expect(ing.lastFullPoll).toMatchObject({ mode: "full", seen: 120 });

  down = true;
  await ing.pollOnce();
  expect(ing.lastPoll!.error).toBe("tms down");
  expect(ing.lastFullPoll!.error).toBeUndefined();
});
