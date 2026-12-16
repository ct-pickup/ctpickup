import type { Metadata } from "next";
import { AuthenticatedProfileMenu, PageShell, TopNav } from "@/components/layout";
import LiveBracketView from "@/components/tournament/LiveBracketView";
import { getSupabaseAdmin } from "@/lib/server/runtimeClients";
import { loadLivePage, type LivePageResult } from "@/lib/tournament/livePage";
import { viewerIsAdmin } from "@/lib/tournament/viewerIsAdmin";

export const dynamic = "force-dynamic";

async function load(slug: string): Promise<LivePageResult> {
  try {
    return await loadLivePage(getSupabaseAdmin(), slug, { isAdmin: await viewerIsAdmin() });
  } catch {
    return { state: "not_found" };
  }
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const r = await load(slug);
  return { title: r.state === "ok" ? `${r.title} | Live` : "Tournament", robots: r.state === "ok" ? undefined : { index: false } };
}

export default async function TournamentLivePage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const initial = await load(slug);
  return (
    <PageShell className="pb-16 pt-2" maxWidthClass="max-w-2xl">
      <TopNav fallbackHref="/tournament" backLabel="Tournament" rightSlot={<AuthenticatedProfileMenu />} />
      <div className="mt-4">
        <LiveBracketView slug={slug} initial={initial} />
        {initial.state === "ok" ? (
          <p className="mt-4">
            <a href={`/tournament/${encodeURIComponent(initial.slug)}/print`} className="inline-flex min-h-[44px] items-center justify-center rounded-button border border-line bg-overlay-subtle px-4 py-2 text-small font-semibold text-ink">
              Print or share with a QR code
            </a>
          </p>
        ) : null}
      </div>
    </PageShell>
  );
}
