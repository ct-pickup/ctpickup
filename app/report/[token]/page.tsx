import type { Metadata } from "next";
import ReportClient from "./ReportClient";

export const dynamic = "force-dynamic";

// A private link: keep it out of search results and never pass it on as a referrer.
export const metadata: Metadata = {
  title: "Report your score",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default async function ReportPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return <ReportClient token={token} />;
}
