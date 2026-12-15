import { NextResponse } from "next/server";

/**
 * Retired. This route used to put a signed in player straight into a tournament as "reserved", overwriting whatever row they already had
 * (including an approved or paid one). Nothing calls it any more: claims go through /api/tournament/captain/submit-claim, which refuses to
 * overwrite an approved, paid or confirmed claim. It answers with a plain message and never touches the database.
 */
export async function POST() {
  return NextResponse.json(
    { error: "This way of claiming a team is no longer available. Open the Tournaments tab and claim your team there." },
    { status: 410 },
  );
}
