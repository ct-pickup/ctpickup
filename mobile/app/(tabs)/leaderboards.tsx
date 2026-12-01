import { useAuth } from "@/context/AuthContext";
import { siteOrigin } from "@/lib/env";
import { hapticTap } from "@/lib/haptics";
import { Ionicons } from "@expo/vector-icons";
import FontAwesome from "@expo/vector-icons/FontAwesome";
import { useNavigation, useRouter } from "expo-router";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  FlatList,
  Image,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";

import { ChalkDivider, ChalkEmptyState } from "@/components/chalk";
import { StarsListSkeleton } from "@/components/leaderboard/StarsListSkeleton";
import { AnimatedPressScale } from "@/components/AnimatedPressScale";
import { SelectionPill, useSelectionPill } from "@/components/motion/SelectionPill";
import { StaggerIn } from "@/components/motion/StaggerIn";
import { MOTION } from "@/lib/motion";
import { medalFor, rankDeltas, rankSnapshot } from "@/lib/motionCore";
import { readRankMemory, writeRankMemory } from "@/lib/rankMemory";
import DiscoverPanel from "@/components/discover/DiscoverPanel";
import { DiscoverRequestError, fetchWeeklyPicks, searchPlayers as searchDiscover } from "@/lib/discoverApi";
import type { DiscoverPlayer } from "@shared/discover";
import CtPlusPaywall from "@/components/ctplus/CtPlusPaywall";
import { StarLevelsLink } from "@/components/StarLevels";
import { CTPLUS_ENABLED } from "@/lib/ctplus/config";
import { OptionSheet } from "@/components/OptionSheet";
import {
  GENDER_FILTER_EMPTY_BODY,
  GENDER_FILTER_EMPTY_TITLE,
  GENDER_FILTER_OPTIONS,
  GENDER_FILTER_TITLE,
  genderChipLabel,
  type GenderFilterValue,
} from "@/lib/genderFilterCopy";
import { gamesPlayedText } from "@/lib/pointsCopy";
import { starNumberText } from "@/lib/starFillCore";
import { SeasonCard } from "@/components/season/SeasonCard";
import { standingFromTiers } from "@/lib/seasonCard";
import { fetchSeasonEntered, SEASON_PRIZE_ENABLED } from "@/lib/seasonPrize";
import { StarRating } from "@/components/StarRating";
import { fetchLeaderboardsJson } from "@/lib/leaderboardsApi";
import { perfEnd, perfStart } from "@/lib/perfLog";
import { fetchPlayerCards, topPercentLabel, type PlayerCard } from "@/lib/starRatings";
import { cardCache, leaderboardKey, leaderboardStore } from "@/lib/tabSnapshots";
import { headline, radius, themeColor, useThemedStyles } from "@/theme";

type RegionFilter = "ALL" | "CT" | "NY" | "NJ" | "MD";
type TabId =
  | "stars"
  | "points"
  | "wins"
  | "sessions"
  | "win_rate"
  | "potd"
  | "goalie"
  | "defender"
  | "midfielder"
  | "attacker";

type ApiRow = {
  id: string;
  first_name: string | null;
  last_name: string | null;
  username: string | null;
  instagram: string | null;
  nearest_venue: string | null;
  value: number;
  win_rate?: number;
  games_played?: number;
  /** True position in the full category, from the server. */
  rank?: number;
};

type LeaderboardsPayload = {
  ok?: boolean;
  region: string;
  wins: unknown[];
  sessions: unknown[];
  win_rate: unknown[];
  potd: unknown[];
  goalie: unknown[];
  defender: unknown[];
  midfielder: unknown[];
  attacker: unknown[];
  /** Current-season and all-time points from the points ledger; season is e.g. "Fall 2026". */
  points: unknown[];
  points_all_time: unknown[];
  /** Raw Stars rows (user_id, star, rating_exact, provisional, rank): the season card reads the viewer's own row. */
  tiers: unknown[];
  season: string | null;
  /** Rows returned per category before the player's own and played-with rows. */
  top_n: number;
  /** Size of each full category, for "Showing top 25 of 58". */
  totals: Record<string, number>;
};

type PointsScope = "season" | "all";

type RankedPlayer = {
  user_id: string;
  /** True position in the full Stars ranking, from the server. */
  rank: number;
  games: number;
  points: number;
  name: string;
  username: string | null;
  avatar_url: string | null;
  nearest_venue: string | null;
  card: PlayerCard | null;
};

// Module-level cache — survives tab switches and back-navigation re-mounts.
let _cachedMyCard: PlayerCard | null = null;

const PRIMARY_TABS: Array<{ id: TabId; label: string; icon?: React.ComponentProps<typeof FontAwesome>["name"] }> = [
  { id: "stars", label: "Stars", icon: "star" },
  { id: "points", label: "Points" },
  { id: "wins", label: "Wins" },
  { id: "sessions", label: "Games" },
  { id: "potd", label: "POTD" },
];

const MORE_TABS: Array<{ id: TabId; label: string }> = [
  { id: "win_rate", label: "Win %" },
  { id: "goalie", label: "Goalie" },
  { id: "defender", label: "Defender" },
  { id: "midfielder", label: "Midfielder" },
  { id: "attacker", label: "Attacker" },
];

type PlayersMode = "leaderboard" | "discover";

function isRecord(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === "object";
}

function asRowArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function parsePayload(json: unknown): LeaderboardsPayload | null {
  if (!isRecord(json)) return null;
  if (json.ok === false) return null;
  const region = typeof json.region === "string" ? json.region : "ALL";
  const ok = json.ok === true;
  return {
    ok,
    region,
    wins: asRowArray(json.wins),
    sessions: asRowArray(json.sessions),
    win_rate: asRowArray(json.win_rate),
    potd: asRowArray(json.potd),
    goalie: asRowArray(json.goalie),
    defender: asRowArray(json.defender),
    midfielder: asRowArray(json.midfielder),
    attacker: asRowArray(json.attacker),
    points: asRowArray(json.points),
    points_all_time: asRowArray(json.points_all_time),
    tiers: Array.isArray(json.tiers) ? json.tiers : [],
    season: typeof json.season === "string" && json.season ? json.season : null,
    top_n: typeof json.top_n === "number" && json.top_n > 0 ? json.top_n : 25,
    totals: isRecord(json.totals)
      ? Object.fromEntries(Object.entries(json.totals).filter((e): e is [string, number] => typeof e[1] === "number"))
      : {},
  };
}

