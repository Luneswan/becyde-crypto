// becyde collector: the part that does the work. worker.js runs it inside a Durable Object, one run at a time.
//
// One run: take waiting replies from becyde's relay, open them here, post each to your app, then tell the relay
// it has them (an "ack"). The relay deletes a reply only once you and the collector both have it.
//
// Rules this file keeps, each one tested in test.mjs:
//  - A reply is posted at most once. It is marked sent before the ack, so if the ack fails the next run only acks.
//  - Nothing is acked before your app took it. If your app is down, the reply waits on the relay.
//  - A run stays inside Cloudflare's free plan: at most 40 outgoing requests and 10 replies (and one time-locked
//    reply, the slow kind). What's left goes in the next run, a second later.
//  - One bad reply never blocks the rest. A reply that fails 3 times is sent as a short "open becyde" note instead.
//  - No password stretching here (600,000 rounds is too slow for a Worker): the key carries the stretched key.
//  - Answers are sent as people wrote them. Your on-device filter does not run here.

import { openFrom, openDoc, verify, b64u } from "../crypto.js";
import { blobSealed, openBlob } from "../tlock.js";
import { tableOf, tableWriter } from "./tables.js";
import { appOf, appWriter } from "./apps.js";

export const API = "https://becyde.com/api/";
export const LIMITS = { requests: 40, replies: 10, sealed: 1, page: 10, tries: 3 };
const TEXT = new Set(["heading", "text", "divider", "page"]); // blocks that aren't questions
const PER_FIELD = { full: 600, short: 120 };
const CAP = { slack: 3900, discord: 1990, gchat: 3900, teams: 8000 };
const inbox = (id) => "https://becyde.com/r/" + id;

// a problem that ends this run. kind: key (setup), gone (removed from the form), relay (becyde), app (your app),
// link (your app's link stopped working). wait: when to try again, if the other side said.
export class Stop extends Error {
  constructor(message, kind, wait) { super(message); this.kind = kind; this.wait = wait || 0; }
}

export function readKey(raw) {
  const s = String(raw || "").replace(/\s+/g, "");
  if (!s) throw new Stop("BECYDE_KEY isn't set. Paste the collector key from becyde.", "key");
  if (!s.startsWith("bcol1.")) throw new Stop("BECYDE_KEY isn't a collector key. Copy it again from becyde (it starts with bcol1.).", "key");
  let k;
  try { k = JSON.parse(new TextDecoder().decode(b64u.dec(s.slice(6)))); } catch { throw new Stop("BECYDE_KEY is cut short or changed. Copy it again from becyde.", "key"); }
  if (!k || !/^[a-z0-9-]{3,64}$/.test(k.id) || typeof k.token !== "string" || !k.priv || !k.me?.priv || typeof k.key !== "string")
    throw new Stop("BECYDE_KEY is incomplete. Copy it again from becyde.", "key");
  if (!Array.isArray(k.pws)) k.pws = [];
  if (!Array.isArray(k.privOld)) k.privOld = [];
  return k;
}

// the address becyde pings: the collector's own address plus a code only the key's holder can work out
export async function pingCode(token) {
  return b64u.enc(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("becyde collector ping|" + token)))).slice(0, 22);
}

// "Retry-After: 30" or an HTTP date, in ms; capped at an hour
export function retryAfter(r) {
  const v = r.headers.get("retry-after");
  if (!v) return 0;
  const ms = /^\d+(\.\d+)?$/.test(v.trim()) ? Number(v) * 1000 : Date.parse(v) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, 3600000) : 0;
}

const memory = () => {
  const sent = new Set(), tries = new Map(); let head = null;
  return { sent: (id) => sent.has(id), markSent: (id) => { sent.add(id); tries.delete(id); }, tried: (id, d = 1) => { const n = Math.max(0, (tries.get(id) || 0) + d); tries.set(id, n); return n; },
    head: () => head, saveHead: (h) => { head = h; } };
};
export const memoryStore = memory;

