// Durable Object: the single, serialized ledger of every comment we act on.
// Why a DO and not KV: KV has no compare-and-set, so "check then claim" in KV can
// race (two deliveries both see "absent"). A DO runs one request at a time and its
// storage get→put sits behind an input gate, so begin() is a true atomic claim.
// (Also keeps per-comment writes off KV's 1,000-writes/day free cap.)
//
// Record: { item, stage: new|dm_sent|done|done_noack|failed|skipped, attempts, leaseUntil, created, updated, note }

const OPS = new Set(["enqueue", "begin", "advance", "release", "pending", "get", "status", "prune", "stats", "activity", "lookup", "once", "hit", "retry", "count", "remember", "recall"]);
const SENT = new Set(["dm_sent", "done", "done_noack"]);
const TERMINAL = new Set(["done", "done_noack", "failed", "skipped"]);
const COUNTS = new Set(["tapped", "unlocked", "link_taps"]);
const LEASE_MS = 120_000;
const MAX_ATTEMPTS = 5;
const KEEP_MS = 30 * 86_400_000;

export class Ledger {
  constructor(state) {
    this.storage = state.storage;
  }

  async fetch(request) {
    const a = await request.json();
    if (!OPS.has(a.op)) return new Response("bad op", { status: 400 });
    return Response.json(await this[a.op](a));
  }

  key(id) { return `c:${id}`; }

  async enqueue({ items, now }) {
    let added = 0;
    for (const item of items) {
      const k = this.key(item.commentId);
      if (await this.storage.get(k)) continue; // already known → never re-queued
      await this.storage.put(k, { item, stage: "new", attempts: 0, leaseUntil: 0, created: now, updated: now });
      added++;
    }
    return { added };
  }

  async begin({ id, now }) {
    const k = this.key(id);
    const rec = await this.storage.get(k);
    if (!rec) return { go: false, stage: "unknown" };
    if (TERMINAL.has(rec.stage)) return { go: false, stage: rec.stage };
    if (rec.leaseUntil > now) return { go: false, stage: "inflight" };
    // One DM per person: the first comment holds the place, unless its DM failed.
    const who = (rec.item.fromUsername ?? rec.item.fromId ?? "").toLowerCase();
    if (rec.stage === "new" && rec.item.once && who) {
      const pk = `u:${rec.item.automationId}:${who}`;
      const had = await this.storage.get(pk);
      if (had && had.id !== id && (await this.storage.get(this.key(had.id)))?.stage !== "failed") {
        Object.assign(rec, { stage: "skipped", updated: now, note: "already got this DM" });
        await this.storage.put(k, rec);
        return { go: false, stage: "skipped" };
      }
      if (!had || had.id !== id) await this.storage.put(pk, { id, created: now });
    }
    rec.leaseUntil = now + LEASE_MS;
    rec.attempts += 1;
    rec.updated = now;
    await this.storage.put(k, rec);
    return { go: true, stage: rec.stage, item: rec.item };
  }

  async advance({ id, stage, note, now }) {
    const k = this.key(id);
    const rec = await this.storage.get(k);
    if (!rec) return { ok: false };
    rec.stage = stage;
    rec.updated = now;
    if (stage === "dm_sent" || ((stage === "done" || stage === "done_noack") && !rec.sentAt)) rec.sentAt = now;
    if (note) rec.note = note;
    if (TERMINAL.has(stage)) rec.leaseUntil = 0;
    await this.storage.put(k, rec);
    return { ok: true, stage };
  }

  async release({ id, error, now }) {
    const k = this.key(id);
    const rec = await this.storage.get(k);
    if (!rec) return { ok: false };
    rec.leaseUntil = 0;
    rec.updated = now;
    rec.note = error;
    if (rec.attempts >= MAX_ATTEMPTS) rec.stage = "failed";
    await this.storage.put(k, rec);
    return { ok: true, stage: rec.stage };
  }

  // Put failed comments back in line. One whose DM already went out goes back to the public reply, never to a second DM.
  async retry({ ids = [], now }) {
    const ready = [];
    for (const id of new Set(ids)) {
      const k = this.key(id), rec = await this.storage.get(k);
      if (rec?.stage !== "failed") continue;
      Object.assign(rec, { stage: rec.sentAt ? "dm_sent" : "new", attempts: 0, leaseUntil: 0, updated: now });
      delete rec.note;
      await this.storage.put(k, rec);
      ready.push(id);
    }
    return { ids: ready };
  }

  async pending({ now }) {
    const ids = [];
    for (const [k, rec] of await this.storage.list({ prefix: "c:" })) {
      if (!TERMINAL.has(rec.stage) && rec.leaseUntil <= now) ids.push(k.slice(2));
    }
    return { ids };
  }

  // Which of these comment ids do we already know, and at what stage?
  async lookup({ ids = [] }) {
    const stages = {};
    for (const id of ids.slice(0, 500)) {
      const rec = await this.storage.get(this.key(id));
      if (rec) stages[id] = rec.stage;
    }
    return { stages };
  }

    async get({ id }) {
    return (await this.storage.get(this.key(id))) ?? null;
  }

  async status({ now }) {
    const counts = {};
    const recent = [];
    for (const [, rec] of await this.storage.list({ prefix: "c:" })) {
      counts[rec.stage] = (counts[rec.stage] ?? 0) + 1;
      if (now - rec.updated < 86_400_000) recent.push({ id: rec.item.commentId, user: rec.item.fromUsername, kw: rec.item.keyword, src: rec.item.source, stage: rec.stage, attempts: rec.attempts, note: rec.note });
    }
    return { counts, recent };
  }

