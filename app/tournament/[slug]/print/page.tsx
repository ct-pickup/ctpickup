import { headers } from "next/headers";
import QRCode from "qrcode";
import { LiveResult } from "@/components/tournament/LiveBracketView";
import { getSupabaseAdmin } from "@/lib/server/runtimeClients";
import { loadLivePage, type LivePageResult } from "@/lib/tournament/livePage";
import { viewerIsAdmin } from "@/lib/tournament/viewerIsAdmin";

export const dynamic = "force-dynamic";

async function origin(): Promise<string> {
  const explicit = process.env.NEXT_PUBLIC_SITE_URL?.trim().replace(/\/$/, "");
  if (explicit) return explicit;
  const h = await headers();
  const host = h.get("x-forwarded-host") || h.get("host") || "localhost:3000";
  const proto = (h.get("x-forwarded-proto") || "https").split(",")[0]!.trim();
  return `${proto}://${host.split(",")[0]!.trim()}`;
}

/** A short page meant for paper: the title, when and where, a QR code to the live page, the group tables and the next matches. */
export default async function TournamentPrintPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  let result: LivePageResult;
  try {
    result = await loadLivePage(getSupabaseAdmin(), slug, { isAdmin: await viewerIsAdmin() });
  } catch {
    result = { state: "not_found" };
  }
  if (result.state !== "ok") {
    return (
      <main className="min-h-screen bg-canvas px-4 py-6 text-ink">
        <div className="mx-auto max-w-xl">
          <LiveResult r={result} />
        </div>
      </main>
    );
  }
  const url = `${await origin()}/tournament/${encodeURIComponent(result.slug)}`;
  const svg = await QRCode.toString(url, { type: "svg", margin: 1, width: 220 });
  const nextUp = result.rounds.flatMap((r) => r.matches).filter((m) => m.label === "Up next" || m.label === "Live").slice(0, 8);
  return (
    <main className="min-h-screen bg-canvas px-4 py-6 text-ink print:bg-card">
      <div className="mx-auto max-w-xl space-y-5">
        <header className="space-y-1">
          <h1 className="font-serif text-h2 font-bold text-ink">{result.title}</h1>
          {result.startEastern ? <p className="text-small text-ink">{result.startEastern}</p> : null}
          {result.venue ? <p className="text-small text-ink">{result.venue}</p> : null}
        </header>
        <section className="flex items-center gap-4">
          <div className="h-[220px] w-[220px] shrink-0 bg-card" role="img" aria-label="QR code for the live tournament page" dangerouslySetInnerHTML={{ __html: svg }} />
          <p className="text-small text-ink">
            Scan for live scores and standings.
            <br />
            <span className="break-all text-muted">{url}</span>
          </p>
        </section>
        {result.registered.length ? (
          <section>
            <h2 className="font-serif text-h3 font-bold text-ink">Registered teams</h2>
            <ul className="mt-1 text-small text-ink">
              {result.registered.map((r) => (
                <li key={r.name}>
                  {r.name} ({r.players} players)
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {result.groups.map((g) => (
          <section key={g.name}>
            <h2 className="font-serif text-h3 font-bold text-ink">{g.name}</h2>
            <table className="mt-1 w-full text-small text-ink">
              <tbody>
                {g.rows.map((r, i) => (
                  <tr key={`${r.team}-${i}`} className="border-t border-line">
                    <td className="py-1">
                      {i + 1}. {r.team}
                    </td>
                    <td className="text-right">{r.points} pts</td>
                    <td className="text-right text-muted">{r.goalDifference > 0 ? `+${r.goalDifference}` : r.goalDifference} GD</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ))}
        {nextUp.length ? (
          <section>
            <h2 className="font-serif text-h3 font-bold text-ink">Next matches</h2>
            <ul className="mt-1 text-small text-ink">
              {nextUp.map((m) => (
                <li key={m.id}>
                  {m.group ? `${m.group}: ` : ""}
                  {m.a} v {m.b}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        <p className="text-caption text-muted print:hidden">Use your browser&apos;s Print to make a paper copy.</p>
      </div>
    </main>
  );
}
