import { describe, it, expect, beforeEach } from "vitest";
import { createTtlCache } from "./ttlCache.js";
import { cacheCapacityEvictions, cacheCoalescedWaits, cacheHits, cacheMisses } from "./metrics.js";

beforeEach(() => {
  cacheHits.reset();
  cacheMisses.reset();
  cacheCapacityEvictions.reset();
  cacheCoalescedWaits.reset();
});

// A controllable clock so expiry is deterministic without real timers.
function fakeClock(start = 0) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe("createTtlCache", () => {
  it("returns a stored value within the TTL", () => {
    const clock = fakeClock();
    const cache = createTtlCache<number>({ defaultTtlMs: 1000, now: clock.now });

    cache.set("a", 42);
    clock.advance(999);

    expect(cache.get("a")).toBe(42);
  });

  it("evicts and returns undefined once the entry expires", () => {
    const clock = fakeClock();
    const cache = createTtlCache<number>({ defaultTtlMs: 1000, now: clock.now });

    cache.set("a", 42);
    clock.advance(1000);

    expect(cache.get("a")).toBeUndefined();
    // A second read still misses (entry was evicted, not just hidden).
    expect(cache.get("a")).toBeUndefined();
  });

  it("returns undefined for a key that was never set", () => {
    const cache = createTtlCache<number>({ defaultTtlMs: 1000 });
    expect(cache.get("missing")).toBeUndefined();
  });

  it("honors a per-entry TTL override", () => {
    const clock = fakeClock();
    const cache = createTtlCache<string>({ defaultTtlMs: 1000, now: clock.now });

    cache.set("short", "x", 100);
    clock.advance(150);

    expect(cache.get("short")).toBeUndefined();
  });

  it("delete and clear remove entries", () => {
    const cache = createTtlCache<string>({ defaultTtlMs: 1000 });

    cache.set("a", "1");
    cache.set("b", "2");
    cache.delete("a");
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBe("2");

    cache.clear();
    expect(cache.get("b")).toBeUndefined();
  });

  it("evicts the oldest key (FIFO) when maxSize is exceeded (#316)", () => {
    const cache = createTtlCache<string>({ defaultTtlMs: 1000, maxSize: 2 });

    cache.set("a", "1");
    cache.set("b", "2");
    cache.set("c", "3"); // exceeds cap -> evicts oldest ("a")

    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBe("2");
    expect(cache.get("c")).toBe("3");
  });

  it("re-setting an existing key does not trigger eviction", () => {
    const cache = createTtlCache<string>({ defaultTtlMs: 1000, maxSize: 2 });

    cache.set("a", "1");
    cache.set("b", "2");
    cache.set("a", "updated"); // existing key -> no growth, no eviction

    expect(cache.get("a")).toBe("updated");
    expect(cache.get("b")).toBe("2");
  });

  describe("metrics (#284)", () => {
    async function counterValue(counter: typeof cacheHits, cache: string): Promise<number | undefined> {
      return (await counter.get()).values.find((v) => v.labels.cache === cache)?.value;
    }

    it("increments cache_hits_total on get() hit", async () => {
      const cache = createTtlCache<string>({ defaultTtlMs: 1000, cacheName: "test" });
      cache.set("k", "v");
      cache.get("k");
      expect(await counterValue(cacheHits, "test")).toBe(1);
    });

    it("increments cache_misses_total on get() miss", async () => {
      const cache = createTtlCache<string>({ defaultTtlMs: 1000, cacheName: "test" });
      cache.get("nonexistent");
      expect(await counterValue(cacheMisses, "test")).toBe(1);
    });

    it("increments cache_misses_total on expired entry", async () => {
      const clock = fakeClock();
      const cache = createTtlCache<string>({
        defaultTtlMs: 100,
        now: clock.now,
        cacheName: "test",
      });
      cache.set("k", "v");
      clock.advance(100);
      cache.get("k");
      expect(await counterValue(cacheMisses, "test")).toBe(1);
    });

    it("does not register metrics when cacheName is omitted", async () => {
      const cache = createTtlCache<string>({ defaultTtlMs: 1000 });
      cache.set("k", "v");
      cache.get("k");
      cache.get("missing");
      expect((await cacheHits.get()).values).toHaveLength(0);
      expect((await cacheMisses.get()).values).toHaveLength(0);
    });

    it("increments cache_capacity_evictions_total exactly once on a single FIFO eviction", async () => {
      const cache = createTtlCache<string>({
        defaultTtlMs: 1000,
        maxSize: 2,
        cacheName: "cap-test",
      });

      cache.set("a", "1");
      cache.set("b", "2");
      // This insert exceeds the cap and evicts "a".
      cache.set("c", "3");

      expect(await counterValue(cacheCapacityEvictions, "cap-test")).toBe(1);
      // A re-insert of an existing key must not trigger another eviction.
      cache.set("b", "updated");
      expect(await counterValue(cacheCapacityEvictions, "cap-test")).toBe(1);
    });

    it("does not increment cache_capacity_evictions_total when cacheName is omitted", async () => {
      const cache = createTtlCache<string>({ defaultTtlMs: 1000, maxSize: 1 });
      cache.set("a", "1");
      cache.set("b", "2"); // evicts "a", but no name -> no metric
      expect((await cacheCapacityEvictions.get()).values).toHaveLength(0);
    });

    it("increments cache_coalesced_waits_total for each caller that joins an in-flight load", async () => {
      let resolveLoad!: (v: string) => void;
      const loader = () =>
        new Promise<string>((resolve) => {
          resolveLoad = resolve;
        });

      const cache = createTtlCache<string>({
        defaultTtlMs: 1000,
        cacheName: "coalesce-test",
      });

      // First caller starts the load; second and third callers coalesce onto it.
      const p1 = cache.getOrLoad("k", loader);
      const p2 = cache.getOrLoad("k", loader);
      const p3 = cache.getOrLoad("k", loader);

      resolveLoad("value");
      await Promise.all([p1, p2, p3]);

      // p1 started the load (0 coalesced waits); p2 and p3 each joined it.
      expect(await counterValue(cacheCoalescedWaits, "coalesce-test")).toBe(2);
    });

    it("does not increment cache_coalesced_waits_total when cacheName is omitted", async () => {
      let resolveLoad!: (v: string) => void;
      const loader = () =>
        new Promise<string>((resolve) => {
          resolveLoad = resolve;
        });

      const cache = createTtlCache<string>({ defaultTtlMs: 1000 });
      const p1 = cache.getOrLoad("k", loader);
      const p2 = cache.getOrLoad("k", loader);
      resolveLoad("v");
      await Promise.all([p1, p2]);

      expect((await cacheCoalescedWaits.get()).values).toHaveLength(0);
    });
  });
});
