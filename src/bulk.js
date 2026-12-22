// Bulk replies: post a prepared list of public replies to comments on the owner's own posts.
// The dashboard drives it one row at a time (so no single request runs long and the page can
// stop at the first error); this module holds the per-row logic and its safety checks.
import { graph } from "./core.js";

export const MAX_CHECK_ROWS = 20;
export const MAX_TEXT = 2200; // Instagram's comment length limit
const ID = /^\d{5,30}$/;

export function validRow(r) {
  if (!r || typeof r !== "object") return "Each row needs a comment_id and text.";
  if (!ID.test(String(r.comment_id ?? ""))) return "comment_id must be the numeric comment id.";
  if (typeof r.text !== "string" || !r.text.trim()) return "text is empty.";
  if (r.text.length > MAX_TEXT) return `text is over ${MAX_TEXT} characters.`;
  return null;
}

// Look up one comment and whether the owner already replied under it.
// Replies to someone else's reply can't list their own replies ("only available for top-level
// comments"), so those come back as nested with answered unknown (false).
export async function inspect(env, commentId) {
  const me = String(env.IG_USERNAME ?? "").toLowerCase();
  const r = await graph(env, "GET", commentId, { query: { fields: "id,username,parent_id,replies{username,text}" } });
  if (r.ok) {
    const mine = (r.data.replies?.data ?? []).filter((x) => String(x.username ?? "").toLowerCase() === me);
    return { state: mine.length ? "answered" : "ready", user: r.data.username ?? null, nested: false, reply_id: mine[0]?.id ?? null };
  }
  if (r.code === 100) {
    const s = await graph(env, "GET", commentId, { query: { fields: "id,username,parent_id" } });
    if (s.ok) return { state: "ready", user: s.data.username ?? null, nested: true };
    return { state: s.transient ? "error" : "missing", error: s.error };
  }
  return { state: r.transient ? "error" : "missing", error: r.error };
}

export async function checkRows(env, rows) {
  const out = [];
  for (const row of rows) {
    const bad = validRow(row);
    if (bad) { out.push({ comment_id: String(row?.comment_id ?? ""), state: "invalid", error: bad }); continue; }
    out.push({ comment_id: String(row.comment_id), ...(await inspect(env, String(row.comment_id))) });
  }
  return out;
}

// Send one reply. Reads back first, so a reply that already exists is never doubled.
export async function sendRow(env, row) {
  const bad = validRow(row);
  if (bad) return { ok: false, status: 400, error: bad };
  const id = String(row.comment_id);
  const seen = await inspect(env, id);
  if (seen.state === "answered") return { ok: true, result: "already_answered", comment_id: id, reply_id: seen.reply_id };
  if (seen.state !== "ready") return { ok: false, status: 502, comment_id: id, error: seen.error ?? "Couldn't read that comment." };
  const r = await graph(env, "POST", `${id}/replies`, { body: { message: row.text } });
  if (!r.ok) return { ok: false, status: 502, comment_id: id, transient: r.transient, error: r.error };
  return { ok: true, result: "sent", comment_id: id, reply_id: r.data.id ?? null, nested: seen.nested };
}
