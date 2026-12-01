import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { AVATAR_PREFETCH_COUNT, firstScreenFromLeaderboards } from "../../mobile/lib/firstScreen";
import { perfEnd, perfNote, perfStart } from "../../mobile/lib/perfLog";
import { createCardCache, createSnapshotStore } from "../../mobile/lib/tabCache";
import { connectionAllowsPrefetch, prefetchAlreadyStarted, resetPrefetchForTests, startTabPrefetch, type PrefetchTask, type Scheduler } from "../../mobile/lib/tabPrefetchCore";

/** A scheduler the test drives by hand: timers fire when `advance` passes their time. */
function fakeScheduler() {
  let t = 0;
  let id = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const sched: Scheduler = {
    setTimeout: (fn, ms) => {
      timers.set(++id, { at: t + ms, fn });
      return id;
    },
    clearTimeout: (h) => void timers.delete(h as number),
  };
  const advance = async (ms: number) => {
    const end = t + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      t = due[1].at;
      timers.delete(due[0]);
      due[1].fn();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    }
    t = end;
  };
  return { sched, advance, pending: () => timers.size, now: () => t };
}
const task = (id: string, log: string[], opts: { fail?: boolean } = {}): PrefetchTask => ({
  id,
  run: async () => {
    log.push(id);
    if (opts.fail) throw new Error("boom");
  },
});
const ok = { loggedIn: true, connectionOk: true };

beforeEach(() => resetPrefetchForTests());

describe("1. it runs once per launch, after Home is idle", () => {
  it("waits for the idle delay, then runs the tasks one at a time, in order, staggered", async () => {
    const f = fakeScheduler();
    const log: string[] = [];
    const times: Record<string, number> = {};
    const mk = (id: string): PrefetchTask => ({ id, run: async () => { log.push(id); times[id] = f.now(); } });
    startTabPrefetch({ tasks: [mk("players"), mk("profile"), mk("third")], gate: () => ok, idleMs: 1500, staggerMs: 1200, scheduler: f.sched });
    await f.advance(1499);
    expect(log).toEqual([]); // Home gets its idle time first
    await f.advance(1);
    expect(log).toEqual(["players"]);
    await f.advance(1199);
    expect(log).toEqual(["players"]); // not two at once
    await f.advance(1);
    expect(log).toEqual(["players", "profile"]);
    await f.advance(1200);
    expect(log).toEqual(["players", "profile", "third"]);
    expect(times).toEqual({ players: 1500, profile: 2700, third: 3900 });
  });

  it("a second start in the same launch does nothing: not on every tab change or remount", async () => {
    const f = fakeScheduler();
    const log: string[] = [];
    const skips: string[] = [];
    startTabPrefetch({ tasks: [task("a", log)], gate: () => ok, scheduler: f.sched });
    await f.advance(10_000);
    expect(prefetchAlreadyStarted()).toBe(true);
    startTabPrefetch({ tasks: [task("a", log)], gate: () => ok, scheduler: f.sched, onSkip: (r) => skips.push(r) });
    await f.advance(10_000);
    expect(log).toEqual(["a"]);
    expect(skips).toEqual(["already_started"]);
  });

  it("one failing task does not stop the next", async () => {
    const f = fakeScheduler();
    const log: string[] = [];
    startTabPrefetch({ tasks: [task("bad", log, { fail: true }), task("good", log)], gate: () => ok, scheduler: f.sched });
    await f.advance(10_000);
    expect(log).toEqual(["bad", "good"]);
  });
});

