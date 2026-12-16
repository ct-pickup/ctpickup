import { notFound, redirect } from "next/navigation";
import { getAuthUserSafe, trySupabaseServer } from "@/lib/supabase/server";
import { trySupabaseService } from "@/lib/supabase/service";
import ScoringClient from "./ScoringClient";

export const dynamic = "force-dynamic";

/**
 * Scoring from a laptop or a phone browser. The admin layout already sends everyone who is not staff away; this page checks again on
 * the server (never trusting the layout alone), and every save goes to the same admin route the phone uses, which checks again.
 */
export default async function AdminScoringPage() {
  const supabase = await trySupabaseServer();
  if (!supabase) redirect("/login?next=" + encodeURIComponent("/admin/scoring"));
  const user = await getAuthUserSafe(supabase);
  if (!user) redirect("/login?next=" + encodeURIComponent("/admin/scoring"));
  const service = trySupabaseService();
  if (!service) notFound();
  const { data: prof } = await service.from("profiles").select("is_admin").eq("id", user.id).maybeSingle();
  if (!prof?.is_admin) redirect("/");
  return <ScoringClient />;
}
