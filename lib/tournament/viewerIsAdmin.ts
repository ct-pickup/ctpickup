import { getAuthUserSafe, trySupabaseServer } from "@/lib/supabase/server";
import { trySupabaseService } from "@/lib/supabase/service";

/**
 * Is the person looking at this web page signed in as staff? Read from the sign-in cookie on the server. Any problem (no cookie, no
 * database, a lookup error) answers false: the public page then behaves exactly as it does for a visitor.
 */
export async function viewerIsAdmin(): Promise<boolean> {
  try {
    const supabase = await trySupabaseServer();
    if (!supabase) return false;
    const user = await getAuthUserSafe(supabase);
    if (!user?.id) return false;
    const service = trySupabaseService();
    if (!service) return false;
    const { data } = await service.from("profiles").select("is_admin").eq("id", user.id).maybeSingle();
    return data?.is_admin === true;
  } catch {
    return false;
  }
}
