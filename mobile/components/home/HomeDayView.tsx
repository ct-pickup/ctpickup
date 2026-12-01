import FontAwesome from "@expo/vector-icons/FontAwesome";
import { Pressable, StyleSheet, Text, View } from "react-native";
import Animated, { FadeIn } from "react-native-reanimated";

import { AnimatedPressScale } from "@/components/AnimatedPressScale";
import { splitLocation } from "@/components/games/GameCards";
import { useReduceMotion } from "@/hooks/useReduceMotion";
import {
  emptyDayTitle,
  openAction,
  openSpotsLabel,
  yoursStatusLabel,
  type DayView,
  type WeekMine,
  type WeekOpen,
} from "@/lib/homeCalendarDay";
import { MOTION, staggerDelay } from "@/lib/motion";
import { fmtPickupTimeEt } from "@/lib/pickup/runStartAtDisplay";
import type { TournamentListItem } from "@/lib/tournamentEntryCore";
import { whenText } from "@/lib/tournamentEntryCore";
import { headline, radius, themeColor, useThemedStyles } from "@/theme";

/**
 * What is on the selected day, in three groups: Yours, Open pickups, Tournaments. Each group is time ordered by groupWeek().
 * Shows only what the week response allows: a time, the public venue line, spots left, and a status. Never a price.
 */
export function HomeDayView({
  view,
  isToday,
  now,
  joiningId,
  levels,
  onOpenRun,
  onJoin,
  onOpenTournament,
  onGetGame,
}: {
  view: DayView;
  isToday: boolean;
  now: number;
  joiningId: string | null;
  /** Extra detail the old calendar fetch has for a joined game, by run id. */
  levels: ReadonlyMap<string, string>;
  onOpenRun: (id: string) => void;
  onJoin: (run: WeekOpen) => void;
  onOpenTournament: (t: TournamentListItem) => void;
  onGetGame: () => void;
}) {
  useThemedStyles(publish_styles);
  const reduceMotion = useReduceMotion();
  const enter = (i: number) => (reduceMotion ? undefined : FadeIn.duration(MOTION.duration.fast).delay(staggerDelay(i)));
  const empty = view.yours.length + view.open.length + view.tournaments.length === 0;

  if (empty) {
    return (
      <View style={[styles.card, styles.emptyCard]}>
        <Text style={styles.emptyTitle} numberOfLines={1}>
          {emptyDayTitle(isToday)}
        </Text>
        <Pressable accessibilityRole="button" onPress={onGetGame} style={({ pressed }) => [styles.accentBtn, pressed && styles.pressed]}>
          <Text style={styles.accentBtnText}>Get a game</Text>
        </Pressable>
      </View>
    );
  }

  let n = 0;
  return (
    <View>
      {view.yours.length > 0 ? (
        <Group label="Yours">
          {view.yours.map((g) => (
            <Animated.View key={g.id} entering={enter(n++)}>
              <YoursRow game={g} level={levels.get(g.id) ?? null} onPress={() => onOpenRun(g.id)} />
            </Animated.View>
          ))}
        </Group>
      ) : null}
      {view.open.length > 0 ? (
        <Group label="Open pickups">
          {view.open.map((o) => (
            <Animated.View key={o.id} entering={enter(n++)}>
              <OpenRow run={o} busy={joiningId === o.id} onOpen={() => onOpenRun(o.id)} onJoin={() => onJoin(o)} />
            </Animated.View>
          ))}
        </Group>
      ) : null}
      {view.tournaments.length > 0 ? (
        <Group label="Tournaments">
          {view.tournaments.map((t) => (
            <Animated.View key={t.id} entering={enter(n++)}>
              <TournamentRow item={t} now={now} onPress={() => onOpenTournament(t)} />
            </Animated.View>
          ))}
        </Group>
      ) : null}
    </View>
  );
}

function Group({ label, children }: { label: string; children: React.ReactNode }) {
  useThemedStyles(publish_styles);
  return (
    <View style={styles.group}>
      <Text style={styles.groupLabel} accessibilityRole="header">
        {label}
      </Text>
      {children}
    </View>
  );
}

function YoursRow({ game, level, onPress }: { game: WeekMine; level: string | null; onPress: () => void }) {
  useThemedStyles(publish_styles);
  const { field, town } = splitLocation(game.location_text, game.title);
  const time = fmtPickupTimeEt(game.start_at, game.time_tbd);
  const status = yoursStatusLabel(game.my_status);
  return (
    <AnimatedPressScale
      onPress={onPress}
      pressedScale={MOTION.pressScale.card}
      style={[styles.card, styles.gameCard]}
      accessibilityRole="button"
      accessibilityLabel={`${field}, ${time}, ${status}`}
    >
      <View style={styles.gameTop}>
        <Text style={styles.when} numberOfLines={1}>
          {time}
        </Text>
        <View style={styles.statusPill}>
          <Text style={styles.statusText}>{status}</Text>
        </View>
      </View>
      <Text style={styles.gameTitle} numberOfLines={1}>
        {field}
      </Text>
      <Text style={styles.gameSub} numberOfLines={1}>
        {[town, level].filter(Boolean).join(" · ")}
      </Text>
    </AnimatedPressScale>
  );
}