function parseRow(v: unknown): ApiRow | null {
  if (!isRecord(v)) return null;
  const id = typeof v.id === "string" ? v.id : null;
  if (!id) return null;
  const value = typeof v.value === "number" && Number.isFinite(v.value) ? v.value : Number(v.value);
  if (!Number.isFinite(value)) return null;
  return {
    id,
    first_name: typeof v.first_name === "string" ? v.first_name : null,
    last_name: typeof v.last_name === "string" ? v.last_name : null,
    username: typeof v.username === "string" ? v.username : null,
    instagram: typeof v.instagram === "string" ? v.instagram : null,
    nearest_venue: typeof v.nearest_venue === "string" ? v.nearest_venue : null,
    value,
    win_rate: typeof v.win_rate === "number" ? v.win_rate : undefined,
    games_played: typeof v.games_played === "number" ? v.games_played : undefined,
    rank: typeof v.rank === "number" ? v.rank : undefined,
  };
}

function displayPlayerName(r: ApiRow): string {
  const full = `${(r.first_name ?? "").trim()} ${(r.last_name ?? "").trim()}`.trim();
  if (full) return full;
  const u = (r.username ?? "").trim();
  return u ? `@${u}` : "Player";
}

function formatStat(tab: TabId, row: ApiRow): string {
  if (tab === "win_rate") {
    const pct = row.value;
    const rounded = Math.abs(pct - Math.round(pct)) < 1e-6 ? String(Math.round(pct)) : pct.toFixed(1);
    return `${rounded}%`;
  }
  if (tab === "points") return Math.round(row.value).toLocaleString();
  return String(Math.round(row.value));
}

function statLabel(tab: TabId): string {
  if (tab === "win_rate") return "WIN%";
  if (tab === "points") return "PTS";
  if (tab === "sessions") return "GAMES";
  return tab.toUpperCase();
}