  // Per-automation counters for the dashboard. Old records without automationId are keyed by keyword.
  async stats({ now }) {
    const by = {};
    const posts = {}; // DMs sent per post, last 30 days
    const days = Array(14).fill(0); // DMs per 24 hours, oldest first, the last one ending now
    const totals = { sent: 0, sent_24h: 0, failed: 0, pending: 0, tapped: 0, unlocked: 0, link_taps: 0 };
    const row = (key) => (by[key] ??= { sent: 0, failed: 0, pending: 0, last_sent_at: null, tapped: 0, unlocked: 0, link_taps: 0 });
    // What pruning rolled up, plus taps.
    for (const [k, n] of await this.storage.list({ prefix: "n:" })) {
      const b = row(k.slice(2));
      for (const f of ["sent", ...COUNTS]) { b[f] += n[f] ?? 0; totals[f] += n[f] ?? 0; }
      b.last_sent_at = n.last_sent_at ?? null;
    }
    for (const [, rec] of await this.storage.list({ prefix: "c:" })) {
      const key = rec.item.automationId ?? `kw:${rec.item.keyword}`;
      if (rec.stage === "skipped") continue;
      const b = row(key);
      if (SENT.has(rec.stage)) {
        b.sent++; totals.sent++;
        const at = rec.sentAt ?? rec.updated;
        const ago = Math.max(0, Math.floor((now - at) / 86_400_000));
        if (ago === 0) totals.sent_24h++;
        if (ago < 14) days[13 - ago]++;
        if (rec.item.mediaId) posts[rec.item.mediaId] = (posts[rec.item.mediaId] ?? 0) + 1;
        if (!b.last_sent_at || at > b.last_sent_at) b.last_sent_at = at;
      } else if (rec.stage === "failed") { b.failed++; totals.failed++; }
      else { b.pending++; totals.pending++; }
    }
    return { by, totals, posts, days };
  }

  async activity({ limit = 50 }) {
    const rows = [];
    for (const [, rec] of await this.storage.list({ prefix: "c:" })) rows.push(rec);
    rows.sort((a, b) => b.updated - a.updated);
    return {
      items: rows.slice(0, Math.min(Number(limit) || 50, 200)).map((r) => ({
        comment_id: r.item.commentId, automation_id: r.item.automationId ?? null, automation_name: r.item.automationName ?? null,
        keyword: r.item.keyword, user: r.item.fromUsername, text: r.item.text, media_id: r.item.mediaId, source: r.item.source,
        stage: r.stage, attempts: r.attempts, note: r.note ?? null, updated_at: new Date(r.updated).toISOString(),
      })),
    };
  }

  // First time this key is seen? Used to act once per button tap (Meta retries webhooks).
  async once({ key, now }) {
    const k = `p:${key}`;
    if (await this.storage.get(k)) return { first: false };
    await this.storage.put(k, { created: now });
    return { first: true };
  }

  // Running counts per automation. They outlive the 30-day comment records.
  async count({ automation, what }) {
    if (!COUNTS.has(what)) return { ok: false };
    const k = `n:${automation}`;
    const rec = (await this.storage.get(k)) ?? {};
    rec[what] = (rec[what] ?? 0) + 1;
    await this.storage.put(k, rec);
    return { ok: true };
  }

  // Instagram's id for someone we messaged → their username, for {name} in the DM after a button tap.
  async remember({ person, name, now }) {
    await this.storage.put(`p:name:${person}`, { name, created: now });
    return { ok: true };
  }
  async recall({ person }) {
    return { name: (await this.storage.get(`p:name:${person}`))?.name ?? null };
  }

  // Fixed-window rate limit: counts hits on `key`; ok=false once `limit` is reached inside `windowMs`.
  async hit({ key, limit = 10, windowMs = 900_000, now }) {
    const k = `r:${key}`;
    const rec = await this.storage.get(k);
    const cur = rec && now - rec.start < windowMs ? rec : { start: now, n: 0 };
    if (cur.n >= limit) return { ok: false, retryAfter: Math.ceil((cur.start + windowMs - now) / 1000) };
    cur.n += 1;
    await this.storage.put(k, cur);
    return { ok: true, count: cur.n };
  }

  async prune({ now }) {
    let removed = 0;
    for (const [k, rec] of await this.storage.list({ prefix: "r:" })) {
      if (now - rec.start > 86_400_000) { await this.storage.delete(k); removed++; }
    }
    for (const prefix of ["p:", "u:"]) {
      for (const [k, rec] of await this.storage.list({ prefix })) {
        if (now - rec.created > KEEP_MS) { await this.storage.delete(k); removed++; }
      }
    }
    for (const [k, rec] of await this.storage.list({ prefix: "c:" })) {
      if (now - rec.created <= KEEP_MS) continue;
      if (SENT.has(rec.stage)) { // keep the count, drop the person
        const nk = `n:${rec.item.automationId ?? `kw:${rec.item.keyword}`}`;
        const n = (await this.storage.get(nk)) ?? {};
        n.sent = (n.sent ?? 0) + 1;
        n.last_sent_at = Math.max(n.last_sent_at ?? 0, rec.sentAt ?? rec.updated);
        await this.storage.put(nk, n);
      }
      await this.storage.delete(k);
      removed++;
    }
    return { removed };
  }
}