export async function run(env, { fetcher = fetch, store = memory(), limits = LIMITS, sleep = (ms) => new Promise((ok) => setTimeout(ok, ms)), deliver = null } = {}) {
  // deliver(fields, id): hand each reply to your own code instead of posting it to a link (../read.mjs)
  const api = String(env.BECYDE_API || API); // BECYDE_API: tests only, a local copy of becyde
  const k = readKey(env.BECYDE_KEY);
  const to = String(env.SEND_TO || k.to || "").trim();
  const local = !!env.BECYDE_API && /^http:\/\/127\.0\.0\.1:\d+\//.test(to); // tests only: a catch server on this machine
  if (!deliver && !local && !/^https:\/\/[^\s/]+\.[^\s/]+/.test(to)) throw new Stop("No webhook link. Set SEND_TO to the link from your app (Zapier, Make, Slack, Discord, Google Chat, Microsoft Teams), or the link of your Notion database, Airtable table, GitHub repository, Linear team or Telegram channel.", "key");
  const kind = kindOf(to), db = deliver ? null : tableOf(to) || appOf(to), auth = String(env.SEND_KEY || k.auth || "").trim();
  if (db && !auth) throw new Stop(db.name + " needs an access token. Make a new collector key in becyde with the token, or set SEND_KEY.", "key");

  // every outgoing request goes through here: counted (the free plan allows 50 per run) and given a time limit
  let left = limits.requests;
  const call = async (url, init = {}, ms = 15000) => {
    if (left <= 0) throw new Stop("budget", "budget");
    left--;
    const { cache, ...rest } = init; // Workers refuse most cache modes; drand relays are fine without
    return fetcher(url, { ...rest, signal: AbortSignal.timeout(ms) });
  };
  const relay = async (path, body) => {
    let r;
    try {
      r = await call(api + path, { method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
        headers: { authorization: "Bearer " + k.token, "content-type": "application/json", "user-agent": "becyde-collector" } });
    } catch (e) { if (e instanceof Stop) throw e; throw new Stop("Couldn't reach becyde (" + (e.name === "TimeoutError" ? "it took too long" : "network") + "). Trying again soon.", "relay"); }
    if (r.status === 401 || r.status === 403 || r.status === 404) throw new Stop("becyde refused this collector: it was turned off, or the form was deleted. Make a new collector key in becyde.", "gone");
    if (r.status === 429) throw new Stop("becyde asked to slow down. Trying again soon.", "relay", retryAfter(r) || 60000);
    if (!r.ok) throw new Stop("becyde answered " + r.status + ". Trying again soon.", "relay", retryAfter(r));
    try { return await r.json(); } catch { throw new Stop("becyde's answer was cut short. Trying again soon.", "relay"); }
  };
  const write = !db ? null : (db.app === "notion" || db.app === "airtable" ? tableWriter : appWriter)(db, auth, { call, sleep });
  // one reply to where it goes: your code, a table, or a webhook link. Returns how much it had to be shortened.
  const send = async (h, reply, id) => {
    if (deliver) { await deliver(body("json", h, reply, id, 0, k.id), id); return 0; }
    if (!write) return post(kind, to, h, reply, id, k.id, call, sleep);
    for (let level = reply.stub ? 2 : 0; level <= 2; level++) if (await write(body("json", h, reply, id, level, k.id))) return level;
    throw new Stop(db.name + (["notion", "airtable"].includes(db.app) ? " refused the row. Check that its columns can be written to." : " refused even a short note. Check the link and the token."), "link");
  };
  const ack = (id) => relay(`forms/${k.id}/ack`, { ids: [id] });

  const out = { sent: 0, skipped: 0, short: 0, waiting: 0, next: null, more: false, warn: null };
  const keys = [k.priv, ...k.privOld];
  const handles = new Map();
  let head = null, rekeyed = false, sealedLeft = limits.sealed, handled = 0;
  const roomFor = (need = 6) => left >= need && handled < limits.replies; // a reply can take: post, 2 retries, ack, a name check

  const seen = new Set(); // ids this run already dealt with (left waiting): never twice in one run
  let waitingHere = 0;
  pages: for (let round = 0; round < 20; round++) {
    if (!roomFor()) { out.more = true; break; }
    const res = await relay(`forms/${k.id}/replies?n=${limits.page}`);
    // the owner changed the form's keys: the new ones come sealed to this collector's own key
    if (res.rekey && !rekeyed) { rekeyed = true; try { keys.unshift((await openFrom(k.me.priv, res.rekey)).priv); } catch { /* not for us */ } }
    out.waiting = res.held?.n || 0; out.next = res.held?.next || null;
    const list = (Array.isArray(res.replies) ? res.replies : []).filter((r) => r && typeof r.id === "string" && !seen.has(r.id));
    if (!list.length) break; // nothing, or only ones left waiting: asking again would get the same page
    if (!head) head = await loadHead(k, relay, store, out);
    for (const r of list) {
      seen.add(r.id);
      if (!roomFor()) { out.more = true; break pages; }
      handled++;
      if (await store.sent(r.id)) { await ack(r.id); continue; } // posted last time, the ack didn't land
      try {
        let blob = typeof r.blob === "string" ? r.blob : "", p = null;
        if (blobSealed(blob)) {
          // opening a time lock is slow (about 0.1 s of maths), so one a run; the others wait their turn
          if (sealedLeft <= 0 || !roomFor(12)) { out.more = true; handled--; continue; }
          sealedLeft--;
          // counted before the slow part, so a run cut off in the middle still counts as a try
          if ((await store.tried(r.id)) > limits.tries) throw Object.assign(new Error("time lock"), { giveUp: true });
          try { blob = (await openBlob(blob, { fetcher: call })).blob; }
          catch (e) {
            if (e instanceof Stop) throw e;
            // drand (the time-lock service) not answering, or a clock a little behind: wait, and don't count it
            if (e.early || /^(relay \d+|no relay|bad beacon)$/.test(e.message) || ["TypeError", "TimeoutError", "AbortError"].includes(e.name)) {
              await store.tried(r.id, -1);
              waitingHere++;
              if (!e.early) out.warn = "A time-locked reply is waiting for drand (the time-lock service). It goes when drand answers.";
              continue;
            }
            blob = ""; // changed or not a real time lock: unreadable, below
          }
        }
        for (const key of keys) { try { p = await openFrom(key, blob); break; } catch { /* next key */ } }
        if (!p || typeof p !== "object") { out.skipped++; await ack(r.id); continue; } // not for these keys, or changed: the app drops these too
        const reply = clean(p, r);
        if (reply.handleClaim) reply.handle = await checked(reply, call, api, handles);
        const level = await send(head, reply, r.id);
        if (level > 0) out.short++;
      } catch (e) {
        if (e instanceof Stop || deliver) throw e; // your own code's error is yours to see; the reply waits
        // a reply this code can't handle: try again a few times, then send a note so the rest aren't held up
        if (!e.giveUp && (await store.tried(r.id)) <= limits.tries) throw new Stop("A reply couldn't be sent (" + String(e.message || e).slice(0, 80) + "). Trying again soon.", "bug");
        await send(head, { at: Number(r.created_at) || 0, answers: {}, stub: true }, r.id);
        out.short++;
      }
      await store.markSent(r.id);
      out.sent++;
      await ack(r.id);
    }
  }
  out.waiting += waitingHere;
  return out;
}