function initials(name: string): string {
  const parts = name.replace(/^@/, "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].charAt(0).toUpperCase();
  return (parts[0].charAt(0) + parts[parts.length - 1].charAt(0)).toUpperCase();
}

/* --------------------------------------------------------------- screen */

export default function LeaderboardsScreen() {
  useThemedStyles(publish_styles);

  const router = useRouter();
  const navigation = useNavigation();
  const { session, supabase } = useAuth();
  const myUserId = session?.user?.id ?? null;
  const token = session?.access_token ?? null;

  const [tab, setTab] = useState<TabId>("stars");
  // Region filtering is hidden until the location work lands; queries stay unscoped.
  const [region] = useState<RegionFilter>("ALL");
  const [mode, setMode] = useState<PlayersMode>("leaderboard");

  const [picks, setPicks] = useState<DiscoverPlayer[]>([]);
  const [picksLoading, setPicksLoading] = useState(false);
  const [picksLoaded, setPicksLoaded] = useState(false);
  const [picksError, setPicksError] = useState<string | null>(null);
  const [picksRefreshing, setPicksRefreshing] = useState(false);
  const [searchResults, setSearchResults] = useState<DiscoverPlayer[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [pointsScope, setPointsScope] = useState<PointsScope>("season");

  // API-backed tabs (wins/sessions/etc.)
  const [payload, setPayload] = useState<LeaderboardsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // Stars tab: points from /api/leaderboards, stars and percentile from player_cards.
  const [rankedPlayers, setRankedPlayers] = useState<RankedPlayer[]>([]);
  /** Rank change per player since the last app session (positive = moved up). Empty on a first visit. */
  const [deltas, setDeltas] = useState<Record<string, number>>({});
  /** The ranks remembered from before this session; refreshes compare against the same baseline so arrows do not vanish on pull. */
  const rankBaseline = useRef<{ viewerId: string; ranks: Record<string, number> | null } | null>(null);
  /** Size of the Stars ranking when the app had to rank it itself (older server); null when the server sent totals. */
  const [starsTotal, setStarsTotal] = useState<number | null>(null);
  const [myCard, setMyCard] = useState<PlayerCard | null>(_cachedMyCard);
  const [starsLoading, setStarsLoading] = useState(false);
  const [paywallOpen, setPaywallOpen] = useState(false);
  // Gender filter (All / Male / Female). Remembered while the screen is open; every tab is asked for the same filter.
  const [genderFilter, setGenderFilter] = useState<GenderFilterValue>("all");
  const [genderOpen, setGenderOpen] = useState(false);
  /** Season prize: whether the signed-in player entered. Only their own entry is ever fetched. */
  const [inSeason, setInSeason] = useState(false);

  const rowsForTab = useMemo(() => {
    if (!payload) return [];
    const raw =
      tab === "points"
        ? pointsScope === "season"
          ? payload.points
          : payload.points_all_time
        : tab === "wins"
        ? payload.wins
        : tab === "sessions"
          ? payload.sessions
          : tab === "win_rate"
            ? payload.win_rate
            : tab === "potd"
              ? payload.potd
              : tab === "goalie"
                ? payload.goalie
                : tab === "defender"
                  ? payload.defender
                  : tab === "midfielder"
                    ? payload.midfielder
                    : payload.attacker;
    const out: ApiRow[] = [];
    for (const item of raw) {
      const r = parseRow(item);
      if (r) out.push(r);
    }
    return out;
  }, [payload, tab, pointsScope]);

  /**
   * Builds the Stars list from the `tiers` rows of /api/leaderboards.
   *   - Capped server (rows carry a true `rank`): the rows are used as sent, in rank order.
   *   - Anything else (an older deployment that sends the whole list, or rows without ranks): the list is ranked here the
   *     same way the server does it (half-star rating, then season points), then cut to the top STARS_CAP plus the
   *     viewer's own row, each with its true rank. Stars come from the row's `star`, or from player_cards when the row
   *     has none. Played-with rows cannot be known here and are not added.
   * Either way the screen never renders more than STARS_CAP top rows.
   */
  const applyTiers = useCallback(
    async (rowsRaw: unknown[], cap: number) => {
      setStarsLoading(true);
      try {
        type Row = Omit<RankedPlayer, "card"> & { star: number | null; exact: number | null; ratedGames: number | null };
        const rows: Row[] = [];
        let serverRanked = true;
        for (const item of rowsRaw) {
          if (!isRecord(item)) continue;
          const userId = typeof item.user_id === "string" ? item.user_id : null;
          if (!userId) continue;
          const first = typeof item.first_name === "string" ? item.first_name : null;
          const last = typeof item.last_name === "string" ? item.last_name : null;
          const username = typeof item.username === "string" ? item.username : null;
          if (typeof item.rank !== "number") serverRanked = false;
          const starNum = typeof item.star === "number" && Number.isFinite(item.star) ? item.star : null;
          rows.push({
            user_id: userId,
            rank: typeof item.rank === "number" ? item.rank : rows.length + 1,
            star: starNum,
            exact: typeof item.rating_exact === "number" && Number.isFinite(item.rating_exact) ? item.rating_exact : null,
            ratedGames: typeof item.rated_games === "number" && Number.isFinite(item.rated_games) ? item.rated_games : null,
            games: typeof item.games === "number" && Number.isFinite(item.games) ? item.games : 0,
            points: typeof item.points === "number" && Number.isFinite(item.points) ? item.points : 0,
            name: [first, last].filter(Boolean).join(" ").trim() || username || "Player",
            username,
            avatar_url: typeof item.avatar_url === "string" ? item.avatar_url.trim() || null : null,
            nearest_venue: typeof item.nearest_venue === "string" ? item.nearest_venue : null,
          });
        }

        let shown: Row[];
        let total: number | null = null;
        let cards = new Map<string, PlayerCard>();
        if (serverRanked) {
          // A server that sends ranks is the capped one: top rows plus the viewer's and played-with rows.
          shown = [...rows].sort((a, b) => a.rank - b.rank);
          const ids = [...shown.map((p) => p.user_id), ...(myUserId ? [myUserId] : [])];
          if (supabase) cards = cardCache.getAll(ids) ?? (await fetchPlayerCards(supabase, ids));
          cardCache.putAll(cards);
          // Rank-change arrows: compare with the ranks this device saw last time (no server needed), then remember today's.
          if (myUserId) {
            if (rankBaseline.current?.viewerId !== myUserId) rankBaseline.current = { viewerId: myUserId, ranks: await readRankMemory(myUserId) };
            const list = shown.map((r) => ({ user_id: r.user_id, rank: r.rank }));
            const base = rankBaseline.current.ranks;
            setDeltas(base ? rankDeltas(base, list) : {});
            void writeRankMemory(myUserId, { ...(base ?? {}), ...rankSnapshot(list) });
          }
        } else {
          // Fallback ranking. Needs every row's stars: the row's own, else player_cards for the whole list.
          if (supabase && rows.some((r) => r.star == null)) {
            cards = await fetchPlayerCards(supabase, [...rows.map((p) => p.user_id), ...(myUserId ? [myUserId] : [])]);
          }
          const starOf = (r: Row) => r.star ?? cards.get(r.user_id)?.star ?? -1;
          const ranked = [...rows]
            .sort((a, b) => starOf(b) - starOf(a) || b.points - a.points)
            .map((r, i) => ({ ...r, rank: i + 1 }));
          total = ranked.length;
          shown = ranked.filter((r) => r.rank <= cap || r.user_id === myUserId);
          // Percentile and the hero card need player_cards for the rows we actually show.
          if (supabase && rows.every((r) => r.star != null)) {
            cards = await fetchPlayerCards(supabase, [...shown.map((p) => p.user_id), ...(myUserId ? [myUserId] : [])]);
          }
        }
        setStarsTotal(total);

        setRankedPlayers(
          shown
            .map(({ star, exact, ratedGames, ...p }) => {
              const base = cards.get(p.user_id) ?? (star != null ? { star, provisional: false, percentile: null } : null);
              // The server sends the exact rating for the rows it returns; the stars themselves stay the stored half stars.
              return { ...p, card: base ? { ...base, exact: exact ?? base.exact ?? null, ratedGames: ratedGames ?? base.ratedGames ?? null } : null };
            })
            .sort((a, b) => a.rank - b.rank),
        );

        const mineBase = myUserId ? (cards.get(myUserId) ?? null) : null;
        const mineRow = myUserId ? shown.find((r) => r.user_id === myUserId) : undefined;
        const mine = mineBase ? { ...mineBase, exact: mineRow?.exact ?? mineBase.exact ?? null } : null;
        _cachedMyCard = mine;
        setMyCard(mine);
      } catch (e) {
        console.error("[leaderboards] applyTiers failed:", e);
        setRankedPlayers([]);
      } finally {
        setStarsLoading(false);
      }
    },
    [myUserId, supabase],
  );

  /** Puts a /api/leaderboards answer on screen. Returns false when it is not a usable answer. */
  const showPayload = useCallback(
    (json: unknown): boolean => {
      const parsed = parsePayload(json);
      if (!parsed) return false;
      setErr(null);
      setPayload(parsed);
      if (SEASON_PRIZE_ENABLED) void fetchSeasonEntered(token).then(setInSeason);
      void applyTiers(isRecord(json) && Array.isArray(json.tiers) ? (json.tiers as unknown[]) : [], parsed.top_n);
      return true;
    },
    [applyTiers, token],
  );

  /**
   * quiet: the screen already shows a snapshot (from the prefetch or the last visit), so refresh without a spinner and without
   * clearing anything; a failed quiet refresh keeps what is on screen.
   */
  const load = useCallback(
    async (isRefresh: boolean, quiet = false) => {
      if (!siteOrigin()) {
        setErr("App configuration error. Please restart.");
        setLoading(false);
        return;
      }
      if (isRefresh) setRefreshing(true);
      else if (!quiet) {
        setLoading(true);
        setErr(null);
      }
      try {
        const r = await fetchLeaderboardsJson({ token, region, gender: genderFilter });
        if (!r.ok) {
          if (!quiet) {
            setErr("Something went wrong. Please try again.");
            setPayload(null);
          }
          return;
        }
        if (!showPayload(r.json)) {
          if (!quiet) {
            setErr("Unexpected response from server.");
            setPayload(null);
          }
          return;
        }
        if (myUserId) leaderboardStore.set(myUserId, leaderboardKey(region, genderFilter), { json: r.json });
        perfEnd("players:content");
      } catch (e) {
        console.error("[leaderboards] failed:", e);
        if (!quiet) {
          setErr("Something went wrong. Please try again.");
          setPayload(null);
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [region, genderFilter, token, myUserId, showPayload],
  );

  useLayoutEffect(() => {
    // Open instantly from a snapshot when there is one (filled by the quiet prefetch after Home rendered), then refresh quietly.
    perfStart("players:content");
    const snap = myUserId ? leaderboardStore.get(myUserId, leaderboardKey(region, genderFilter)) : null;
    if (snap && showPayload(snap.json)) {
      setLoading(false);
      perfEnd("players:content");
      void load(false, true);
      return;
    }
    void load(false);
    // The snapshot is read once per filter change; showPayload and load change with those too.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  useLayoutEffect(() => {
    navigation.setOptions({ headerRight: undefined });
  }, [navigation]);

  const loadPicks = useCallback(
    async (refresh: boolean) => {
      if (!token) return;
      if (refresh) setPicksRefreshing(true);
      else setPicksLoading(true);
      setPicksError(null);
      try {
        const res = await fetchWeeklyPicks(token);
        setPicks(Array.isArray(res.players) ? res.players : []);
        setPicksLoaded(true);
      } catch (e) {
        setPicksError(e instanceof DiscoverRequestError ? e.message : "We could not load your picks right now.");
      } finally {
        setPicksLoading(false);
        setPicksRefreshing(false);
      }
    },
    [token],
  );

  const onDiscoverSearch = useCallback(
    (q: string) => {
      if (!q) {
        setSearchResults(null);
        setSearchError(null);
        return;
      }
      if (!token) return;
      setSearching(true);
      setSearchError(null);
      void (async () => {
        try {
          setSearchResults(await searchDiscover(token, q));
        } catch (e) {
          setSearchError(e instanceof DiscoverRequestError ? e.message : "We could not run that search right now.");
          setSearchResults(null);
        } finally {
          setSearching(false);
        }
      })();
    },
    [token],
  );

  const onRefresh = useCallback(() => void load(true), [load]);

  const moreActive = MORE_TABS.some((m) => m.id === tab);
  const tabPill = useSelectionPill<string>(moreActive ? "more" : tab);
  const moreLabel = moreActive ? (MORE_TABS.find((m) => m.id === tab)?.label ?? "More") : "More";

  /* --------------------------------------------------------- renderers */

  function renderTabBar() {
    return (
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.tabScroll}
        contentContainerStyle={styles.tabRow}
        keyboardShouldPersistTaps="handled"
      >
        <SelectionPill style={tabPill.pillStyle} />
        {PRIMARY_TABS.map((t) => {
          const on = tab === t.id;
          return (
            <AnimatedPressScale
              key={t.id}
              onLayout={tabPill.onLayoutFor(t.id)}
              pressedScale={MOTION.pressScale.chip}
              onPress={() => {
                void hapticTap();
                setTab(t.id);
              }}
              accessibilityRole="tab"
              accessibilityState={{ selected: on }}
              style={[styles.tabPill, on ? (tabPill.ready ? styles.tabPillOnClear : styles.tabPillOn) : styles.tabPillOff]}
            >
              {t.icon ? (
                <FontAwesome name={t.icon} size={13} color={on ? themeColor().onPitch : themeColor().text} style={{ marginRight: 4 }} />
              ) : null}
              <Text style={[styles.tabPillText, on && styles.tabPillTextOn]} numberOfLines={1}>
                {t.label}
              </Text>
            </AnimatedPressScale>
          );
        })}
        <AnimatedPressScale
          onLayout={tabPill.onLayoutFor("more")}
          pressedScale={MOTION.pressScale.chip}
          onPress={() => {
            void hapticTap();
            setMoreOpen(true);
          }}
          accessibilityRole="button"
          style={[styles.tabPill, moreActive ? (tabPill.ready ? styles.tabPillOnClear : styles.tabPillOn) : styles.tabPillOff]}
        >
          <Text style={[styles.tabPillText, moreActive && styles.tabPillTextOn]} numberOfLines={1}>
            {moreLabel}
          </Text>
          <FontAwesome
            name="caret-down"
            size={13}
            color={moreActive ? themeColor().onPitch : themeColor().text}
            style={{ marginLeft: 4 }}
          />
        </AnimatedPressScale>
        <AnimatedPressScale
          pressedScale={MOTION.pressScale.chip}
          onPress={() => {
            void hapticTap();
            setGenderOpen(true);
          }}
          style={[styles.tabPill, genderFilter !== "all" ? styles.tabPillOn : styles.tabPillOff]}
          accessibilityRole="button"
          accessibilityLabel={`${genderChipLabel(genderFilter)}. Change gender filter.`}
        >
          <Text style={[styles.tabPillText, genderFilter !== "all" && styles.tabPillTextOn]} numberOfLines={1}>
            {genderChipLabel(genderFilter)}
          </Text>
          <FontAwesome name="caret-down" size={13} color={genderFilter !== "all" ? themeColor().onPitch : themeColor().text} style={{ marginLeft: 4 }} />
        </AnimatedPressScale>
      </ScrollView>
    );
  }

  function renderHero() {
    if (myCard === null && starsLoading) {
      return <View style={[styles.hero, styles.heroSkeleton]} />;
    }
    const topPct = topPercentLabel(myCard);

    return (
      <View style={[styles.hero, styles.heroCompact]}>
        <View style={styles.heroLeft}>
          <View style={styles.heroLine}>
            <Text style={styles.heroLabel}>Your rating</Text>
            {myCard ? (
              <StarRating value={myCard.star} exact={myCard.exact} provisional={myCard.provisional} size="md" showLevel={false} style={styles.heroStarsInline} />
            ) : (
              <Text style={styles.heroSubInline} numberOfLines={2}>
                Shows here after your first rated games.
              </Text>
            )}
          </View>
          <View style={styles.heroMeta}>
            {topPct ? <Text style={styles.heroTopSmall}>{topPct}</Text> : null}
            <StarLevelsLink />
          </View>
        </View>
      </View>
    );
  }

  const topN = payload?.top_n ?? 25;

  /** "Showing top 25 of 58" and, when CT+ is on, the full-leaderboard prompt. */
  function renderCapFooter(total: number | undefined) {
    const shown = total != null && total > topN ? `Showing top ${topN} of ${total}` : null;
    if (!shown && !CTPLUS_ENABLED) return null;
    return (
      <View style={styles.capFooter}>
        {shown ? <Text style={styles.capFooterText}>{shown}</Text> : null}
        {CTPLUS_ENABLED ? (
          <Pressable onPress={() => setPaywallOpen(true)} hitSlop={8} accessibilityRole="button">
            <Text style={styles.capFooterLink}>See the full leaderboard with CT+</Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

  function renderRankedRow(item: RankedPlayer, index: number) {
    const rank = item.rank;
    const mine = myUserId != null && item.user_id === myUserId;
    const top3 = rank <= 3;
    const medal = medalFor(rank);
    const delta = deltas[item.user_id] ?? 0;
    const gapBefore = rank > topN && index > 0 && (rankedPlayers[index - 1]?.rank ?? 0) <= topN;
    return (
      <StaggerIn key={item.user_id} index={index}>
      <AnimatedPressScale
        onPress={() => router.push(`/player/${item.user_id}`)}
        pressedScale={MOTION.pressScale.card}
        accessibilityRole="button"
        style={[styles.playerRow, mine && styles.playerRowMine, medal && styles[`row_${medal}`], gapBefore && styles.gapBefore]}
        accessibilityLabel={`${rank}. ${item.name}${delta > 0 ? `, up ${delta}` : delta < 0 ? `, down ${-delta}` : ""}`}
      >
        <View style={styles.rankCol}>
          <View style={[styles.rankCell, top3 && styles.rankCircleTop3, medal && styles[`medal_${medal}`]]}>
            <Text style={[styles.rankText, top3 && styles.rankTextTop3, mine && styles.onPanelText, medal && styles[`medalText_${medal}`]]}>{rank}</Text>
          </View>
          {delta !== 0 ? (
            <Text style={[styles.delta, delta > 0 ? styles.deltaUp : styles.deltaDown]} numberOfLines={1}>
              {delta > 0 ? `▲${delta}` : `▼${-delta}`}
            </Text>
          ) : null}
        </View>

        <View style={[styles.avatarRing, { borderColor: themeColor().line }]}>
          {item.avatar_url ? (
            <Image source={{ uri: item.avatar_url }} style={styles.avatarImg} />
          ) : (
            <View style={[styles.avatarImg, styles.avatarFallback]}>
              <Text style={[styles.avatarFallbackText, { color: themeColor().text }]}>{initials(item.name)}</Text>
            </View>
          )}
        </View>

        <View style={styles.playerInfo}>
          <View style={styles.nameLine}>
            <Text style={[styles.playerName, styles.nameFlex, mine && styles.onPanelText]} numberOfLines={1}>
              {item.name}
            </Text>
            {mine ? (
              <View style={styles.youTag}>
                <Text style={styles.youTagText}>You</Text>
              </View>
            ) : null}
            {mine && inSeason ? (
              <View style={styles.seasonTag}>
                <Text style={styles.seasonTagText}>In the season</Text>
              </View>
            ) : null}
          </View>
          {item.card ? (
            <StarRating value={item.card.star} exact={item.card.exact} provisional={item.card.provisional} size="sm" showValue={false} style={styles.playerStars} />
          ) : null}
          <Text style={[styles.playerStats, mine && styles.onPanelText]} numberOfLines={1}>
            {gamesPlayedText(item.games)}
          </Text>
        </View>

        <View style={styles.ptsBlock}>
          <Text style={[styles.ptsValue, mine && styles.onPanelText]}>{item.card ? starNumberText(item.card.star, item.card.exact) : "–"}</Text>
          <Text style={[styles.ptsLabel, mine && styles.onPanelText]}>Rating</Text>
        </View>
        <FontAwesome name="chevron-right" size={13} color={themeColor().muted} style={{ marginLeft: 4 }} />
      </AnimatedPressScale>
      </StaggerIn>
    );
  }

  function renderStarsTab() {
    const myRow = myUserId ? (rankedPlayers.find((p) => p.user_id === myUserId) ?? null) : null;
    return (
      <View style={styles.listFlex}>
      <ScrollView
        style={styles.listFlex}
        contentContainerStyle={styles.tierContent}
        refreshControl={<RefreshControl refreshing={refreshing || starsLoading} onRefresh={onRefresh} tintColor={themeColor().pitchText} />}
      >
        {renderHero()}

        <View style={styles.sectionHeaderRow}>
          <View style={styles.sectionHeaderLeft}>
            <Ionicons name="people" size={16} color={themeColor().pitchText} />
            <Text style={styles.sectionTitle}>Top Players</Text>
          </View>
        </View>

        {(starsLoading || loading) && rankedPlayers.length === 0 && !err ? (
          <StarsListSkeleton />
        ) : rankedPlayers.length === 0 ? (
          <ChalkEmptyState
            graphic="circle"
            title={genderFilter !== "all" ? GENDER_FILTER_EMPTY_TITLE : "No rated players yet"}
            body={genderFilter !== "all" ? GENDER_FILTER_EMPTY_BODY : "Complete a session to earn your rating."}
            style={styles.emptyStatsWrap}
          />
        ) : (
          <View style={{ gap: 8 }}>{rankedPlayers.map((p, i) => renderRankedRow(p, i))}</View>
        )}
        {renderCapFooter(starsTotal ?? payload?.totals.tiers)}

        <ChalkDivider style={styles.sectionDivider} />

        <View style={styles.climbCard}>
          <View style={styles.climbIcon}>
            <FontAwesome name="line-chart" size={18} color={themeColor().pitchText} />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={styles.climbTitle}>Climb the ranks</Text>
            <Text style={styles.climbSub}>Play more verified games to move up.</Text>
          </View>
        </View>
      </ScrollView>
      {myRow ? (
        <Pressable
          onPress={() => router.push("/(tabs)/account")}
          style={({ pressed }) => [styles.pinnedYou, pressed && { opacity: 0.9 }]}
          accessibilityRole="button"
          accessibilityLabel={`You are ranked ${myRow.rank}${starsTotal ?? payload?.totals.tiers ? ` of ${starsTotal ?? payload?.totals.tiers}` : ""}. Opens your profile.`}
        >
          <View style={[styles.rankCell, styles.pinnedRank]}>
            <Text style={[styles.rankText, styles.onPanelText]}>{myRow.rank}</Text>
          </View>
          <View style={styles.youTag}>
            <Text style={styles.youTagText}>You</Text>
          </View>
          {myRow.card ? <StarRating value={myRow.card.star} exact={myRow.card.exact} provisional={myRow.card.provisional} size="sm" showValue={false} /> : null}
          <View style={{ flex: 1 }} />
          {myRow.card ? <Text style={[styles.pinnedRating, styles.onPanelText]}>{starNumberText(myRow.card.star, myRow.card.exact)}</Text> : null}
          {(deltas[myRow.user_id] ?? 0) !== 0 ? (
            <Text style={[styles.delta, (deltas[myRow.user_id] ?? 0) > 0 ? styles.deltaUp : styles.deltaDown]}>
              {(deltas[myRow.user_id] ?? 0) > 0 ? `▲${deltas[myRow.user_id]}` : `▼${-(deltas[myRow.user_id] ?? 0)}`}
            </Text>
          ) : null}
          <FontAwesome name="chevron-up" size={12} color={themeColor().onPitchPanel} />
        </Pressable>
      ) : null}
      </View>
    );
  }

  function renderPointsHeader() {
    const seasonLabel = payload?.season ?? "This season";
    const scopes: Array<{ id: PointsScope; label: string }> = [
      { id: "season", label: seasonLabel },
      { id: "all", label: "All time" },
    ];
    return (
      <View>
        {SEASON_PRIZE_ENABLED && payload ? (
          <View style={styles.seasonCardWrap}>
            <SeasonCard standing={standingFromTiers(payload.tiers, myUserId, payload.totals.tiers)} />
          </View>
        ) : null}
        <View style={styles.scopeRow}>
          {scopes.map((sc) => {
            const on = pointsScope === sc.id;
            return (
              <Pressable
                key={sc.id}
                onPress={() => {
                  void hapticTap();
                  setPointsScope(sc.id);
                }}
                style={[styles.scopePill, on ? styles.tabPillOn : styles.tabPillOff]}
                accessibilityRole="button"
                accessibilityState={{ selected: on }}
              >
                <Text style={[styles.tabPillText, on && styles.tabPillTextOn]} numberOfLines={1}>
                  {sc.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    );
  }

  function renderApiTab() {
    const listEmpty = !loading && !err && payload != null && rowsForTab.length === 0;
    return (
      <FlatList
        style={styles.listFlex}
        ListHeaderComponent={tab === "points" && !err ? renderPointsHeader() : null}
        data={err ? [] : rowsForTab}
        keyExtractor={(item) => item.id}
        initialNumToRender={10}
        maxToRenderPerBatch={10}
        windowSize={7}
        contentContainerStyle={err || rowsForTab.length === 0 ? styles.listContentGrow : styles.listContent}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={themeColor().pitchText} />}
        ItemSeparatorComponent={() => <View style={{ height: 10 }} />}
        ListEmptyComponent={
          loading ? (
            <StarsListSkeleton rows={8} />
          ) : err ? (
            <View style={styles.emptyStateBlock}>
              <Text style={styles.errText}>{err}</Text>
              <Pressable onPress={() => void load(false)} style={({ pressed }) => [styles.retryBtn, pressed && { opacity: 0.9 }]}>
                <Text style={styles.retryBtnText}>Retry</Text>
              </Pressable>
            </View>
          ) : listEmpty ? (
            <ChalkEmptyState
              graphic="circle"
              title={genderFilter !== "all" ? GENDER_FILTER_EMPTY_TITLE : tab === "points" && pointsScope === "season" ? "No points yet this season" : "No stats yet"}
              body={genderFilter !== "all" ? GENDER_FILTER_EMPTY_BODY : "Play some runs to appear here!"}
              style={styles.emptyStatsWrap}
            />
          ) : null
        }
        ListFooterComponent={err || rowsForTab.length === 0 ? null : renderCapFooter(payload?.totals[tab === "points" ? (pointsScope === "season" ? "points" : "points_all_time") : tab === "sessions" ? "sessions" : tab])}
        renderItem={({ item, index }) => {
          const rank = item.rank ?? index + 1;
          const mine = myUserId != null && item.id === myUserId;
          const top3 = rank <= 3;
          const gapBefore = rank > topN && index > 0 && (rowsForTab[index - 1]?.rank ?? 0) <= topN;
          const name = displayPlayerName(item);
          return (
            <StaggerIn index={index}>
            <AnimatedPressScale
              onPress={() => router.push(`/player/${encodeURIComponent(item.id)}`)}
              pressedScale={MOTION.pressScale.card}
              accessibilityRole="button"
              style={[styles.playerRow, mine && styles.playerRowMine, gapBefore && styles.gapBefore]}
            >
              <View style={[styles.rankCell, top3 && styles.rankCircleTop3, medalFor(rank) && styles[`medal_${medalFor(rank)!}`]]}>
                <Text style={[styles.rankText, top3 && styles.rankTextTop3, mine && styles.onPanelText, medalFor(rank) && styles[`medalText_${medalFor(rank)!}`]]}>{rank}</Text>
              </View>
              <View style={[styles.avatarRing, { borderColor: themeColor().line }]}>
                <View style={[styles.avatarImg, styles.avatarFallback]}>
                  <Text style={[styles.avatarFallbackText, { color: themeColor().text }]}>{initials(name)}</Text>
                </View>
              </View>
              <View style={styles.playerInfo}>
                <View style={styles.nameLine}>
                  <Text style={[styles.playerName, styles.nameFlex, mine && styles.onPanelText]} numberOfLines={1}>
                    {name}
                  </Text>
                  {mine ? (
                    <View style={styles.youTag}>
                      <Text style={styles.youTagText}>You</Text>
                    </View>
                  ) : null}
                  {mine && inSeason ? (
                    <View style={styles.seasonTag}>
                      <Text style={styles.seasonTagText}>In the season</Text>
                    </View>
                  ) : null}
                </View>
                {item.username ? (
                  <Text style={[styles.playerStats, mine && styles.onPanelText]} numberOfLines={1}>
                    @{item.username}
                  </Text>
                ) : null}
              </View>
              <View style={styles.ptsBlock}>
                <Text style={styles.ptsValue}>{formatStat(tab, item)}</Text>
                <Text style={styles.ptsLabel}>{statLabel(tab)}</Text>
              </View>
            </AnimatedPressScale>
            </StaggerIn>
          );
        }}
      />
    );
  }

  return (
    <View style={styles.root}>
      <View style={styles.segment} accessibilityRole="tablist">
        {(["leaderboard", "discover"] as PlayersMode[]).map((m) => {
          const on = mode === m;
          return (
            <Pressable
              key={m}
              accessibilityRole="tab"
              accessibilityState={{ selected: on }}
              onPress={() => {
                void hapticTap();
                setMode(m);
                if (m === "discover" && !picksLoaded && !picksLoading) void loadPicks(false);
              }}
              style={[styles.segmentItem, on && styles.segmentItemOn]}
            >
              <Text style={[styles.segmentText, on && styles.segmentTextOn]}>
                {m === "leaderboard" ? "Leaderboard" : "Discover"}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {mode === "discover" ? (
        <DiscoverPanel
          loading={picksLoading}
          error={picksError}
          players={picks}
          onRefresh={() => void loadPicks(true)}
          refreshing={picksRefreshing}
          searching={searching}
          searchError={searchError}
          searchResults={searchResults}
          onSearch={onDiscoverSearch}
        />
      ) : (
        <>
          {renderTabBar()}
          <View style={styles.listWrap}>{tab === "stars" ? renderStarsTab() : renderApiTab()}</View>
        </>
      )}

      {CTPLUS_ENABLED ? (
        <CtPlusPaywall
          visible={paywallOpen}
          design={null}
          data={null}
          onClose={() => setPaywallOpen(false)}
          onPurchased={() => setPaywallOpen(false)}
        />
      ) : null}

      <OptionSheet
        visible={genderOpen}
        title={GENDER_FILTER_TITLE}
        options={GENDER_FILTER_OPTIONS}
        selected={genderFilter}
        onSelect={(v) => setGenderFilter(v)}
        onClose={() => setGenderOpen(false)}
      />

      {/* More tabs dropdown */}
      <Modal visible={moreOpen} transparent animationType="fade" onRequestClose={() => setMoreOpen(false)}>
        <Pressable style={styles.moreBackdrop} onPress={() => setMoreOpen(false)}>
          <View style={styles.moreSheet}>
            <Text style={styles.moreTitle}>More rankings</Text>
            {MORE_TABS.map((m) => {
              const on = tab === m.id;
              return (
                <Pressable
                  key={m.id}
                  onPress={() => {
                    void hapticTap();
                    setTab(m.id);
                    setMoreOpen(false);
                  }}
                  style={({ pressed }) => [styles.moreRow, pressed && { backgroundColor: themeColor().overlaySubtle }]}
                >
                  <Text style={[styles.moreRowText, on && { color: themeColor().pitchText, fontWeight: "800" }]}>{m.label}</Text>
                  {on ? <FontAwesome name="check" size={14} color={themeColor().pitchText} /> : null}
                </Pressable>
              );
            })}
          </View>
        </Pressable>
      </Modal>
    </View>
  );
}

function make_styles() {
  return StyleSheet.create({
  root: { flex: 1, backgroundColor: themeColor().bg },
  headerFilterBtn: { marginRight: 4, padding: 4, justifyContent: "center", alignItems: "center" },

  /* tab bar */
  tabScroll: {
    flexGrow: 0,
    flexShrink: 0,
    maxHeight: 54,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: themeColor().line,
  },
  tabRow: { flexDirection: "row", alignItems: "center", paddingHorizontal: 12, paddingVertical: 8, gap: 8 },
  tabPill: {
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 8,
    paddingHorizontal: 16,
    borderRadius: 999,
  },
  tabPillOff: { borderWidth: 1, borderColor: themeColor().line, backgroundColor: "transparent" },
  tabPillOn: { backgroundColor: themeColor().pitch, borderWidth: 0 },
  /* once the selection pill has measured the chips it carries the colour; the chip itself goes clear */
  tabPillOnClear: { backgroundColor: "transparent", borderWidth: 0 },
  tabPillText: { color: themeColor().text, fontWeight: "600", fontSize: 14, fontFamily: "Inter_600SemiBold" },
  tabPillTextOn: { color: themeColor().onPitch, fontWeight: "800" },
  scopeRow: { flexDirection: "row", gap: 8, marginBottom: 12 },
  scopePill: { flexShrink: 1, paddingVertical: 8, paddingHorizontal: 16, borderRadius: 999 },

  listWrap: { flex: 1, minHeight: 0 },
  listFlex: { flex: 1 },
  listContentGrow: { flexGrow: 1, justifyContent: "center", paddingHorizontal: 16, paddingVertical: 24 },
  listContent: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 32 },
  tierContent: { paddingHorizontal: 16, paddingTop: 16, paddingBottom: 40 },

  /* hero */
  hero: {
    borderRadius: radius.card,
    borderWidth: 1,
    borderColor: themeColor().line,
    padding: 16,
    flexDirection: "row",
    alignItems: "center",
    overflow: "hidden",
    minHeight: 148,
  },
  heroSkeleton: {
    backgroundColor: themeColor().overlaySubtle,
    borderColor: themeColor().overlay,
  },
  heroLeft: { flex: 1, minWidth: 0 },
  heroLabel: { color: themeColor().pitchText, fontSize: 13, fontFamily: "Inter_700Bold", fontWeight: "800",},
  heroStars: { marginTop: 8 },
  heroTop: { color: themeColor().text, fontSize: 24, ...headline, marginTop: 8 },
  heroCompact: { minHeight: 0, paddingVertical: 12 },
  heroLine: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: 10, rowGap: 6 },
  heroStarsInline: { flexShrink: 1, flexWrap: "wrap" },
  heroSubInline: { flex: 1, color: themeColor().muted, fontSize: 13, fontFamily: "Inter_400Regular" },
  heroMeta: { flexDirection: "row", alignItems: "center", gap: 12, marginTop: 6 },
  heroTopSmall: { color: themeColor().text, fontSize: 13, fontFamily: "Inter_700Bold", fontWeight: "700" },
  heroSub: { color: themeColor().muted, fontSize: 13, fontFamily: "Inter_400Regular", marginTop: 8 },

  /* section header */
  sectionHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: 24,
    marginBottom: 12,
  },
  sectionHeaderLeft: { flexDirection: "row", alignItems: "center", gap: 8 },
  sectionTitle: { color: themeColor().text, fontSize: 16, fontFamily: "Inter_700Bold", fontWeight: "800",},
  segment: {
    flexDirection: "row",
    margin: 12,
    padding: 3,
    borderRadius: radius.pill,
    backgroundColor: themeColor().overlaySubtle,
  },
  segmentItem: { flex: 1, alignItems: "center", paddingVertical: 8, borderRadius: radius.pill },
  segmentItemOn: { backgroundColor: themeColor().bg },
  segmentText: { fontSize: 14, fontFamily: "Inter_600SemiBold", fontWeight: "600", color: themeColor().muted },
  segmentTextOn: { color: themeColor().text },
  regionDropdown: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderColor: themeColor().overlay,
    backgroundColor: themeColor().overlaySubtle,
    borderRadius: 999,
    paddingVertical: 4,
    paddingHorizontal: 12,
  },
  regionDropdownText: { color: themeColor().text, fontSize: 13, fontFamily: "Inter_700Bold", fontWeight: "700" },

  /* player row */
  playerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    backgroundColor: themeColor().card,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: themeColor().overlay,
    padding: 12,
  },
  playerRowMine: { borderColor: themeColor().pitchText, backgroundColor: themeColor().pitchPanel },
  rankCell: { width: 30, alignItems: "center", justifyContent: "center" },
  rankCircleTop3: {
    width: 30,
    height: 30,
    borderRadius: 12,
    borderWidth: 1.5,
    borderColor: themeColor().pitchText,
    backgroundColor: themeColor().pitchPanel,
  },
  rankText: { color: themeColor().muted, fontSize: 14, fontFamily: "Inter_700Bold", fontWeight: "800" },
  rankTextTop3: { color: themeColor().onPitchPanel },
  rankCol: { alignItems: "center", gap: 2 },
  /* top three: a subtle medal tint on the rank circle and a hairline of the same colour on the row */
  medal_gold: { borderColor: themeColor().medalGold, backgroundColor: themeColor().overlaySubtle },
  medal_silver: { borderColor: themeColor().medalSilver, backgroundColor: themeColor().overlaySubtle },
  medal_bronze: { borderColor: themeColor().medalBronze, backgroundColor: themeColor().overlaySubtle },
  medalText_gold: { color: themeColor().medalGold },
  medalText_silver: { color: themeColor().medalSilver },
  medalText_bronze: { color: themeColor().medalBronze },
  row_gold: { borderColor: themeColor().medalGold },
  row_silver: { borderColor: themeColor().medalSilver },
  row_bronze: { borderColor: themeColor().medalBronze },
  delta: { fontSize: 10, fontFamily: "Inter_700Bold", fontWeight: "700" },
  deltaUp: { color: themeColor().success },
  deltaDown: { color: themeColor().coralText },
  /* floats above the tab bar with room for the centre + button (56pt, 26pt above the bar), so nothing sits under it */
  pinnedYou: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    marginHorizontal: 16,
    marginBottom: 34,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: radius.card,
    borderWidth: 1,
    borderColor: themeColor().pitchText,
    backgroundColor: themeColor().pitchPanel,
  },
  pinnedRating: { fontSize: 18, ...headline },
  pinnedRank: { width: 30, height: 30, borderRadius: 12, borderWidth: 1.5, borderColor: themeColor().pitchText },
  onPanelText: { color: themeColor().onPitchPanel },
  gapBefore: { marginTop: 16 },
  nameLine: { flexDirection: "row", alignItems: "center", gap: 6 },
  nameFlex: { flexShrink: 1 },
  youTag: { paddingHorizontal: 8, paddingVertical: 1, borderRadius: 999, backgroundColor: themeColor().pitch },
  youTagText: { color: themeColor().onPitch, fontSize: 11, fontFamily: "Inter_700Bold", fontWeight: "700" },
  seasonCardWrap: { paddingBottom: 10 },
  seasonTag: { paddingHorizontal: 8, paddingVertical: 1, borderRadius: 999, borderWidth: 1, borderColor: themeColor().pitchText },
  seasonTagText: { color: themeColor().pitchText, fontSize: 11, fontFamily: "Inter_700Bold", fontWeight: "700" },
  capFooter: { alignItems: "center", gap: 6, paddingVertical: 16 },
  capFooterText: { color: themeColor().muted, fontSize: 13, fontFamily: "Inter_500Medium" },
  capFooterLink: { color: themeColor().pitchText, fontSize: 13, fontFamily: "Inter_600SemiBold", fontWeight: "600" },
  avatarRing: { width: 46, height: 46, borderRadius: 999, borderWidth: 2, padding: 4 },
  avatarImg: { width: "100%", height: "100%", borderRadius: 999 },
  avatarFallback: { backgroundColor: themeColor().overlaySubtle, alignItems: "center", justifyContent: "center" },
  avatarFallbackText: { fontSize: 16, fontFamily: "Inter_700Bold", fontWeight: "800" },
  playerInfo: { flex: 1, minWidth: 0 },
  playerName: { color: themeColor().text, fontSize: 16, fontFamily: "Inter_700Bold", fontWeight: "700", flexShrink: 1 },
  playerStars: { marginTop: 4 },
  playerStats: { color: themeColor().muted, fontSize: 13, fontFamily: "Inter_400Regular", marginTop: 4 },
  ptsBlock: { alignItems: "flex-end", minWidth: 52 },
  ptsValue: { color: themeColor().text, fontSize: 24, ...headline, },
  ptsSeason: { color: themeColor().muted, fontSize: 10, fontFamily: "Inter_600SemiBold", fontWeight: "600" },
  ptsLabel: { color: themeColor().muted, fontSize: 13, fontFamily: "Inter_700Bold", fontWeight: "700",},

  /* climb card */
  sectionDivider: { marginTop: 24, marginBottom: 16 },
  climbCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    backgroundColor: themeColor().card,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: themeColor().overlay,
    padding: 16,
  },
  climbIcon: {
    width: 44,
    height: 44,
    borderRadius: 12,
    backgroundColor: themeColor().pitchPanel,
    alignItems: "center",
    justifyContent: "center",
  },
  climbTitle: { color: themeColor().text, fontSize: 16, fontFamily: "Inter_700Bold", fontWeight: "800" },
  climbSub: { color: themeColor().muted, fontSize: 13, fontFamily: "Inter_400Regular", marginTop: 4, lineHeight: 16 },

  /* empty / error */
  emptyStateBlock: { alignItems: "center", justifyContent: "center", gap: 16, paddingVertical: 24 },
  emptyStatsWrap: { paddingVertical: 48 },
  errText: { color: themeColor().coralText, fontSize: 14, fontFamily: "Inter_400Regular", textAlign: "center", lineHeight: 20 },
  retryBtn: {
    paddingVertical: 8,
    paddingHorizontal: 16,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: themeColor().pitchText,
    backgroundColor: themeColor().pitchPanel,
  },
  retryBtnText: { color: themeColor().onPitchPanel, fontWeight: "800", fontSize: 14, fontFamily: "Inter_700Bold" },

  heroLink: { marginTop: 12 },

  /* region modal */
  modalRoot: { flex: 1, justifyContent: "flex-end", backgroundColor: themeColor().scrim },
  modalBackdrop: { ...StyleSheet.absoluteFill },
  modalSheet: {
    backgroundColor: themeColor().bg,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderTopWidth: 1,
    borderColor: themeColor().overlay,
    paddingHorizontal: 20,
    paddingTop: 8,
    paddingBottom: 28,
  },
  modalHandle: { alignSelf: "center", width: 40, height: 4, borderRadius: 10, backgroundColor: themeColor().overlay, marginBottom: 16 },
  modalTitle: { color: themeColor().text, fontSize: 20, ...headline, marginBottom: 16, textAlign: "center" },
  modalChips: { flexDirection: "row", flexWrap: "wrap", gap: 8, justifyContent: "center", marginBottom: 20 },
  modalChip: {
    minWidth: 72,
    paddingVertical: 12,
    paddingHorizontal: 20,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: themeColor().line,
    backgroundColor: themeColor().overlaySubtle,
    alignItems: "center",
  },
  modalChipOn: { borderColor: themeColor().pitchText, backgroundColor: themeColor().pitch },
  modalChipText: { color: themeColor().text, fontWeight: "800", fontSize: 16, fontFamily: "Inter_700Bold" },
  modalChipTextOn: { color: themeColor().onPitch },
  modalCloseBtn: {
    marginTop: 4,
    paddingVertical: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: themeColor().overlay,
    backgroundColor: themeColor().overlaySubtle,
    alignItems: "center",
  },
  modalCloseBtnText: { color: themeColor().text, fontWeight: "700", fontSize: 16, fontFamily: "Inter_700Bold" },

  /* more dropdown */
  moreBackdrop: { flex: 1, backgroundColor: themeColor().scrim, paddingTop: 96, paddingHorizontal: 16 },
  moreSheet: {
    alignSelf: "flex-end",
    minWidth: 200,
    backgroundColor: themeColor().card,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: themeColor().overlay,
    paddingVertical: 8,
    paddingHorizontal: 4,
  },
  moreTitle: {
    color: themeColor().muted,
    fontSize: 13, fontFamily: "Inter_700Bold",
    fontWeight: "700",
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  moreRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 12,
    paddingHorizontal: 12,
    borderRadius: 10,
  },
  moreRowText: { color: themeColor().text, fontSize: 16, fontFamily: "Inter_600SemiBold", fontWeight: "600" },
});
}
let styles = make_styles();
function publish_styles() {
  styles = make_styles();
}

