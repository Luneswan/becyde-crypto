// becyde collector: a small Cloudflare Worker you run in your own account. It holds one form's keys, picks up
// new replies from becyde's relay, opens them here, and sends the answers to your app (Zapier, Make, Slack,
// Discord or any webhook), even when every device of yours is off. The work itself is in core.js.
//
// Settings (README.md):
//   BECYDE_KEY  secret  the collector key from becyde (Send to an app → Always on). Holds the form's keys.
//   SEND_TO     secret  optional: a different webhook link than the one in the key.
//
// Why a Durable Object: it runs one job at a time (a ping and the timer arriving together can't send a reply
// twice), it remembers which replies it already sent, and its alarm retries on its own, sooner when replies
// are still waiting and later (up to an hour) while your app is down. All on Cloudflare's free plan.

import { DurableObject } from "cloudflare:workers";
import { run, report, readKey, pingCode, Stop } from "./core.js";

const BACKOFF = [1, 2, 5, 15, 30, 60].map((m) => m * 60000);
const KEEP_SENT = 30 * 86400000; // remembers sent replies for 30 days (a reply leaves the relay long before)

export class Collector extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS sent (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS tries (id TEXT PRIMARY KEY, n INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);`);
    this.busy = false;
    this.again = false;
  }
  get(k) { const r = this.sql.exec("SELECT v FROM kv WHERE k = ?", k).toArray()[0]; return r ? JSON.parse(r.v) : null; }
  set(k, v) { this.sql.exec("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, JSON.stringify(v)); }
  store() {
    return {
      sent: (id) => this.sql.exec("SELECT 1 FROM sent WHERE id = ?", id).toArray().length > 0,
      markSent: async (id) => { this.sql.exec("INSERT OR IGNORE INTO sent (id, at) VALUES (?, ?)", id, Date.now()); this.sql.exec("DELETE FROM tries WHERE id = ?", id); await this.ctx.storage.sync(); },
      tried: async (id, d = 1) => {
        this.sql.exec("INSERT INTO tries (id, n) VALUES (?, MAX(0, ?)) ON CONFLICT(id) DO UPDATE SET n = MAX(0, n + ?)", id, d, d);
        await this.ctx.storage.sync(); // on disk before the slow part, in case the run is cut off
        return this.sql.exec("SELECT n FROM tries WHERE id = ?", id).one().n;
      },
      head: () => this.get("head"),
      saveHead: (h) => this.set("head", h),
    };
  }

  // a ping, the timer or /check: runs now, or once more right after the run in progress
  async kick(why) {
    if (this.busy) { this.again = true; return this.status(); }
    this.busy = true;
    try { do { this.again = false; await this.once(why); } while (this.again); }
    finally { this.busy = false; }
    return this.status();
  }
  async alarm() { await this.kick("timer"); }
  status() { return this.get("status") || { never: true }; }

  async once(why) {
    const st = this.get("status") || { total: 0, fails: 0 };
    const was = JSON.stringify([st.error, st.warn, st.waiting]);
    let next = null;
    try {
      const r = await run(this.env, { store: this.store() });
      Object.assign(st, { at: Date.now(), why, error: null, kind: null, fails: 0, warn: r.warn, waiting: r.waiting, last: r.sent, short: r.short });
      st.total = (st.total || 0) + r.sent;
      if (r.sent) st.lastSent = Date.now();
      // more waiting: again in a second. Something sent: look again in a minute (pings come at most once a
      // minute). Only time-locked ones left: when the first opens.
      next = r.more ? Date.now() + 1000 : r.sent || r.skipped ? Date.now() + 60000 : r.next ? Math.max(r.next + 5000, Date.now() + 60000) : null;
      // becyde pings at most once a minute, so a reply right after a ping gets none: look again just after
      if (why === "ping" && !r.more) next = Math.min(next || Infinity, Date.now() + 65000);
    } catch (e) {
      const stop = e instanceof Stop ? e : new Stop("Something went wrong here: " + String(e?.message || e).slice(0, 120), "bug");
      if (stop.kind === "budget") { next = Date.now() + 1000; } // a full run, not a failure
      else {
        st.fails = (st.fails || 0) + 1;
        Object.assign(st, { at: Date.now(), why, error: stop.message, kind: stop.kind });
        next = Date.now() + Math.max(stop.wait, BACKOFF[Math.min(st.fails - 1, BACKOFF.length - 1)]);
      }
    }
    st.nextTry = next;
    this.set("status", st);
    this.sql.exec("DELETE FROM sent WHERE at < ?", Date.now() - KEEP_SENT);
    if (next) { const cur = await this.ctx.storage.getAlarm(); if (!cur || next < cur) await this.ctx.storage.setAlarm(next); }
    // tell becyde how it's going (shown in the app): when something changed, or every 15 minutes. Best effort.
    const now = JSON.stringify([st.error, st.warn, st.waiting]);
    if (st.kind !== "gone" && st.kind !== "key" && (now !== was || st.last || !st.told || Date.now() - st.told > 900000)) {
      try {
        if (await report(this.env, { at: st.at, ok: !st.error, error: st.error || null, warn: st.warn || null, waiting: st.waiting || 0, total: st.total || 0, lastSent: st.lastSent || null, next })) { st.told = Date.now(); this.set("status", st); }
      } catch { /* becyde unreachable: next time */ }
    }
  }
}

const text = (s, status = 200) => new Response(s + "\n", { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
const one = (env) => env.COLLECTOR.get(env.COLLECTOR.idFromName("main"));

export default {
  async fetch(req, env, ctx) {
    const path = new URL(req.url).pathname.replace(/\/+$/, "");
    let code = null;
    try { code = await pingCode(readKey(env.BECYDE_KEY).token); } catch { /* not set up yet */ }
    if (!code) return text("becyde collector: BECYDE_KEY isn't set yet. Add it as a secret, then open this page again.", 503);
    // becyde's ping. The code in the address keeps strangers from starting runs.
    if (req.method === "POST") {
      if (path !== "/p/" + code) return text("not found", 404);
      ctx.waitUntil(one(env).kick("ping"));
      return text("ok");
    }
    // /check/<code>: runs once now and shows how it went (counts only, never answers)
    if (path === "/check/" + code) return Response.json(await one(env).kick("check"), { headers: { "cache-control": "no-store" } });
    if (path === "" || path === "/check") return text("becyde collector is running. Its status shows in becyde: the form's replies → Send to an app.");
    return text("not found", 404);
  },
  // the fallback, in case a ping was missed
  async scheduled(ev, env, ctx) { ctx.waitUntil(one(env).kick("timer")); },
};