// the form's questions, for column names. Cached by the collector, so a form whose password or link changed
// still sends with its last known names (and says so) rather than stopping.
async function loadHead(k, relay, store, out) {
  const { blob } = await relay("forms/" + k.id);
  if (typeof blob === "string") {
    try { const h = header(await openDoc(k.key, blob, [], k.pws)); await store.saveHead(h); return h; } catch { /* locked or changed */ }
  }
  out.warn = "Couldn't open the form's questions (did its password or link change?), so names may be old. Make a new collector key in becyde.";
  return (await store.head()) || header(null);
}

// a reply as sent, made safe: anyone can seal anything to a form's key, so nothing here trusts its shape
const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : null);
function clean(p, r) {
  const ok = (t) => Number.isFinite(t) && t > 0 && t < 8.64e15; // a real date, or Date can't print it
  const at = ok(Number(p.at)) ? Number(p.at) : ok(Number(r.created_at)) ? Number(r.created_at) : 0;
  return { at, answers: obj(p.answers) || {}, hidden: obj(p.hidden), pay: obj(p.pay), media: obj(p.media),
    handleClaim: typeof p.handle === "string" && typeof p.sig === "string" ? { handle: p.handle.slice(0, 64), sig: p.sig, answers: p.answers, at: p.at } : null, handle: null };
}

