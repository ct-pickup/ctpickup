import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import { sendPushToUsers } from "@/lib/push/sendExpoPush";
import { notifyBracketLive } from "@/lib/tournament/bracketLivePush";
import { getSupabaseAdmin } from "@/lib/server/runtimeClients";
import { fullPersonName } from "@/lib/tournament/displayNames";
import { isMissingColumn } from "@/lib/tournament/paymentConfig";
import { PAID_OR_READY_CAPTAIN_STATUSES } from "@/lib/tournament/outdoorTournamentConstants";
import { logMatchScore, startMatch } from "@/lib/tournament/logScore";
import { recalculateOutdoorGroupStandings } from "@/lib/tournament/recalculateOutdoorGroupStandings";
import { forgetMatchRecords, loadMatchRatings, loadRatingOptions, rateScoredMatch, setRatingOptions } from "@/lib/tournament/ratedTournament";
import { ratingOptionsView } from "@/shared/ratedTournament";
import { loadExactRatings } from "@/lib/ratings/exactRatings";
import { seedTeams } from "@/lib/tournament/seeding";
import { effectiveGroupSizes, loadTournamentFormat } from "@/lib/tournament/formatSettings";
import { MAX_TOURNAMENT_TEAMS, MIN_TOURNAMENT_TEAMS, planFormat, scheduleAllGroups, validateGroupSizes } from "@/lib/tournament/tournamentFormat";
import { planFirstKnockoutRound, planSingleGroupKnockout, strengthOf, type GroupFinish, type StandingLike } from "@/lib/tournament/knockoutPairing";
import { rankGroupByRule, tieNote } from "@/lib/tournament/tiebreak";
import { loadTiebreakRule } from "@/lib/tournament/tiebreakSetting";
import { drawSeededGroups } from "@/lib/tournament/seededDraw";
import { recordTournamentActivationChange } from "@/lib/admin/surfaceHealth";
import { finishTournament, isFinished } from "@/lib/tournament/finishTournament";
import { CONFIRM_REQUIRED_CODE, groupsNeedConfirm, groupsWipeMessage, knockoutNeedsConfirm, knockoutWipeMessage, loadWipeSummary } from "@/lib/tournament/generateGuard";

export const runtime = "nodejs";

function bearer(req: Request) {
  const auth = req.headers.get("authorization") || "";
  return auth.startsWith("Bearer ") ? auth.slice(7) : null;
}

type RankedRow = { group_id: string; team_id: string; rank: number; note: string | null; capped_goal_difference: number | null; strength_of_schedule: number | null };

/** Every group's table in the order the tournament's tiebreaker gives, with a plain note for a place settled by a tiebreaker. */
function rankedStandings(rule: Parameters<typeof rankGroupByRule>[0], members: Record<string, unknown>[], matches: Record<string, unknown>[]): RankedRow[] {
  const byGroup = new Map<string, StandingLike[]>();
  for (const m of members) {
    const gid = String(m.group_id);
    byGroup.set(gid, [...(byGroup.get(gid) ?? []), { team_id: String(m.team_id), points: Number(m.points) || 0, goal_difference: Number(m.goal_difference) || 0, goals_for: Number(m.goals_for) || 0, wins: Number(m.wins) || 0, draws: Number(m.draws) || 0, losses: Number(m.losses) || 0, tiebreak_draw: m.tiebreak_draw == null ? null : Number(m.tiebreak_draw) }]);
  }
  const groupMatches = matches
    .filter((m) => String(m.stage) === "group")
    .map((m) => ({ team_a_id: (m.team_a_id as string | null) ?? null, team_b_id: (m.team_b_id as string | null) ?? null, score_a: (m.score_a as number | null) ?? null, score_b: (m.score_b as number | null) ?? null, completed_at: (m.completed_at as string | null) ?? null }));
  const out: RankedRow[] = [];
  for (const [gid, list] of byGroup) {
    for (const r of rankGroupByRule(rule, list, groupMatches)) {
      out.push({ group_id: gid, team_id: r.team_id, rank: r.rank, note: tieNote(r), capped_goal_difference: r.capped_goal_difference, strength_of_schedule: r.strength_of_schedule });
    }
  }
  return out;
}

