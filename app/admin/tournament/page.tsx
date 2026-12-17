import PageTop from "@/components/PageTop";
import {
  OperatorLatestLine,
  OperatorLiveBar,
  OperatorNextSteps,
  OperatorQuickActions,
  OperatorWhereAppears,
} from "@/components/admin/operator/OperatorSections";
import { getTournamentOperatorContext } from "@/lib/admin/operatorContext";
import { APP_HOME_URL } from "@/lib/siteNav";
import { getSupabaseAdmin } from "@/lib/server/runtimeClients";
import { tourneySubmissionDisplayName } from "@/lib/tournament/tourneySubmissionNames";
import {
  clearActiveTournament,
  createTournament,
  saveRangeOverride,
  saveTournamentFormat,
  saveTournamentTimes,
  saveTravelRange,
  setActiveTournament,
  updateTourneySubmission,
} from "./actions";
import { perPlayerText, teamPriceRangeText } from "@/shared/tournamentPrice";
import { previewTournamentFormat } from "@/lib/tournament/adminTournamentSettings";
import { parseGroupLayout, type FormatPlan } from "@/lib/tournament/tournamentFormat";
import TeamTools from "./TeamTools";

export const dynamic = "force-dynamic";

function fmtDate(iso?: string) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return "";
  }
}

function fmtEt(iso: string) {
  try {
    return new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
  } catch {
    return "";
  }
}

type TourneyRow = Record<string, unknown> & {
  id: string;
  title?: string;
  slug?: string;
  is_active?: boolean;
  target_teams?: number;
  official_threshold?: number;
  max_teams?: number;
  staff_announcement?: string | null;
  staff_announcement_at?: string | null;
};

function PlanSummary({ plan }: { plan: FormatPlan }) {
  return (
    <div className="space-y-1">
      <ul className="list-disc pl-5">
        {plan.groups.map((g) => (
          <li key={g.name}>
            Group {g.name}: {g.teams} teams, {g.matches} matches in {g.rounds} rounds
          </li>
        ))}
      </ul>
      <p>
        Group stage: {plan.groupMatches} matches over {plan.groupRounds} rounds. Knockout: {plan.knockout.map((k) => k.label).join(", ")} ({plan.knockoutMatches} matches). The top 2 of each group go through ({plan.teamsAdvancing} teams).
      </p>
    </div>
  );
}