// a sender's @name counts only when their signature checks out, the same as in the app
async function checked(reply, call, api, cache) {
  const c = reply.handleClaim;
  try {
    if (!cache.has(c.handle)) cache.set(c.handle, (async () => (await (await call(api + "accounts/" + encodeURIComponent(c.handle), { headers: { "user-agent": "becyde-collector" } }, 8000)).json()).signPub)());
    const pub = await cache.get(c.handle);
    return pub && (await verify(pub, JSON.stringify(c.answers) + "|" + c.at, c.sig)) ? c.handle : null;
  } catch (e) { if (e instanceof Stop) throw e; return null; }
}

// the same columns as becyde's CSV, Google Sheets and app delivery
export function header(doc) {
  const qs = (Array.isArray(doc?.blocks) ? doc.blocks : []).filter((b) => b && !TEXT.has(b.type));
  const hidden = Array.isArray(doc?.settings?.hidden) ? doc.settings.hidden.filter((x) => typeof x === "string") : [];
  const pay = !!doc?.settings?.pay?.on;
  return { qs: qs.map((q) => ({ id: q.id, type: q.type, title: q.title })), hidden, pay,
    cols: ["Sent", "From", ...qs.map((q) => (typeof q.title === "string" && q.title.trim()) || "Untitled"), ...hidden, ...(pay ? ["Total", "Currency", "Pay code", "Paid"] : [])] };
}
export function row(h, r) {
  const pics = (id) => { const n = Array.isArray(r.media?.[id]) ? r.media[id].length : 0; return n ? ` [${n === 1 ? "1 picture" : n + " pictures"}]` : ""; };
  const answers = r.answers || {};
  return [r.at ? new Date(r.at).toISOString() : "", r.handle ? "@" + r.handle : "Anonymous",
    ...h.qs.map((q) => answerText(answers[q.id], q.type) + pics(q.id)),
    ...h.hidden.map((n) => (r.hidden && typeof r.hidden[n] === "string" ? r.hidden[n] : "")),
    ...(h.pay ? (r.pay ? [String(r.pay.total ?? ""), String(r.pay.cur ?? ""), String(r.pay.code ?? ""), "No"] : ["", "", "", ""]) : [])];
}
// answers to questions the form no longer has (deleted since): kept, never dropped
export function others(h, r) {
  const ids = new Set(h.qs.map((q) => q.id));
  // a site's Apply or Order button names the role or the thing; a form without a question for it still passes it on
  const via = ["role", "item"].filter((k) => !ids.has(k) && !h.hidden.includes(k) && typeof r.hidden?.[k] === "string" && r.hidden[k]).map((k) => `${k === "role" ? "Role" : "Item"}: ${r.hidden[k].slice(0, 200)}`);
  return [...via, ...Object.keys(r.answers || {}).filter((id) => !ids.has(id)).map((id) => answerText(r.answers[id]))].filter(Boolean).join("; ");
}
export function answerText(v, type, depth = 0) {
  if (v == null || v === "") return "";
  if (depth > 8) return "…"; // answers nest a level or two; deeper is made up, and must not overflow the stack
  if (typeof v === "object" && !Array.isArray(v) && ("data" in v || "vid" in v) && "name" in v) return typeof v.name === "string" && v.name ? v.name : "File";
  if (type === "ranking" && Array.isArray(v)) return v.map((x, i) => `${i + 1}. ${answerText(x, "", depth + 1)}`).join("  ");
  if (Array.isArray(v)) return v.map((x) => answerText(x, "", depth + 1)).join(", ");
  if (type === "items" && typeof v === "object") return Object.entries(v).map(([o, n]) => `${answerText(n, "", depth + 1)} \u00d7 ${o}`).join(", ");
  if (typeof v === "object") return Object.entries(v).map(([q, a]) => `${q}: ${answerText(a, "", depth + 1)}`).join("; ");
  return String(v);
}

