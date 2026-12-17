/**
 * The words the Team tools panel shows. A request that did not clearly succeed is never shown as success: only HTTP 200 with ok:true is.
 * Raw codes and database messages are never shown; the server's own sentence is, when it sent one.
 */
export type ToolReply = { status: number; json: Record<string, unknown> | null };

export type ToolResult = { ok: true; message: string } | { ok: false; message: string };

export function describeReply(reply: ToolReply, successMessage: string): ToolResult {
  if (reply.status === 200 && reply.json?.ok === true) return { ok: true, message: successMessage };
  if (reply.status === 0) return { ok: false, message: "No connection. Nothing was changed. Check your signal and try again." };
  if (reply.status === 401) return { ok: false, message: "You are signed out. Sign in again, then try again. Nothing was changed." };
  if (reply.status === 403) return { ok: false, message: "This account is not allowed to do this. Nothing was changed." };
  const sentence = typeof reply.json?.error === "string" ? reply.json.error.trim() : "";
  if (sentence && !/^[a-z_]+$/.test(sentence) && sentence.length < 300) return { ok: false, message: sentence };
  return { ok: false, message: "That did not work and nothing was changed. Try again." };
}

export function removeConfirmText(playerName: string, teamName: string): string {
  return `Remove ${playerName} from ${teamName}? They are taken off the roster right away and are not told. You can add them again later.`;
}

export function addPlayerSuccess(playerName: string, teamName: string): string {
  return `${playerName} is now on ${teamName}. They were not notified.`;
}

export function addTeamSuccess(teamName: string): string {
  return `${teamName} was added. It is approved but not marked paid, and the captain was not notified.`;
}

export function removeSuccess(playerName: string, teamName: string): string {
  return `${playerName} was removed from ${teamName}.`;
}