describe("2. it never runs when it should not", () => {
  it("nothing for a logged out user: no timer, no task", async () => {
    const f = fakeScheduler();
    const log: string[] = [];
    const skips: string[] = [];
    startTabPrefetch({ tasks: [task("a", log)], gate: () => ({ loggedIn: false, connectionOk: true }), scheduler: f.sched, onSkip: (r) => skips.push(r) });
    expect(f.pending()).toBe(0);
    await f.advance(60_000);
    expect(log).toEqual([]);
    expect(skips).toEqual(["logged_out"]);
    expect(prefetchAlreadyStarted()).toBe(false); // signing in later can still run it
  });

  it("nothing on a poor connection", async () => {
    const f = fakeScheduler();
    const log: string[] = [];
    const skips: string[] = [];
    startTabPrefetch({ tasks: [task("a", log)], gate: () => ({ loggedIn: true, connectionOk: false }), scheduler: f.sched, onSkip: (r) => skips.push(r) });
    await f.advance(60_000);
    expect(log).toEqual([]);
    expect(skips).toEqual(["poor_connection"]);
  });

  it("the rules are checked again before every task: sign out or lose signal mid way and nothing more runs", async () => {
    const f = fakeScheduler();
    const log: string[] = [];
    let signedIn = true;
    startTabPrefetch({ tasks: [task("a", log), task("b", log), task("c", log)], gate: () => ({ loggedIn: signedIn, connectionOk: true }), scheduler: f.sched });
    await f.advance(1500);
    expect(log).toEqual(["a"]);
    signedIn = false;
    await f.advance(10_000);
    expect(log).toEqual(["a"]);
  });

  it("cancel (the user left, the app went to the background) stops what has not started, and lets a later start try again", async () => {
    const f = fakeScheduler();
    const log: string[] = [];
    const run = startTabPrefetch({ tasks: [task("a", log), task("b", log)], gate: () => ok, scheduler: f.sched });
    await f.advance(1500);
    run.cancel();
    await f.advance(10_000);
    expect(log).toEqual(["a"]);
    expect(prefetchAlreadyStarted()).toBe(false);
    startTabPrefetch({ tasks: [task("a2", log)], gate: () => ok, scheduler: f.sched });
    await f.advance(10_000);
    expect(log).toEqual(["a", "a2"]);
  });

  it("a finished run is final: cancel afterwards does not allow a second run", async () => {
    const f = fakeScheduler();
    const log: string[] = [];
    const run = startTabPrefetch({ tasks: [task("a", log)], gate: () => ok, scheduler: f.sched });
    await f.advance(10_000);
    run.cancel();
    startTabPrefetch({ tasks: [task("again", log)], gate: () => ok, scheduler: f.sched });
    await f.advance(10_000);
    expect(log).toEqual(["a"]);
  });

  it("what counts as a poor connection", () => {
    expect(connectionAllowsPrefetch({ isConnected: true, isInternetReachable: true, type: "wifi" })).toBe(true);
    expect(connectionAllowsPrefetch({ isConnected: true, isInternetReachable: true, type: "cellular", cellularGeneration: "4g" })).toBe(true);
    expect(connectionAllowsPrefetch({ isConnected: false, isInternetReachable: false })).toBe(false);
    expect(connectionAllowsPrefetch({ isConnected: true, isInternetReachable: false, type: "wifi" })).toBe(false);
    expect(connectionAllowsPrefetch({ isConnected: true, isInternetReachable: true, type: "cellular", cellularGeneration: "3g" })).toBe(false);
    expect(connectionAllowsPrefetch({ isConnected: true, isInternetReachable: true, type: "cellular", cellularGeneration: "2g" })).toBe(false);
    expect(connectionAllowsPrefetch({ isConnected: true, isInternetReachable: true, type: "cellular", isConnectionExpensive: true, cellularGeneration: null })).toBe(false);
    expect(connectionAllowsPrefetch({ isConnected: null, isInternetReachable: null })).toBe(true); // unknown yet: the first answer is on its way
  });
});

describe("3. the cache is used on first open, and only for the same person", () => {
  it("a snapshot is returned for its person and key, and for nobody else", () => {
    const store = createSnapshotStore<{ n: number }>();
    store.set("u1", "ALL|all", { n: 1 });
    expect(store.get("u1", "ALL|all")).toEqual({ n: 1 });
    expect(store.get("u2", "ALL|all")).toBeNull(); // a different person never sees it
    expect(store.get("u1", "ALL|female")).toBeNull(); // a different filter never sees it
    expect(store.get(null, "ALL|all")).toBeNull();
    store.clear();
    expect(store.get("u1", "ALL|all")).toBeNull();
  });
  it("fresh for a while, then stale (still shown, refreshed quietly)", () => {
    let now = 0;
    const store = createSnapshotStore<number>({ ttlMs: 1000, now: () => now });
    store.set("u", "k", 7);
    expect(store.isFresh("u", "k")).toBe(true);
    now = 1500;
    expect(store.isFresh("u", "k")).toBe(false);
    expect(store.get("u", "k")).toBe(7);
  });
  it("cards: all or nothing, so a partly cached list never shows half", () => {
    const c = createCardCache<number>(3);
    c.putAll(new Map([["a", 1], ["b", 2]]));
    expect(c.getAll(["a", "b"])).toEqual(new Map([["a", 1], ["b", 2]]));
    expect(c.getAll(["a", "z"])).toBeNull();
    c.putAll(new Map([["c", 3], ["d", 4]])); // over the size: the oldest goes
    expect(c.getAll(["a"])).toBeNull();
    expect(c.getAll(["d"])).toEqual(new Map([["d", 4]]));
  });
  it("the first screen is read from the same answer the screen reads, capped to 12 avatars, no private fields", () => {
    const tiers = Array.from({ length: 30 }, (_, i) => ({ user_id: `u${i}`, avatar_url: i % 5 === 0 ? null : `https://img/${i}.jpg`, email: "x@y", score: 99 }));
    const f = firstScreenFromLeaderboards({ tiers });
    expect(f.ids).toHaveLength(30);
    expect(f.avatars).toHaveLength(AVATAR_PREFETCH_COUNT);
    expect(f.avatars.every((u) => u.startsWith("https://"))).toBe(true);
    expect(JSON.stringify(f)).not.toMatch(/email|score/);
    expect(firstScreenFromLeaderboards(null)).toEqual({ ids: [], avatars: [] });
  });
  it("the screens open from the snapshot first and refresh quietly", () => {
    const players = readFileSync("mobile/app/(tabs)/leaderboards.tsx", "utf8");
    expect(players).toContain("leaderboardStore.get(myUserId, leaderboardKey(region, genderFilter))");
    expect(players).toContain("void load(false, true)");
    expect(players).toContain("cardCache.getAll(ids)");
    const me = readFileSync("mobile/app/(tabs)/account.tsx", "utf8");
    expect(me).toContain('profileHalfStore.get(uid, "me")');
    expect(me).toContain('statsHalfStore.get(uid, "me")');
    // the screen still loads its own data on focus, so it always refreshes
    expect(me).toContain("void loadProfile();");
    expect(me).toContain("void loadStats();");
  });
});