export function kindOf(url) {
  let u; try { u = new URL(url); } catch { return "json"; }
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "hooks.slack.com") return "slack";
  if (/^(ptb\.|canary\.)?discord(app)?\.com$/.test(host) && u.pathname.startsWith("/api/webhooks/")) return "discord";
  if (host === "chat.googleapis.com" && u.pathname.startsWith("/v1/spaces/")) return "gchat";
  if (/(^|\.)(powerplatform\.com|logic\.azure\.com)$/.test(host) && u.pathname.includes("/workflows/")) return "teams"; // the Workflows app in Microsoft Teams
  return "json"; // Zapier, Make, n8n, your own server: one JSON object, one key per column
}

// what goes to the app. level 0: everything; 1: shorter, if the app refused the first; 2: a note to open becyde
export function body(kind, h, reply, rid, level = 0, formId = "") {
  const cols = [...h.cols], vals = row(h, reply), more = others(h, reply);
  if (more) { cols.push("Other answers"); vals.push(more); }
  if (reply.stub || level >= 2) {
    const note = "New reply. It couldn't be sent here in full; open becyde to read it: " + inbox(formId);
    return kind === "json" ? { Sent: vals[0], Note: note, "Reply ID": rid } : kind === "slack" || kind === "gchat" ? { text: note } : kind === "teams" ? card([["", note]]) : { content: note };
  }
  if (kind === "json") {
    const o = fields(cols, vals);
    if (level) for (const key in o) o[key] = o[key].slice(0, 1000);
    o["Reply ID"] = rid; // the same reply always has the same ID, so an app can skip one it already has
    return o;
  }
  const per = level ? PER_FIELD.short : PER_FIELD.full, cap = CAP[kind];
  if (kind === "teams") { // a card of plain text runs: Teams reads no Markdown, links or mentions in them
    const rows = []; let n = 0;
    for (let i = 0; i < cols.length; i++) { if (!vals[i]) continue; const v = String(vals[i]).trim(), t = v.length > per ? v.slice(0, per - 1) + "…" : v; n += t.length + cols[i].length; if (n > cap) { rows.push(["", "The rest is in becyde."]); break; } rows.push([cols[i], t]); }
    return card(rows);
  }
  // Slack reads <!channel>, <@someone> and <link|text> in text: escaped, so a reply can't ping anyone or hide a link
  const esc = kind === "slack" ? (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") : kind === "gchat" ? (s) => s.replace(/</g, "<\u200b") : (s) => s; // Google Chat reads <users/all> and <link|text>
  const bold = kind === "slack" || kind === "gchat" ? (s) => "*" + esc(s).replace(/[*_~`]/g, "") + "*" : (s) => "**" + s.replace(/[*_~`|]/g, "") + "**";
  let text = "New reply";
  for (let i = 0; i < cols.length; i++) {
    if (!vals[i]) continue;
    const v = esc(String(vals[i]).replace(/\s+/g, " ").trim());
    const line = "\n" + bold(cols[i]) + ": " + (v.length > per ? v.slice(0, per - 1) + "…" : v);
    if (text.length + line.length > cap - 40) { text += "\n… the rest is in becyde"; break; }
    text += line;
  }
  return kind === "slack" || kind === "gchat" ? { text } : { content: text, allowed_mentions: { parse: [] } }; // no @everyone from a reply
}
const card = (rows) => ({ type: "message", attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", contentUrl: null, content: {
  $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.4",
  body: [{ type: "TextBlock", text: "New reply", weight: "Bolder", size: "Medium" }, ...rows.map(([k, v]) => ({ type: "RichTextBlock", inlines: [...(k ? [{ type: "TextRun", text: k + "\n", weight: "Bolder" }] : []), { type: "TextRun", text: v }] }))] } }] });