function OpenRow({ run, busy, onOpen, onJoin }: { run: WeekOpen; busy: boolean; onOpen: () => void; onJoin: () => void }) {
  useThemedStyles(publish_styles);
  const { field, town } = splitLocation(run.location_text, run.title);
  const time = fmtPickupTimeEt(run.start_at, run.time_tbd);
  const action = openAction(run);
  const spots = run.time_tbd ? "Time to be set" : openSpotsLabel(run.spots_left);
  return (
    <AnimatedPressScale
      onPress={onOpen}
      pressedScale={MOTION.pressScale.card}
      style={[styles.card, styles.gameCard]}
      accessibilityRole="button"
      accessibilityLabel={`${field}, ${time}, ${spots}`}
    >
      <View style={styles.gameTop}>
        <Text style={styles.when} numberOfLines={1}>
          {time}
        </Text>
        <Text style={[styles.spots, run.spots_left <= 0 && styles.spotsFull]} numberOfLines={1}>
          {spots}
        </Text>
      </View>
      <View style={styles.openBottom}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={styles.gameTitle} numberOfLines={1}>
            {field}
          </Text>
          {town ? (
            <Text style={styles.gameSub} numberOfLines={1}>
              {town}
            </Text>
          ) : null}
        </View>
        <Pressable
          onPress={action === "view" ? onOpen : onJoin}
          disabled={busy}
          hitSlop={6}
          style={({ pressed }) => [styles.joinBtn, action === "view" && styles.joinBtnQuiet, pressed && styles.pressed, busy && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel={action === "join" ? `Join ${field}` : action === "waitlist" ? `Join the waitlist for ${field}` : `View ${field}`}
        >
          <Text style={[styles.joinText, action === "view" && styles.joinTextQuiet]}>
            {busy ? "…" : action === "join" ? "Join" : action === "waitlist" ? "Waitlist" : "View"}
          </Text>
        </Pressable>
      </View>
    </AnimatedPressScale>
  );
}

function TournamentRow({ item, now, onPress }: { item: TournamentListItem; now: number; onPress: () => void }) {
  useThemedStyles(publish_styles);
  const when = whenText(item, now);
  return (
    <AnimatedPressScale
      onPress={onPress}
      pressedScale={MOTION.pressScale.card}
      style={[styles.card, styles.tourCard]}
      accessibilityRole="button"
      accessibilityLabel={`${item.title}. ${item.live ? "Live. " : ""}${when}.`}
    >
      <View style={styles.tourIcon}>
        <FontAwesome name="trophy" size={16} color={themeColor().onPitchPanel} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={styles.gameTop}>
          <Text style={styles.gameTitle} numberOfLines={1}>
            {item.title}
          </Text>
          {item.live ? (
            <View style={styles.livePill}>
              <Text style={styles.liveText}>Live</Text>
            </View>
          ) : null}
        </View>
        <Text style={styles.gameSub} numberOfLines={1}>
          {[when, item.venue].filter(Boolean).join(" · ")}
        </Text>
      </View>
      <FontAwesome name="angle-right" size={18} color={themeColor().muted} />
    </AnimatedPressScale>
  );
}

function make_styles() {
  const c = themeColor();
  return StyleSheet.create({
    pressed: { opacity: 0.88 },
    group: { marginBottom: 6 },
    groupLabel: { fontSize: 13, fontFamily: "Inter_600SemiBold", color: c.muted, marginBottom: 6, marginTop: 2 },
    card: { backgroundColor: c.card, borderWidth: 1, borderColor: c.line, borderRadius: radius.card, overflow: "hidden", marginBottom: 8 },
    gameCard: { padding: 14, gap: 3 },
    gameTop: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
    when: { flexShrink: 1, fontSize: 13, fontFamily: "Inter_600SemiBold", color: c.pitchText },
    spots: { fontSize: 13, fontFamily: "Inter_600SemiBold", color: c.muted },
    spotsFull: { color: c.text },
    gameTitle: { flexShrink: 1, fontSize: 18, ...headline, color: c.text },
    gameSub: { fontSize: 13, fontFamily: "Inter_400Regular", color: c.muted },
    statusPill: { borderRadius: radius.pill, borderWidth: 1, borderColor: c.pitchText, paddingHorizontal: 8, paddingVertical: 2 },
    statusText: { fontSize: 12, fontFamily: "Inter_600SemiBold", color: c.pitchText },
    openBottom: { flexDirection: "row", alignItems: "center", gap: 10 },
    joinBtn: { backgroundColor: c.accent, borderRadius: radius.button, paddingVertical: 8, paddingHorizontal: 16 },
    joinBtnQuiet: { backgroundColor: "transparent", borderWidth: 1, borderColor: c.line },
    joinText: { color: c.onAccent, fontSize: 14, fontFamily: "Inter_600SemiBold" },
    joinTextQuiet: { color: c.text },
    tourCard: { flexDirection: "row", alignItems: "center", gap: 12, padding: 12 },
    tourIcon: { width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center", backgroundColor: c.pitchPanel },
    livePill: { backgroundColor: c.accent, borderRadius: radius.pill, paddingHorizontal: 8, paddingVertical: 2 },
    liveText: { fontSize: 11, fontFamily: "Inter_700Bold", color: c.onAccent },
    emptyCard: { minHeight: 64, paddingHorizontal: 16, paddingVertical: 12, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 },
    emptyTitle: { flexShrink: 1, fontSize: 15, fontFamily: "Inter_600SemiBold", color: c.text },
    accentBtn: { backgroundColor: c.accent, borderRadius: radius.button, paddingVertical: 8, paddingHorizontal: 16 },
    accentBtnText: { color: c.onAccent, fontSize: 14, fontFamily: "Inter_600SemiBold" },
  });
}
let styles = make_styles();
function publish_styles() {
  styles = make_styles();
}
