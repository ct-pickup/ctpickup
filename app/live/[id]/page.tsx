import type { Metadata } from "next";
import LiveClient from "./LiveClient";

export const dynamic = "force-dynamic";

// Unlisted: reachable by link only, never in search results.
export const metadata: Metadata = {
  title: "Live tournament",
  robots: { index: false, follow: false },
};

export default async function LivePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <LiveClient id={id} />;
}