// one column per question, whatever they're called: two with one name are numbered, and "Reply ID" is ours
export function fields(cols, vals) {
  const o = Object.create(null);
  cols.forEach((c, i) => { const name = String(c || "Question").slice(0, 80); let key = name; for (let n = 2; key in o || key === "Reply ID"; n++) key = name + " " + n; o[key] = vals[i] == null ? "" : String(vals[i]); });
  return o;
}
// what is sent, without halves of an emoji: text is cut to fit in places, and some apps refuse the whole message for one
export const asJson = (x) => JSON.stringify(x, (_, v) => (typeof v === "string" ? v.replace(/[\ud800-\udbff](?![\udc00-\udfff])/g, "") : v));

// post one reply. Returns the level that went through. Throws Stop when the app can't take it now.
async function post(kind, url, h, reply, rid, formId, call, sleep) {
  for (let level = reply.stub ? 2 : 0; level <= 2; level++) {
    for (let tries = 0; ; tries++) {
      let r;
      try {
        r = await call(url, { method: "POST", body: asJson(body(kind, h, reply, rid, level, formId)),
          headers: { "content-type": "application/json", "user-agent": "becyde-collector", "idempotency-key": rid } });
      } catch (e) { if (e instanceof Stop) throw e; throw new Stop("Couldn't reach your app (" + (e.name === "TimeoutError" ? "it took too long" : "network") + "). The reply waits on becyde and goes next time.", "app"); }
      r.body?.cancel?.().catch?.(() => {});
      if (r.ok) return level;
      const wait = retryAfter(r);
      if ((r.status === 429 || r.status === 503) && tries < 2 && (wait || 2000) <= 10000) { await sleep(wait || 1500 * (tries + 1)); continue; }
      if (r.status === 408 || r.status === 429 || r.status >= 500) throw new Stop("Your app answered " + r.status + ". The reply waits on becyde and goes next time.", "app", wait);
      if ([401, 403, 404, 410].includes(r.status)) throw new Stop("Your app's link stopped working (it answered " + r.status + "). Set a new link: SEND_TO, or make a new collector key.", "link");
      break; // refused this body (400, 413, 422…): try a smaller one
    }
  }
  throw new Stop("Your app refused even a short note. Check its webhook link.", "link");
}

// what the collector tells becyde about itself, so the app can show it: counts and errors only, never answers
export async function report(env, state, { fetcher = fetch } = {}) {
  const k = readKey(env.BECYDE_KEY);
  const r = await fetcher(String(env.BECYDE_API || API) + `forms/${k.id}/members/me/state`, { method: "POST", signal: AbortSignal.timeout(8000),
    headers: { authorization: "Bearer " + k.token, "content-type": "application/json", "user-agent": "becyde-collector" }, body: JSON.stringify({ state }) });
  r.body?.cancel?.().catch?.(() => {});
  return r.ok;
}