export default async function AdminTournamentPage({
  searchParams,
}: {
  searchParams: Promise<{ decision?: string; ok?: string; e?: string; pv?: string; layout?: string; meetings?: string; fields?: string; teams?: string }>;
}) {
  const sp = await searchParams;
  const filterDecision = sp.decision;

  let supabase;
  try {
    supabase = getSupabaseAdmin({ auth: { persistSession: false } });
  } catch {
    return (
      <main className="min-h-screen bg-canvas text-ink">
        <div className="mx-auto max-w-6xl pt-10 pb-10">
          <PageTop flush title="Staff · Tournaments" fallbackHref={APP_HOME_URL} />
          <p className="mt-6 text-ink">Database isn’t configured for this environment.</p>
        </div>
      </main>
    );
  }

  const [{ data: tournaments, error: tListErr }, { data: activeT, error: activeErr }] = await Promise.all([
    supabase.from("tournaments").select("*").order("created_at", { ascending: false }),
    supabase.from("tournaments").select("*").eq("is_active", true).limit(1).maybeSingle(),
  ]);

  const active = activeT as TourneyRow | null;

  // The saved settings of every tournament, with the matches and rounds they come to (shown before anyone confirms anything).
  const formatByTournament = new Map<string, Awaited<ReturnType<typeof previewTournamentFormat>>>();
  for (const t of (tournaments || []) as TourneyRow[]) {
    const proposed = sp.pv === t.id;
    formatByTournament.set(
      t.id,
      await previewTournamentFormat(
        supabase,
        t.id,
        proposed
          ? {
              layout: parseGroupLayout(sp.layout),
              meetings: Number(sp.meetings) === 2 ? 2 : 1,
              fields: Math.max(1, Math.min(8, Math.round(Number(sp.fields)) || 2)),
              ...(Number(sp.teams) ? { teamCount: Math.round(Number(sp.teams)) } : {}),
            }
          : undefined,
      ),
    );
  }

  let captains: Record<string, unknown>[] = [];
  let captainsErr: string | null = null;
  if (active?.id) {
    const cRes = await supabase
      .from("tournament_captains")
      .select(
        "id,user_id,status,captain_name,captain_instagram,team_name,expected_players,captain_verified,claim_submitted_at,payment_due_at"
      )
      .eq("tournament_id", active.id)
      .order("claim_submitted_at", { ascending: false });
    captains = (cRes.data || []) as Record<string, unknown>[];
    if (cRes.error) captainsErr = cRes.error.message;
  }

  let q = supabase
    .from("tourney_submissions")
    .select(
      "id, created_at, first_name, last_name, age, instagram, phone, level, availability, decision, reviewed, notes, meta"
    )
    .order("created_at", { ascending: false })
    .limit(200);

  if (filterDecision) {
    q = q.eq("decision", filterDecision);
  }

  const { data: submissions, error: subErr } = await q;

  const opCtx = await getTournamentOperatorContext(
    supabase,
    active
      ? {
          id: active.id,
          title: active.title,
          staff_announcement: active.staff_announcement ?? null,
          staff_announcement_at: active.staff_announcement_at ?? null,
        }
      : null,
  );

  const nextSteps: string[] = [];
  if (!active) {
    nextSteps.push("Mark a tournament live so players see it on the tournament pages.");
  } else {
    const pend = (submissions || []).filter((s) => (s.decision as string) === "pending").length;
    if (pend) nextSteps.push(`${pend} signup(s) pending review.`);
    const hot = captains.filter((c) =>
      ["payment_pending", "claim_submitted", "roster_pending"].includes(String(c.status || "")),
    );
    if (hot.length) nextSteps.push(`${hot.length} captain claim(s) need follow-up.`);
  }

  return (
    <main className="min-h-screen bg-canvas text-ink">
      <div className="mx-auto max-w-6xl space-y-6 py-8">
        <PageTop flush title="Staff · Tournaments" fallbackHref={APP_HOME_URL} />

        {sp.ok ? (
          <div className="rounded-card border border-pitch-text bg-pitch-panel px-4 py-3 text-small text-on-pitch-panel">
            {sp.ok === "active" && "Live tournament updated."}
            {sp.ok === "cleared" && "No tournament is live."}
            {sp.ok === "created" && "Tournament created."}
            {sp.ok === "saved" && "Submission saved."}
            {sp.ok === "travel-range-saved" && "Travel range saved."}
            {sp.ok === "exception-saved" && "Exception saved. That player can now be invited to or join that team."}
            {sp.ok === "exception-removed" && "Exception removed."}
            {sp.ok === "times-saved" && "Times saved."}
            {sp.ok === "format-saved" && "Teams and groups saved. They apply the next time the groups are drawn."}
          </div>
        ) : null}
        {sp.e ? (
          <div className="rounded-card border border-coral bg-card px-4 py-3 text-small text-coral-text">
            {sp.e}
          </div>
        ) : null}

        <section className="rounded-card border border-line bg-card p-5 space-y-2">
          <h2 className="text-small font-semibold text-ink">Live tournament</h2>
          <p className="text-small text-muted">
            The tournament marked Live is the one players currently see on the public tournament page and tournament hub.
          </p>
          {!active ? (
            <p className="text-small text-muted">
              No tournament is live right now, so players will not see a featured tournament.
            </p>
          ) : null}
        </section>

        <OperatorLiveBar
          label="Live on hub"
          title={active?.title || "—"}
          chip={active ? { tone: "published", text: "Live" } : { tone: "draft", text: "None" }}
          previewHref="/tournament"
        />

        {active ? (
          <div className="space-y-4">
            <OperatorQuickActions
              publishHref="/admin/publish?tournament=1"
              previewPaths={[
                { href: "/tournament", label: "Tournament hub" },
                { href: "/status/tournament", label: "Tournament status" },
              ]}
            />
            <OperatorLatestLine
              title="Live tournament announcement"
              body={opCtx.staffAnnouncement}
              at={opCtx.staffAnnouncementAt ? fmtDate(opCtx.staffAnnouncementAt as string) : null}
              empty="None yet — publish an update with the live tournament selected."
            />
            <OperatorWhereAppears rows={opCtx.whereRows} tablesMissing={opCtx.tablesMissing} />
            <OperatorNextSteps items={nextSteps} />
          </div>
        ) : (
          <OperatorNextSteps items={nextSteps} />
        )}

        <section className="rounded-card border border-line bg-card p-5 space-y-6">
          <div>
            <div className="text-small font-semibold text-ink">All tournaments</div>
            {activeErr ? <p className="mt-2 text-small text-coral-text">{activeErr.message}</p> : null}
            {tListErr ? <p className="mt-2 text-small text-coral-text">{tListErr.message}</p> : null}
            <div className="mt-3 overflow-x-auto rounded-button border border-line">
              <table className="w-full text-small min-w-[720px]">
                <thead className="text-muted">
                  <tr className="border-b border-line">
                    <th className="p-2 text-left">Title</th>
                    <th className="p-2 text-left">URL name</th>
                    <th className="p-2 text-left">Target teams</th>
                    <th className="p-2 text-left">Teams for official status</th>
                    <th className="p-2 text-left">Maximum teams</th>
                    <th className="p-2 text-left">Live</th>
                    <th className="p-2 text-left" />
                  </tr>
                </thead>
                <tbody>
                  {(tournaments || []).length === 0 ? (
                    <tr>
                      <td className="p-4 text-muted" colSpan={7}>
                        No tournaments yet. Create one below.
                      </td>
                    </tr>
                  ) : (
                    (tournaments as TourneyRow[]).map((t) => (
                      <tr key={t.id} className="border-b border-line align-top">
                        <td className="p-2 text-ink">{t.title}</td>
                        <td className="p-2 text-muted">{t.slug || "—"}</td>
                        <td className="p-2 text-muted">{t.target_teams ?? "—"}</td>
                        <td className="p-2 text-muted">{t.official_threshold ?? "—"}</td>
                        <td className="p-2 text-muted">{t.max_teams ?? "—"}</td>
                        <td className="p-2 text-muted">{t.is_active ? "Live" : "Not live"}</td>
                        <td className="p-2">
                          {!t.is_active ? (
                            <form action={setActiveTournament}>
                              <input type="hidden" name="tournament_id" value={t.id} />
                              <button
                                type="submit"
                                className="rounded-button bg-pitch px-2 py-1 text-caption font-semibold text-on-pitch"
                              >
                                Make live
                              </button>
                            </form>
                          ) : (
                            <form action={clearActiveTournament}>
                              <button
                                type="submit"
                                className="rounded-button border border-line px-2 py-1 text-caption font-semibold text-ink"
                              >
                                Take offline
                              </button>
                            </form>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="space-y-4 border-t border-line pt-6">
            <div>
              <h3 className="text-small font-semibold text-ink">Travel range and times</h3>
              <p className="mt-1 text-small text-muted">
                Who a captain can invite, and who can ask to join a team, depends on how far they live from the venue. The default is 90 minutes of driving.
                Change it any time, or choose &ldquo;anyone can be invited&rdquo;. Times here are Eastern.
              </p>
            </div>
            {((tournaments || []) as TourneyRow[]).map((t) => {
              const raw = t.invite_max_drive_minutes;
              const rangeText =
                raw == null ? "Default (90 minutes)" : Number(raw) === 0 ? "Anyone can be invited" : `${Number(raw)} minutes`;
              const startEt = t.start_at ? fmtEt(String(t.start_at)) : "not set";
              return (
                <details key={`range-${t.id}`} className="rounded-button border border-line p-3">
                  <summary className="cursor-pointer text-small font-semibold text-ink">
                    {t.title} <span className="font-normal text-muted">· {rangeText} · starts {startEt}</span>
                  </summary>
                  <div className="mt-3 grid gap-4 sm:grid-cols-2">
                    <form action={saveTravelRange} className="space-y-2">
                      <input type="hidden" name="tournament_id" value={t.id} />
                      <div className="text-small font-semibold text-ink">Travel range</div>
                      <label className="flex items-center gap-2 text-small text-ink">
                        <input type="radio" name="mode" value="minutes" defaultChecked={raw != null && Number(raw) > 0} /> Limit to
                        <input name="minutes" type="number" min={15} max={300} defaultValue={raw != null && Number(raw) > 0 ? Number(raw) : 90} className="w-20 rounded-button border border-line bg-overlay-subtle px-2 py-1 text-small text-ink" /> minutes
                      </label>
                      <label className="flex items-center gap-2 text-small text-ink">
                        <input type="radio" name="mode" value="anyone" defaultChecked={raw != null && Number(raw) === 0} /> Anyone can be invited
                      </label>
                      <label className="flex items-center gap-2 text-small text-ink">
                        <input type="radio" name="mode" value="default" defaultChecked={raw == null} /> Use the default (90 minutes)
                      </label>
                      <button type="submit" className="rounded-button bg-pitch px-3 py-1 text-caption font-semibold text-on-pitch">Save range</button>
                    </form>
                    <form action={saveTournamentTimes} className="space-y-2">
                      <input type="hidden" name="tournament_id" value={t.id} />
                      <div className="text-small font-semibold text-ink">Start time and deadline (Eastern)</div>
                      <label className="flex flex-col gap-1 text-small text-ink">Start
                        <input name="start_at" type="datetime-local" className="rounded-button border border-line bg-overlay-subtle px-2 py-1 text-small text-ink" />
                      </label>
                      <label className="flex flex-col gap-1 text-small text-ink">Registration deadline
                        <input name="registration_deadline" type="datetime-local" className="rounded-button border border-line bg-overlay-subtle px-2 py-1 text-small text-ink" />
                      </label>
                      <p className="text-caption text-muted">Leave a box empty to keep it as it is. Claims close 24 hours before the start and the reminder goes out before it, both using this time.</p>
                      <button type="submit" className="rounded-button bg-pitch px-3 py-1 text-caption font-semibold text-on-pitch">Save times</button>
                    </form>
                  </div>
                  {active?.id === t.id && captains.length > 0 ? (
                    <form action={saveRangeOverride} className="mt-4 space-y-2 border-t border-line pt-3">
                      <input type="hidden" name="tournament_id" value={t.id} />
                      <div className="text-small font-semibold text-ink">Allow one player onto one team despite the range</div>
                      <div className="grid gap-2 sm:grid-cols-2">
                        <label className="flex flex-col gap-1 text-small text-ink">Team
                          <select name="captain_id" required className="rounded-button border border-line bg-overlay-subtle px-2 py-1 text-small text-ink">
                            {captains.map((c) => (
                              <option key={String(c.id)} value={String(c.id)}>{String(c.team_name || c.captain_name || c.id)}</option>
                            ))}
                          </select>
                        </label>
                        <label className="flex flex-col gap-1 text-small text-ink">Player (username or email)
                          <input name="player" required className="rounded-button border border-line bg-overlay-subtle px-2 py-1 text-small text-ink" />
                        </label>
                        <label className="flex flex-col gap-1 text-small text-ink sm:col-span-2">Reason (saved in the audit log)
                          <input name="reason" required minLength={3} maxLength={300} className="rounded-button border border-line bg-overlay-subtle px-2 py-1 text-small text-ink" />
                        </label>
                        <label className="flex flex-col gap-1 text-small text-ink">Action
                          <select name="allow" defaultValue="yes" className="rounded-button border border-line bg-overlay-subtle px-2 py-1 text-small text-ink">
                            <option value="yes">Allow this player</option>
                            <option value="no">Take the exception away</option>
                          </select>
                        </label>
                      </div>
                      <button type="submit" className="rounded-button bg-pitch px-3 py-1 text-caption font-semibold text-on-pitch">Save exception</button>
                    </form>
                  ) : (
                    <p className="mt-3 text-caption text-muted">To allow a single player despite the range, make this tournament live first so its teams are listed.</p>
                  )}
                </details>
              );
            })}
          </div>

          <div className="space-y-4 border-t border-line pt-6">
            <div>
              <h3 className="text-small font-semibold text-ink">Teams and groups</h3>
              <p className="mt-1 text-small text-muted">
                Choose how many teams the tournament takes (8 to 16) and how the groups are split. Leave the group sizes empty to use the default for the number of teams.
                Press &ldquo;Show matches and rounds&rdquo; to see what a setup comes to before you save it.{" "}
                <a href="#team-tools" className="underline">Add or remove a team or player</a>
              </p>
            </div>
            {((tournaments || []) as TourneyRow[]).map((t) => {
              const f = formatByTournament.get(t.id);
              const settings = f && f.ok ? f.settings : null;
              const pv = f && f.ok ? f.preview : null;
              const proposed = sp.pv === t.id;
              return (
                <details key={`format-${t.id}`} open={proposed} className="rounded-button border border-line p-3">
                  <summary className="cursor-pointer text-small font-semibold text-ink">
                    {t.title}{" "}
                    <span className="font-normal text-muted">
                      · up to {settings?.maxTeams ?? t.max_teams ?? "?"} teams · {settings?.groupLayout ? `groups ${settings.groupLayout.join(" + ")}` : "default groups"} · {settings?.meetings === 2 ? "twice each" : "once each"} · {settings?.fieldsPerGroup ?? 2} fields per group
                    </span>
                  </summary>
                  <div className="mt-3 grid gap-4 sm:grid-cols-2">
                    <form method="get" action="/admin/tournament" className="space-y-2">
                      <input type="hidden" name="pv" value={t.id} />
                      <div className="text-small font-semibold text-ink">Try a setup</div>
                      <label className="flex flex-col gap-1 text-small text-ink">Teams to plan for
                        <input name="teams" type="number" min={8} max={16} defaultValue={proposed ? sp.teams : pv?.paidTeams && pv.paidTeams >= 8 ? pv.paidTeams : settings?.maxTeams} className="rounded-button border border-line bg-overlay-subtle px-2 py-1 text-small text-ink" />
                      </label>
                      <label className="flex flex-col gap-1 text-small text-ink">Group sizes (for example 7,7)
                        <input name="layout" defaultValue={proposed ? sp.layout : settings?.groupLayout?.join(",") ?? ""} placeholder="empty = default" className="rounded-button border border-line bg-overlay-subtle px-2 py-1 text-small text-ink" />
                      </label>
                      <label className="flex flex-col gap-1 text-small text-ink">Times each pair plays
                        <select name="meetings" defaultValue={proposed ? sp.meetings : String(settings?.meetings ?? 1)} className="rounded-button border border-line bg-overlay-subtle px-2 py-1 text-small text-ink">
                          <option value="1">Once</option>
                          <option value="2">Twice</option>
                        </select>
                      </label>
                      <label className="flex flex-col gap-1 text-small text-ink">Fields per group
                        <input name="fields" type="number" min={1} max={8} defaultValue={proposed ? sp.fields : settings?.fieldsPerGroup ?? 2} className="rounded-button border border-line bg-overlay-subtle px-2 py-1 text-small text-ink" />
                      </label>
                      <button type="submit" className="rounded-button border border-line px-3 py-1 text-caption font-semibold text-ink">Show matches and rounds</button>
                    </form>
                    <div className="space-y-1 text-small text-ink">
                      <div className="font-semibold">{proposed ? "This setup would give" : "The saved setup gives"}</div>
                      {pv?.error ? <p className="text-coral-text">{pv.error}</p> : null}
                      {pv?.plan ? <PlanSummary plan={pv.plan} /> : null}
                      {pv ? <p className="text-caption text-muted">{pv.paidTeams} teams have paid so far. Planned for {pv.teamCount} teams{pv.usingDefaultLayout ? " (default groups)" : ""}.</p> : null}
                    </div>
                  </div>
                  <form action={saveTournamentFormat} className="mt-4 space-y-2 border-t border-line pt-3">
                    <input type="hidden" name="tournament_id" value={t.id} />
                    <div className="grid gap-2 sm:grid-cols-4">
                      <label className="flex flex-col gap-1 text-small text-ink">Most teams
                        <input name="max_teams" type="number" min={8} max={16} defaultValue={settings?.maxTeams ?? 12} className="rounded-button border border-line bg-overlay-subtle px-2 py-1 text-small text-ink" />
                      </label>
                      <label className="flex flex-col gap-1 text-small text-ink">Group sizes
                        <input name="group_layout" defaultValue={proposed ? sp.layout : settings?.groupLayout?.join(",") ?? ""} placeholder="empty = default" className="rounded-button border border-line bg-overlay-subtle px-2 py-1 text-small text-ink" />
                      </label>
                      <label className="flex flex-col gap-1 text-small text-ink">Times each pair plays
                        <select name="group_meetings" defaultValue={proposed ? sp.meetings : String(settings?.meetings ?? 1)} className="rounded-button border border-line bg-overlay-subtle px-2 py-1 text-small text-ink">
                          <option value="1">Once</option>
                          <option value="2">Twice</option>
                        </select>
                      </label>
                      <label className="flex flex-col gap-1 text-small text-ink">Fields per group
                        <input name="group_fields" type="number" min={1} max={8} defaultValue={proposed ? sp.fields : settings?.fieldsPerGroup ?? 2} className="rounded-button border border-line bg-overlay-subtle px-2 py-1 text-small text-ink" />
                      </label>
                    </div>
                    <label className="flex items-center gap-2 text-small text-ink">
                      <input type="checkbox" name="confirm_wipe" /> The groups are already drawn: I understand a new setup only applies when the groups are drawn again, which deletes every match.
                    </label>
                    <button type="submit" className="rounded-button bg-pitch px-3 py-1 text-caption font-semibold text-on-pitch">Save teams and groups</button>
                  </form>
                </details>
              );
            })}
          </div>

          <div className="space-y-3 border-t border-line pt-6">
            <div>
              <h3 className="text-small font-semibold text-ink">Create tournament</h3>
              <p className="mt-1 text-small text-muted">Create a new tournament draft. You can make it live later.</p>
            </div>
            <form action={createTournament} className="grid gap-4 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-small">
                <span className="text-ink">Title</span>
                <input
                  name="title"
                  required
                  placeholder="Spring invitational"
                  className="rounded-button border border-line bg-overlay-subtle px-3 py-2 text-small text-ink placeholder:text-muted"
                />
              </label>
              <div className="flex flex-col gap-1 text-small sm:col-span-2">
                <label className="text-ink" htmlFor="new-tournament-url-name">
                  URL name <span className="text-muted">(optional)</span>
                </label>
                <input
                  id="new-tournament-url-name"
                  name="slug"
                  placeholder="next-tournament"
                  className="rounded-button border border-line bg-overlay-subtle px-3 py-2 text-small text-ink placeholder:text-muted"
                />
                <p className="text-caption text-muted">Used in the page link. Example: next-tournament</p>
              </div>
              <label className="flex flex-col gap-1 text-small">
                <span className="text-ink">Target teams</span>
                <span className="text-caption text-muted">How many teams you are planning toward.</span>
                <input
                  name="target_teams"
                  type="number"
                  min={1}
                  defaultValue={12}
                  required
                  className="rounded-button border border-line bg-overlay-subtle px-3 py-2 text-small text-ink"
                />
              </label>
              <label className="flex flex-col gap-1 text-small">
                <span className="text-ink">Teams needed for official status</span>
                <span className="text-caption text-muted">Once this many teams are confirmed, the tournament reads as official.</span>
                <input
                  name="official_threshold"
                  type="number"
                  min={1}
                  defaultValue={8}
                  required
                  className="rounded-button border border-line bg-overlay-subtle px-3 py-2 text-small text-ink"
                />
              </label>
              <label className="flex flex-col gap-1 text-small">
                <span className="text-ink">Maximum teams</span>
                <span className="text-caption text-muted">Cap on confirmed teams before the tournament is full.</span>
                <input
                  name="max_teams"
                  type="number"
                  min={1}
                  defaultValue={12}
                  required
                  className="rounded-button border border-line bg-overlay-subtle px-3 py-2 text-small text-ink"
                />
              </label>
              <div className="text-caption text-muted sm:col-span-2">
                Entry fee: {perPlayerText()}, charged for the team size each captain claims. {teamPriceRangeText()}. This is not set per tournament.
              </div>
              <div className="flex items-end sm:col-span-2">
                <button type="submit" className="rounded-button bg-pitch px-3 py-2 text-caption font-semibold text-on-pitch">
                  Create draft
                </button>
              </div>
            </form>
          </div>
        </section>

        <section className="rounded-card border border-line bg-card p-5 space-y-3">
          <div className="text-small font-semibold text-ink">Captain claims</div>
          {!active ? (
            <p className="text-small text-muted">Captain claims appear after a tournament is made live.</p>
          ) : captainsErr ? (
            <p className="text-small text-coral-text">{captainsErr}</p>
          ) : captains.length === 0 ? (
            <p className="text-small text-muted">No captain claims yet.</p>
          ) : (
            <div className="overflow-x-auto rounded-button border border-line">
              <table className="w-full text-small">
                <thead className="text-muted">
                  <tr className="border-b border-line">
                    <th className="p-2 text-left">Status</th>
                    <th className="p-2 text-left">Captain</th>
                    <th className="p-2 text-left">Team</th>
                    <th className="p-2 text-left">Submitted</th>
                  </tr>
                </thead>
                <tbody>
                  {captains.map((c) => (
                    <tr key={String(c.id)} className="border-b border-line">
                      <td className="p-2 text-ink">{String(c.status || "—")}</td>
                      <td className="p-2 text-ink">{String(c.captain_name || "—")}</td>
                      <td className="p-2 text-muted">{String(c.team_name || "—")}</td>
                      <td className="p-2 whitespace-nowrap text-muted">{fmtDate(c.claim_submitted_at as string)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <TeamTools tournaments={((tournaments || []) as TourneyRow[]).map((t) => ({ id: t.id, title: t.title || "Tournament" }))} defaultId={active?.id ?? ""} />

        <section className="space-y-3">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <div className="text-small font-semibold text-ink">Tournament signups</div>
              <p className="mt-0.5 text-caption text-muted">Recent player signup submissions.</p>
            </div>
            <div className="text-caption text-muted">
              <a className="underline" href="/admin/tournament">
                All
              </a>
              {" · "}
              <a className="underline" href="/admin/tournament?decision=pending">
                Pending
              </a>
              {" · "}
              <a className="underline" href="/admin/tournament?decision=confirmed">
                Confirmed
              </a>
              {" · "}
              <a className="underline" href="/admin/tournament?decision=standby">
                Standby
              </a>
            </div>
          </div>

          {subErr ? <p className="text-small text-coral-text">{subErr.message}</p> : null}

          <div className="overflow-x-auto rounded-card border border-line bg-overlay-subtle">
            <table className="w-full text-small min-w-[900px]">
              <thead className="text-muted">
                <tr className="border-b border-line">
                  <th className="p-2 text-left">Created</th>
                  <th className="p-2 text-left">Name</th>
                  <th className="p-2 text-left">IG</th>
                  <th className="p-2 text-left">Review</th>
                </tr>
              </thead>
              <tbody>
                {(submissions || []).map((r) => (
                  <tr key={r.id} className="border-b border-line align-top">
                    <td className="p-2 whitespace-nowrap text-muted">{fmtDate(r.created_at)}</td>
                    <td className="p-2 font-medium text-ink">
                      {tourneySubmissionDisplayName({
                        first_name: r.first_name as string | null | undefined,
                        last_name: r.last_name as string | null | undefined,
                        meta: r.meta,
                      })}
                    </td>
                    <td className="p-2 text-muted">{r.instagram || "—"}</td>
                    <td className="p-2">
                      <form action={updateTourneySubmission} className="space-y-1 min-w-[160px]">
                        <input type="hidden" name="submission_id" value={r.id} />
                        <select
                          name="decision"
                          defaultValue={(r.decision as string) || "pending"}
                          className="w-full rounded-button border border-line bg-overlay-subtle px-2 py-1 text-caption text-ink"
                        >
                          <option value="pending">pending</option>
                          <option value="confirmed">confirmed</option>
                          <option value="standby">standby</option>
                          <option value="rejected">rejected</option>
                        </select>
                        <input
                          name="notes"
                          defaultValue={(r.notes as string) || ""}
                          placeholder="Notes"
                          className="w-full rounded-button border border-line bg-overlay-subtle px-2 py-1 text-caption text-ink"
                        />
                        <label className="flex items-center gap-1 text-caption text-muted">
                          <input type="checkbox" name="reviewed" defaultChecked={!!r.reviewed} />
                          Reviewed
                        </label>
                        <button type="submit" className="w-full rounded-button bg-pitch py-1 text-caption font-semibold text-on-pitch">
                          Save
                        </button>
                      </form>
                    </td>
                  </tr>
                ))}
                {!submissions?.length ? (
                  <tr>
                    <td className="p-4 text-muted" colSpan={4}>
                      No signups yet.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </main>
  );
}
