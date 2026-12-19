"use client";

import type { AdminMatch } from "@/lib/tournament/scoringUi";

export type StandingRow = { group_id: string; team_id: string; wins?: number; draws?: number; losses?: number; goals_for?: number; goals_against?: number; goal_difference?: number; points?: number };
export type RankedStanding = { group_id: string; team_id: string; rank: number; note: string | null; capped_goal_difference: number | null; strength_of_schedule: number | null };

/**
 * The group tables in the order the SERVER gives (the tournament's tiebreaker), with a note on every place a tiebreaker settled.
 * Admin only: it shows team names and numbers, nothing else.
 */
export default function StandingsPanel(props: { standings: StandingRow[]; ranked: RankedStanding[]; matches: AdminMatch[]; names: Map<string, string>; rule: string }) {
  const { standings, ranked, matches, names, rule } = props;
  if (!standings.length || !ranked.length) return null;
  const groupName = (teamId: string) => matches.find((m) => m.stage === "group" && (m.team_a_id === teamId || m.team_b_id === teamId))?.group_name ?? "";
  const row = new Map(standings.map((s) => [`${s.group_id}|${s.team_id}`, s]));
  const groups = [...new Set(ranked.map((r) => r.group_id))];
  const frost = rule === "frost_cup";
  return (
    <section aria-label="Group tables" className="space-y-4">
      {groups.map((gid) => {
        const list = ranked.filter((r) => r.group_id === gid).sort((a, b) => a.rank - b.rank);
        const name = groupName(list[0]?.team_id ?? "");
        return (
          <div key={gid} className="space-y-2">
            <h2 className="font-serif text-h3 font-bold text-ink">{name ? `Group ${name} table` : "Group table"}</h2>
            <div className="overflow-x-auto rounded-card border border-line bg-card">
              <table className="w-full text-small text-ink">
                <thead>
                  <tr className="text-left text-caption text-muted">
                    <th className="p-2">#</th>
                    <th className="p-2">Team</th>
                    <th className="p-2">P</th>
                    <th className="p-2">W</th>
                    <th className="p-2">D</th>
                    <th className="p-2">L</th>
                    <th className="p-2">GF</th>
                    <th className="p-2">GA</th>
                    <th className="p-2">GD</th>
                    {frost ? <th className="p-2">GD±4</th> : null}
                    {frost ? <th className="p-2">Opp pts</th> : null}
                    <th className="p-2">Pts</th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((r) => {
                    const s = row.get(`${gid}|${r.team_id}`);
                    const played = (s?.wins ?? 0) + (s?.draws ?? 0) + (s?.losses ?? 0);
                    return (
                      <tr key={r.team_id} className="border-t border-line align-top">
                        <td className="p-2 font-semibold">{r.rank}</td>
                        <td className="p-2">
                          <span className="font-semibold">{names.get(r.team_id) ?? "Team"}</span>
                          {r.note ? <span className="block text-caption text-muted">{r.note}</span> : null}
                        </td>
                        <td className="p-2">{played}</td>
                        <td className="p-2">{s?.wins ?? 0}</td>
                        <td className="p-2">{s?.draws ?? 0}</td>
                        <td className="p-2">{s?.losses ?? 0}</td>
                        <td className="p-2">{s?.goals_for ?? 0}</td>
                        <td className="p-2">{s?.goals_against ?? 0}</td>
                        <td className="p-2">{s?.goal_difference ?? 0}</td>
                        {frost ? <td className="p-2">{r.capped_goal_difference ?? 0}</td> : null}
                        {frost ? <td className="p-2">{r.strength_of_schedule ?? 0}</td> : null}
                        <td className="p-2 font-semibold">{s?.points ?? 0}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        );
      })}
    </section>
  );
}