describe("4. same routes, same filters, own data only", () => {
  const tasks = readFileSync("mobile/lib/tabPrefetchTasks.ts", "utf8");
  const api = readFileSync("mobile/lib/leaderboardsApi.ts", "utf8");
  it("the Players screen and the prefetch call the very same function", () => {
    const players = readFileSync("mobile/app/(tabs)/leaderboards.tsx", "utf8");
    expect(players).toContain("fetchLeaderboardsJson({ token, region, gender: genderFilter })");
    expect(tasks).toContain('fetchLeaderboardsJson({ token: ctx.token, region: "ALL", gender: "all" })');
    expect(players).toContain('useState<RegionFilter>("ALL")');
    expect(players).toContain('useState<GenderFilterValue>("all")');
    expect(api).toContain("/api/leaderboards");
  });
  it("the Profile prefetch loads the signed in person's own rows through the screen's own functions", () => {
    expect(tasks).toContain("loadProfileHalf<Record<string, unknown>>(ctx.supabase, ctx.userId)");
    expect(tasks).toContain("loadStatsHalf(ctx.supabase, ctx.userId, ctx.token)");
    const bundle = readFileSync("mobile/lib/profileBundle.ts", "utf8");
    expect(bundle.match(/\.eq\("id", uid\)/g)).toHaveLength(2);
    const me = readFileSync("mobile/app/(tabs)/account.tsx", "utf8");
    expect(me).toContain("loadProfileHalf<ProfileRow>(supabase, uid)");
    expect(me).toContain("loadStatsHalf(supabase, uid, accessToken)");
  });
  it("it does not run the badge celebration or write anything to the server or to storage", () => {
    expect(tasks).not.toMatch(/writeSeenBadges|newlyEarnedBadges|\.insert\(|\.update\(|\.upsert\(|AsyncStorage|method: "POST"/);
  });
  it("the hook ignores a logged out user, clears memory on sign out, stops in the background", () => {
    const hook = readFileSync("mobile/hooks/useTabPrefetch.ts", "utf8");
    expect(hook).toContain("clearTabSnapshots()");
    expect(hook).toContain('st !== "active"');
    expect(hook).toContain("connectionAllowsPrefetch(connection.current)");
    const home = readFileSync("mobile/app/(tabs)/index.tsx", "utf8");
    expect(home).toContain("useTabPrefetch(live.loadCount > 0)");
  });
});

describe("5. timing marks", () => {
  it("log the time to content only when switched on, and once", () => {
    const out: string[] = [];
    let t = 1000;
    delete process.env.EXPO_PUBLIC_PERF_LOG;
    perfStart("x", () => t);
    expect(perfEnd("x", () => t + 5, (l) => out.push(l))).toBeNull(); // off: nothing
    process.env.EXPO_PUBLIC_PERF_LOG = "1";
    perfStart("players:content", () => t);
    t = 1234;
    expect(perfEnd("players:content", () => t, (l) => out.push(l))).toBe(234);
    expect(perfEnd("players:content", () => t, (l) => out.push(l))).toBeNull();
    perfNote("prefetch:players", 120.4, (l) => out.push(l));
    expect(out).toEqual(["[perf] players:content 234ms", "[perf] prefetch:players 120ms"]);
    delete process.env.EXPO_PUBLIC_PERF_LOG;
  });
});
