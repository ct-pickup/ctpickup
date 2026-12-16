import { notFound, redirect } from "next/navigation";
import { getAuthUserSafe, trySupabaseServer } from "@/lib/supabase/server";
import { trySupabaseService } from "@/lib/supabase/service";
import RatingsClient from "./RatingsClient";

export const dynamic = "force-dynamic";

/** Rate players by hand. The admin layout sends non-staff away; this page checks again on the server, and the route checks a third time. */
export default async function AdminRatingsPage() {
  const supabase = await trySupabaseServer();
  if (!supabase) redirect("/login?next=" + encodeURIComponent("/admin/ratings"));
  const user = await getAuthUserSafe(supabase);
  if (!user) redirect("/login?next=" + encodeURIComponent("/admin/ratings"));
  const service = trySupabaseService();
  if (!service) notFound();
  const { data: prof } = await service.from("profiles").select("is_admin").eq("id", user.id).maybeSingle();
  if (!prof?.is_admin) redirect("/");
  return <RatingsClient />;
}