export async function GET(req: Request) {
  try {
  const admin = getSupabaseAdmin();
  const token = bearer(req);
  if (!token) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const u = await admin.auth.getUser(token);
  if (!u.data.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const prof = await admin.from("profiles").select("is_admin").eq("id", u.data.user.id).maybeSingle();
  if (!prof.data?.is_admin) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const { searchParams } = new URL(req.url);
  const tournament_id = searchParams.get("tournament_id");
  if (!tournament_id) {
    return NextResponse.json({ error: "Missing tournament_id query parameter" }, { status: 400 });
  }

  const [teamsRes, matchesRes, standingsRes] = await Promise.all([
    admin
      .from("tournament_captains")
      .select("id, team_name, captain_name, user_id")
      .eq("tournament_id", tournament_id)
      .in("status", [...PAID_OR_READY_CAPTAIN_STATUSES]),
    admin
      .from("tournament_matches")
      .select("*")
      .eq("tournament_id", tournament_id)
      .order("match_number", { ascending: true }),
    admin.from("tournament_group_members").select("*").eq("tournament_id", tournament_id),
  ]);

  if (teamsRes.error) return NextResponse.json({ error: teamsRes.error.message }, { status: 500 });
  if (matchesRes.error) return NextResponse.json({ error: matchesRes.error.message }, { status: 500 });
  if (standingsRes.error) return NextResponse.json({ error: standingsRes.error.message }, { status: 500 });

  const teams = (teamsRes.data ?? []) as { id: string; team_name: string; captain_name: string; user_id?: string | null }[];
  const capIds = teams.map((t) => String(t.id));

  type RosterPlayer = { name: string; team_id: string; team_name: string };
  const roster_players: RosterPlayer[] = [];
  const seenRoster = new Set<string>();

  // Admin-only screen: people are shown by their FULL name (never "First L."). A captain uses the profile's name when there is one.
  const capProfiles = new Map<string, string>();
  const capUserIds = [...new Set(teams.map((t) => (typeof t.user_id === "string" ? t.user_id : "")).filter(Boolean))];
  if (capUserIds.length) {
    const cp = await admin.from("profiles").select("id, first_name, last_name").in("id", capUserIds);
    if (cp.error) return NextResponse.json({ error: cp.error.message }, { status: 500 });
    for (const p of cp.data ?? []) {
      const row = p as { id: string; first_name?: string | null; last_name?: string | null };
      if (row.first_name || row.last_name) capProfiles.set(String(row.id), fullPersonName(row.first_name, row.last_name));
    }
  }

  for (const t of teams) {
    const capName = (t.user_id ? capProfiles.get(String(t.user_id)) : undefined) ?? String(t.captain_name ?? "").trim();
    if (!capName) continue;
    const key = `${t.id}|${capName.toLowerCase()}`;
    if (seenRoster.has(key)) continue;
    seenRoster.add(key);
    roster_players.push({
      name: capName,
      team_id: t.id,
      team_name: String(t.team_name ?? "").trim() || "Team",
    });
  }

  if (capIds.length) {
    const rosterRes = await admin
      .from("tournament_roster")
      .select("user_id, captain_id, status")
      .in("captain_id", capIds)
      .in("status", ["invited", "accepted"]);
    if (rosterRes.error) return NextResponse.json({ error: rosterRes.error.message }, { status: 500 });

    const userIds = [
      ...new Set(
        (rosterRes.data ?? [])
          .map((r: { user_id?: string | null }) => (typeof r.user_id === "string" ? r.user_id : ""))
          .filter(Boolean),
      ),
    ];
    const profileMap: Record<string, { first_name: string | null; last_name: string | null; username: string | null }> =
      {};
    if (userIds.length) {
      const profRes = await admin
        .from("profiles")
        .select("id, first_name, last_name, username")
        .in("id", userIds);
      if (profRes.error) return NextResponse.json({ error: profRes.error.message }, { status: 500 });
      for (const p of profRes.data ?? []) {
        profileMap[String((p as { id: string }).id)] = {
          first_name: (p as { first_name?: string | null }).first_name ?? null,
          last_name: (p as { last_name?: string | null }).last_name ?? null,
          username: (p as { username?: string | null }).username ?? null,
        };
      }
    }

    const teamByCap = new Map(teams.map((t) => [String(t.id), t]));
    for (const row of rosterRes.data ?? []) {
      const capId = String((row as { captain_id: string }).captain_id);
      const uid = String((row as { user_id: string }).user_id);
      const team = teamByCap.get(capId);
      if (!team) continue;
      const prof = profileMap[uid];
      const name = prof && (prof.first_name || prof.last_name) ? fullPersonName(prof.first_name, prof.last_name) : String(prof?.username ?? "").trim();
      if (!name) continue;
      const key = `${capId}|${name.toLowerCase()}`;
      if (seenRoster.has(key)) continue;
      seenRoster.add(key);
      roster_players.push({
        name,
        team_id: capId,
        team_name: String(team.team_name ?? "").trim() || "Team",
      });
    }
  }

  roster_players.sort(
    (a, b) => a.team_name.localeCompare(b.team_name) || a.name.localeCompare(b.name),
  );

  const goalsRes = await admin
    .from("tournament_match_goals")
    .select("match_id, team_id, scorer_name, minute, is_own_goal")
    .eq("tournament_id", tournament_id);

  if (goalsRes.error) return NextResponse.json({ error: goalsRes.error.message }, { status: 500 });

  const match_goals: Record<
    string,
    { team_id: string; scorer_name: string; minute: number | null; is_own_goal: boolean }[]
  > = {};
  for (const g of goalsRes.data ?? []) {
    const mid = String((g as { match_id: string }).match_id);
    if (!match_goals[mid]) match_goals[mid] = [];
    const minuteRaw = (g as { minute?: unknown }).minute;
    const minute =
      minuteRaw === null || minuteRaw === undefined
        ? null
        : Number.isFinite(Number(minuteRaw))
          ? Math.trunc(Number(minuteRaw))
          : null;
    match_goals[mid].push({
      team_id: String((g as { team_id: string }).team_id),
      scorer_name: String((g as { scorer_name?: string }).scorer_name ?? "").trim(),
      minute,
      is_own_goal: Boolean((g as { is_own_goal?: boolean }).is_own_goal),
    });
  }

  // Rated tournaments: the two switches (and whether Rated is locked), and for each scored match whether it counted and why not.
  // Codes only: no rating is ever sent to a client.
  const ratingOpts = await loadRatingOptions(admin, tournament_id);
  const rating_options = ratingOptionsView(ratingOpts);
  const match_ratings = ratingOpts.rated ? await loadMatchRatings(admin, tournament_id) : {};

  const stateRes = await admin.from("tournaments").select("is_active,canceled_at").eq("id", tournament_id).maybeSingle();
  const stateRow = (stateRes.error ? null : stateRes.data) as { is_active?: boolean | null; canceled_at?: string | null } | null;
  const tournament_status = {
    is_active: stateRow?.is_active === true,
    canceled: !!stateRow?.canceled_at,
    finished: isFinished(stateRow ?? {}, (matchesRes.data ?? []) as { stage?: string | null; completed_at?: string | null; is_bye?: boolean | null }[]),
  };

  // The table order under this tournament's tiebreaker rule, per group (additive: the released app ignores it and sorts for itself).
  const tb = await loadTiebreakRule(admin, tournament_id);
  const standingsRanked = rankedStandings(tb.rule, (standingsRes.data ?? []) as Record<string, unknown>[], (matchesRes.data ?? []) as Record<string, unknown>[]);

  return NextResponse.json({
    teams,
    matches: matchesRes.data ?? [],
    tournament_status,
    tiebreak_rule: tb.rule,
    standings_ranked: standingsRanked,
    standings: standingsRes.data ?? [],
    roster_players,
    match_goals,
    rating_options,
    match_ratings,
  });
  } catch (err: unknown) {
    Sentry.captureException(err);
    console.error("[tournaments/bracket GET]", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
  const admin = getSupabaseAdmin();
  const token = bearer(req);
  if (!token) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const u = await admin.auth.getUser(token);
  if (!u.data.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const prof = await admin.from("profiles").select("is_admin").eq("id", u.data.user.id).maybeSingle();
  if (!prof.data?.is_admin) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const body = await req.json();
  const { action, tournament_id } = body;

  if (action === "generate") {
    const { data: tour, error: tErr } = await admin
      .from("tournaments")
      .select("id,min_roster_players")
      .eq("id", tournament_id)
      .maybeSingle();
    if (tErr) return NextResponse.json({ error: tErr.message }, { status: 500 });
    if (!tour) return NextResponse.json({ error: "Tournament not found" }, { status: 404 });

    const minRoster = Number((tour as { min_roster_players?: unknown }).min_roster_players ?? 5) || 5;

    const teamsRes = await admin
      .from("tournament_captains")
      .select("id, team_name, captain_name, user_id")
      .eq("tournament_id", tournament_id)
      .in("status", [...PAID_OR_READY_CAPTAIN_STATUSES]);

    if (teamsRes.error) return NextResponse.json({ error: teamsRes.error.message }, { status: 500 });
    const teams = teamsRes.data || [];
    const teamCount = teams.length;

    // 8 teams up to this tournament's maximum (never more than 16). Before the size setting existed this was a fixed 8 to 12.
    const fmt = await loadTournamentFormat(admin, String(tournament_id));
    if (!fmt.ok) return NextResponse.json({ error: fmt.error }, { status: 500 });
    const maxAllowed = Math.min(MAX_TOURNAMENT_TEAMS, fmt.settings.maxTeams);
    if (teamCount < MIN_TOURNAMENT_TEAMS || teamCount > maxAllowed) {
      return NextResponse.json(
        { error: `Need ${MIN_TOURNAMENT_TEAMS}-${maxAllowed} paid teams, got ${teamCount}`, code: "team_count_out_of_range" },
        { status: 400 },
      );
    }
    const groupSizes = effectiveGroupSizes(fmt.settings, teamCount);
    const layoutProblem = groupSizes ? validateGroupSizes(groupSizes, teamCount) : `No group layout is set for ${teamCount} teams.`;
    if (layoutProblem || !groupSizes) {
      return NextResponse.json(
        { error: `${layoutProblem ?? "No group layout."} Change the group layout in the tournament settings, or clear it to use the default.`, code: "layout_mismatch" },
        { status: 409 },
      );
    }

    // Everyone on each team (the captain and accepted roster players), for the seeding below.
    const membersByTeam = new Map<string, string[]>();
    for (const tm of teams) {
      const capId = (tm as { id: string }).id;
      const { data: ros } = await admin.from("tournament_roster").select("status, user_id").eq("captain_id", capId);
      const acceptedRows = (ros || []).filter((r: { status: string }) => r.status === "accepted");
      const accepted = acceptedRows.length;
      const captainUid = (tm as { user_id?: string | null }).user_id;
      membersByTeam.set(capId, [
        ...(captainUid ? [String(captainUid)] : []),
        ...acceptedRows.map((r: { user_id?: string | null }) => String(r.user_id ?? "")).filter(Boolean),
      ]);
      const headcount = 1 + accepted;
      if (headcount < minRoster) {
        return NextResponse.json(
          {
            error: `Team “${String((tm as { team_name?: string }).team_name || "Team")}” has ${headcount} roster players (including captain). Minimum is ${minRoster}.`,
          },
          { status: 400 },
        );
      }
    }

    // THE SEEDED DRAW: rank by the average exact rating of each team's players (current ratings, read now), split into pots of one team per
    // group, deal each pot across the groups at random. A rating read that fails leaves nobody rated, which is a plain random draw.
    const allUserIds = [...new Set([...membersByTeam.values()].flat())];
    const ratings = await loadExactRatings(admin, allUserIds, { includeManual: true });
    const avgs = seedTeams(
      teams.map((t) => ({ id: String((t as { id: string }).id), team_name: String((t as { team_name?: string }).team_name ?? "Team"), user_ids: membersByTeam.get(String((t as { id: string }).id)) ?? [] })),
      ratings,
    );
    const avgById = new Map(avgs.map((a) => [a.id, a.team_avg]));
    const draw = drawSeededGroups(
      teams.map((t) => ({ id: String((t as { id: string }).id), name: String((t as { team_name?: string }).team_name ?? "Team"), avg: avgById.get(String((t as { id: string }).id)) ?? null })),
      Math.random,
      groupSizes,
    );
    const teamById = new Map(teams.map((t) => [String((t as { id: string }).id), t]));

    // Generating again deletes every existing match and group, scored or not. Refuse unless the admin said yes (the app asks first).
    {
      const wipe = await loadWipeSummary(admin, String(tournament_id));
      if (groupsNeedConfirm(wipe) && body.confirm_wipe !== true) {
        return NextResponse.json(
          { error: groupsWipeMessage(wipe), code: CONFIRM_REQUIRED_CODE, needs_confirm: true, scored_matches: wipe.scored_matches, total_matches: wipe.total_matches },
          { status: 409 },
        );
      }
    }

    {
      // A rated tournament takes its rating effect back out before its matches are deleted.
      const { data: oldMatches } = await admin.from("tournament_matches").select("id").eq("tournament_id", tournament_id);
      await forgetMatchRecords(admin, String(tournament_id), ((oldMatches ?? []) as { id: string }[]).map((m) => String(m.id)));
    }
    await admin.from("tournament_matches").delete().eq("tournament_id", tournament_id);
    await admin.from("tournament_group_members").delete().eq("tournament_id", tournament_id);
    await admin.from("tournament_groups").delete().eq("tournament_id", tournament_id);

    for (let g = 0; g < draw.groups.length; g++) {
      const groupName = draw.groups[g]!.name;
      const groupTeams = draw.groups[g]!.teams.map((d) => teamById.get(d.id)!);
      const drawnById = new Map(draw.groups[g]!.teams.map((d) => [d.id, d]));

      const groupRes = await admin
        .from("tournament_groups")
        .insert({ tournament_id, group_name: groupName })
        .select("id")
        .single();

      if (groupRes.error) return NextResponse.json({ error: groupRes.error.message }, { status: 500 });
      const groupId = groupRes.data.id;

      // The seed, pot and average each team had at draw time are stored with its place in the group (migration 20261109000000), and so is the
      // draw used as the last tiebreaker (migration 20261206000000). Before those migrations the columns do not exist, so the same rows are
      // written without them (richest first) and the draw still works.
      const memberRows = groupTeams.map((t) => {
        const d = drawnById.get((t as { id: string }).id)!;
        return { group_id: groupId, tournament_id, team_id: (t as { id: string }).id, seed: d.seed, pot: d.pot, draw_avg: d.avg, tiebreak_draw: Math.random() };
      });
      const variants = [
        memberRows,
        memberRows.map((row) => ({ group_id: row.group_id, tournament_id: row.tournament_id, team_id: row.team_id, seed: row.seed, pot: row.pot, draw_avg: row.draw_avg })),
        memberRows.map((row) => ({ group_id: row.group_id, tournament_id: row.tournament_id, team_id: row.team_id })),
      ];
      let lastErr: { message: string } | null = null;
      for (const rows of variants) {
        const ins = await admin.from("tournament_group_members").insert(rows);
        if (!ins.error) {
          lastErr = null;
          break;
        }
        lastErr = ins.error;
        if (!isMissingColumn(ins.error)) break;
      }
      if (lastErr) return NextResponse.json({ error: lastErr.message }, { status: 500 });
    }

    // The group matches, laid out in rounds: no team twice in a round, no more matches at once in a group than it has fields. match_number follows
    // the playing order (round by round), and round_number is stored too once its column exists (migration 20261206000000).
    const schedule = scheduleAllGroups(
      draw.groups.map((gr) => gr.teams.map((d) => d.id)),
      fmt.settings.fieldsPerGroup,
      fmt.settings.meetings,
    );
    const matchRows = schedule.map((m, i) => ({
      tournament_id,
      stage: "group",
      group_name: draw.groups[m.group]!.name,
      match_number: i + 1,
      team_a_id: m.team_a_id,
      team_b_id: m.team_b_id,
      round_number: m.round,
    }));
    for (const rows of [matchRows, matchRows.map((row) => { const copy: Record<string, unknown> = { ...row }; delete copy.round_number; return copy; })]) {
      const ins = await admin.from("tournament_matches").insert(rows);
      if (!ins.error) break;
      if (!isMissingColumn(ins.error) || rows !== matchRows) return NextResponse.json({ error: ins.error.message }, { status: 500 });
    }
    const plan = planFormat(groupSizes, fmt.settings.fieldsPerGroup, fmt.settings.meetings);

    const recap = await recalculateOutdoorGroupStandings(admin, tournament_id);
    if (!recap.ok) return NextResponse.json({ error: recap.error }, { status: 500 });

    // The record of the draw (who was seeded where, in which pot and group). Averages are the display rating, never a raw score.
    try {
      await admin.from("admin_audit_log").insert({
        actor_id: u.data.user.id,
        action: "tournament_group_draw",
        detail: {
          tournament_id,
          at: new Date().toISOString(),
          pot_size: draw.pot_size,
          teams: draw.groups.flatMap((gr) => gr.teams.map((d) => ({ team_id: d.id, seed: d.seed, pot: d.pot, avg: d.avg, group: gr.name }))),
        },
      });
    } catch {
      /* the draw already happened; a missing log line must not undo it */
    }

    await notifyBracketLive(admin, String(tournament_id), teams.map((x) => String((x as { id: string }).id)));

    return NextResponse.json({
      ok: true,
      message: `Generated groups for ${teamCount} teams`,
      format: { group_sizes: groupSizes, group_matches: plan.groupMatches, group_rounds: plan.groupRounds, fields_per_group: fmt.settings.fieldsPerGroup, meetings: fmt.settings.meetings },
      // For the admin screen only: each team's seed and pot at draw time, by group.
      draw: draw.groups.map((gr) => ({ group: gr.name, teams: gr.teams.map((d) => ({ team_id: d.id, team_name: d.name, seed: d.seed, pot: d.pot })) })),
    });
  }

  if (action === "finish_tournament") {
    // Turns the tournament off for players once the final has a result. No push, no refund, safe to press twice (see lib/tournament/finishTournament.ts).
    const finished = await finishTournament(admin, String(tournament_id));
    if (!finished.ok) return NextResponse.json({ error: finished.error, code: finished.code }, { status: finished.status });
    if (!finished.already_finished) {
      try {
        await recordTournamentActivationChange(admin, u.data.user.id);
      } catch (e) {
        console.warn("[tournaments/bracket] activation change record failed", e instanceof Error ? e.message : String(e));
      }
    }
    return NextResponse.json({ ok: true, already_finished: finished.already_finished });
  }

  if (action === "start_match") {
    const started = await startMatch(admin, String(tournament_id), String(body.match_id ?? ""));
    if (!started.ok) return NextResponse.json({ error: started.error }, { status: started.status });
    return NextResponse.json({ ok: true, started_at: started.started_at });
  }

  if (action === "log_score") {
    const { match_id, score_a, score_b, goals, winner_id, confirm_reset } = body;
    if (!match_id) return NextResponse.json({ error: "match_id required" }, { status: 400 });

    // One action: score, winner, completed_at, group standings, and the winner moving into the next knockout match.
    const logged = await logMatchScore(admin, {
      tournament_id: String(tournament_id),
      match_id: String(match_id),
      score_a,
      score_b,
      winner_id,
      goals: Array.isArray(goals) ? goals : [],
      confirm_reset: confirm_reset === true,
      beforeApply: (ids) => forgetMatchRecords(admin, String(tournament_id), ids),
    });
    if (!logged.ok) {
      return NextResponse.json({ error: logged.error, code: logged.code, affected: logged.affected }, { status: logged.status });
    }
    const match = logged.match;

    // The MVP vote push goes out once, when the match first gets a result, not on every edit.
    const teamAId = match.team_a_id as string | null;
    const teamBId = match.team_b_id as string | null;
    if (logged.first_completion && teamAId && teamBId && !match.is_bye) {
      const { data: capTeams } = await admin
        .from("tournament_captains")
        .select("id, user_id, team_name")
        .in("id", [teamAId, teamBId]);
      const teamAName = String(
        (capTeams || []).find((c: { id: string }) => String(c.id) === String(teamAId))?.team_name ?? "Team A",
      );
      const teamBName = String(
        (capTeams || []).find((c: { id: string }) => String(c.id) === String(teamBId))?.team_name ?? "Team B",
      );
      const captainUserIds = [
        ...new Set(
          (capTeams || [])
            .map((c: { user_id?: string | null }) => (typeof c.user_id === "string" ? c.user_id : ""))
            .filter(Boolean),
        ),
      ];
      const { data: rosterRows } = await admin
        .from("tournament_roster")
        .select("user_id")
        .in("captain_id", [teamAId, teamBId])
        .eq("status", "accepted");
      const rosterUserIds = [
        ...new Set(
          (rosterRows || [])
            .map((r: { user_id?: string | null }) => (typeof r.user_id === "string" ? r.user_id : ""))
            .filter(Boolean),
        ),
      ];
      const notifyUserIds = [...new Set([...captainUserIds, ...rosterUserIds])];
      if (notifyUserIds.length) {
        await sendPushToUsers(admin, notifyUserIds, {
          title: "Vote for Match MVP \u2B50",
          body: `Who stood out in ${teamAName} vs ${teamBName}? Vote now.`,
          data: {
            kind: "tournament_mvp_vote",
            match_id: String(match_id),
            tournament_id: String(tournament_id),
          },
        });
      }
    }

    // Rated tournaments and tournaments that count for the season: record the match and rate it. Nothing happens for any other
    // tournament. A rating problem never fails the score that was just saved. No push is sent for ratings.
    const rating = await rateScoredMatch(admin, { tournamentId: String(tournament_id), matchId: String(match_id), actorId: u.data.user.id });

    return NextResponse.json({
      ok: true,
      winner_id: logged.winner_id,
      won_on_penalties: logged.won_on_penalties,
      advanced: logged.advanced,
      warnings: logged.warnings,
      rating,
    });
  }

  if (action === "set_rating_options") {
    const changed = await setRatingOptions(admin, {
      tournamentId: String(tournament_id),
      rated: body.rated,
      count_for_season: body.count_for_season,
      actorId: u.data.user.id,
    });
    if (!changed.ok) return NextResponse.json({ error: changed.error, code: changed.code }, { status: changed.status });
    const opts = await loadRatingOptions(admin, String(tournament_id));
    return NextResponse.json({ ok: true, rating_options: ratingOptionsView(opts) });
  }

  if (action === "generate_knockout") {
    // Generating again replaces the knockout. Refuse unless the admin said yes when any knockout match already has a result.
    {
      const wipe = await loadWipeSummary(admin, String(tournament_id));
      if (knockoutNeedsConfirm(wipe) && body.confirm_wipe !== true) {
        return NextResponse.json(
          { error: knockoutWipeMessage(wipe), code: CONFIRM_REQUIRED_CODE, needs_confirm: true, scored_matches: wipe.scored_knockout, total_matches: wipe.knockout_matches },
          { status: 409 },
        );
      }
    }

    const groupsRes = await admin
      .from("tournament_groups")
      .select("id,group_name")
      .eq("tournament_id", tournament_id)
      .order("group_name", { ascending: true });

    if (groupsRes.error) return NextResponse.json({ error: groupsRes.error.message }, { status: 500 });

    const groupRows = groupsRes.data || [];
    if (groupRows.length < 1) {
      return NextResponse.json({ error: "Need at least 2 groups before knockout." }, { status: 400 });
    }

    const standings = await admin.from("tournament_group_members").select("*").eq("tournament_id", tournament_id);
    if (standings.error) return NextResponse.json({ error: standings.error.message }, { status: 500 });
    const groupMatchesRes = await admin
      .from("tournament_matches")
      .select("team_a_id,team_b_id,score_a,score_b,completed_at")
      .eq("tournament_id", tournament_id)
      .eq("stage", "group");
    const groupMatches = (groupMatchesRes.error ? [] : groupMatchesRes.data ?? []) as { team_a_id: string | null; team_b_id: string | null; score_a: number | null; score_b: number | null; completed_at: string | null }[];

    // The knockout is drawn from the final group tables, so every group match needs a score first.
    const unscoredGroup = groupMatches.filter((m) => m.team_a_id && m.team_b_id && (m.score_a === null || m.score_b === null || !m.completed_at)).length;
    if (unscoredGroup > 0) {
      return NextResponse.json(
        { error: `Score every group match first. ${unscoredGroup} ${unscoredGroup === 1 ? "match still has" : "matches still have"} no score.`, code: "group_matches_unscored", unscored: unscoredGroup },
        { status: 400 },
      );
    }

    type MemberStandingRow = StandingLike & { group_id: string };
    const byGroup = new Map<string, MemberStandingRow[]>();
    for (const row of standings.data || []) {
      const r = row as MemberStandingRow;
      const gid = String(r.group_id);
      if (!byGroup.has(gid)) byGroup.set(gid, []);
      byGroup.get(gid)!.push(r);
    }

    // The tournament's tiebreaker (standard unless an admin chose another): points first, then the rule's steps, then the stored draw.
    const { rule: tiebreakRule } = await loadTiebreakRule(admin, String(tournament_id));
    let first: ReturnType<typeof planFirstKnockoutRound>;
    if (groupRows.length === 1) {
      // One table: the top 6 go through (1st and 2nd have byes, 3rd v 6th, 4th v 5th).
      const mems = byGroup.get(String(groupRows[0]!.id)) || [];
      first = planSingleGroupKnockout(rankGroupByRule(tiebreakRule, mems, groupMatches).map((t) => t.team_id));
    } else {
      // The two qualifiers of each group.
      const finishes: GroupFinish[] = [];
      for (let gi = 0; gi < groupRows.length; gi++) {
        const g = groupRows[gi]!;
        const gid = String(g.id);
        const gName = String(g.group_name || "");
        const mems = byGroup.get(gid) || [];
        if (mems.length < 2) {
          return NextResponse.json(
            { error: `Group ${gName || gid} needs at least 2 teams with standings before knockout.` },
            { status: 400 },
          );
        }
        const sorted = rankGroupByRule(tiebreakRule, mems, groupMatches);
        finishes.push({
          winner: { team_id: sorted[0]!.team_id, group: gi, strength: strengthOf(sorted[0]!) },
          runner: { team_id: sorted[1]!.team_id, group: gi, strength: strengthOf(sorted[1]!) },
        });
      }
      first = planFirstKnockoutRound(finishes);
    }
    if ("error" in first) return NextResponse.json({ error: first.error }, { status: 400 });

    // Only now, with every check passed, are the old knockout matches removed (a rated tournament takes their rating effect back out first).
    {
      const { data: oldKo } = await admin.from("tournament_matches").select("id").eq("tournament_id", tournament_id).in("stage", ["qf", "sf", "final"]);
      await forgetMatchRecords(admin, String(tournament_id), ((oldKo ?? []) as { id: string }[]).map((m) => String(m.id)));
    }
    await admin.from("tournament_matches").delete().eq("tournament_id", tournament_id).in("stage", ["qf", "sf", "final"]);

    // The first round only. Later rounds are derived from the winners (bracketLogic.ts); a bye is a row with no second team.
    let matchNumber = 1000;
    for (const row of first.rows) {
      await admin.from("tournament_matches").insert({
        tournament_id,
        stage: first.stage,
        match_number: matchNumber++,
        team_a_id: row.team_a_id,
        team_b_id: row.team_b_id,
        is_bye: row.is_bye,
        winner_id: null,
        completed_at: null,
      });
    }

    return NextResponse.json({ ok: true, message: "Knockout stage generated" });
  }

  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (err: unknown) {
    Sentry.captureException(err);
    console.error("[tournaments/bracket POST]", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
