// becyde collector: a small Cloudflare Worker you run in your own account. It holds one form's keys, picks up
// new replies from becyde's relay, opens them here, and sends the answers to your app (Zapier, Make, Slack,
// Discord or any webhook), even when every device of yours is off.
//
// It joins the form as a viewer of its own. becyde deletes a reply only once you and this collector both have it,
// so nothing is lost if one of them is offline. It keeps no state: the relay remembers what it already took.
//
// Settings (see README.md):
//   BECYDE_KEY  secret  the collector key from becyde (Send to an app → Always on). Holds the form's keys.
//   SEND_TO     secret  your webhook link. Optional if the collector key already has one.
//
// Your on-device filter does not run here. Answers are sent as people wrote them.

import { openFrom, openDoc, verify, b64u } from "../crypto.js";
import { blobSealed, openBlob } from "../tlock.js";

let API = "https://becyde.com/api/";
const TEXT = new Set(["heading", "text", "divider", "page"]); // blocks that aren't questions

export default {
  // becyde pings this address when a reply arrives (POST); GET /check runs once and reports counts only
  async fetch(req, env, ctx) {
    const path = new URL(req.url).pathname;
    if (req.method === "POST") { ctx.waitUntil(run(env).catch((e) => console.error("run", e.message))); return text("ok"); }
    if (path === "/check") {
      try { const r = await run(env); return Response.json({ ok: true, ...r }); }
      catch (e) { return Response.json({ ok: false, error: e.message }, { status: 500 }); }
    }
    return text("becyde collector");
  },
  // the fallback: every few minutes, in case a ping was missed
  async scheduled(ev, env, ctx) { ctx.waitUntil(run(env).catch((e) => console.error("run", e.message))); },
};

const text = (s) => new Response(s + "\n", { headers: { "content-type": "text/plain; charset=utf-8" } });

export function readKey(raw) {
  const s = String(raw || "").trim();
  if (!s.startsWith("bcol1.")) throw new Error("BECYDE_KEY isn't a collector key");
  const k = JSON.parse(new TextDecoder().decode(b64u.dec(s.slice(6))));
  if (!/^[a-z0-9-]{3,64}$/.test(k.id) || typeof k.token !== "string" || !k.priv || !k.me?.priv || typeof k.key !== "string") throw new Error("BECYDE_KEY is incomplete");
  return k;
}

async function api(path, token, body) {
  const r = await fetch(API + path, {
    method: body ? "POST" : "GET",
    headers: { authorization: "Bearer " + token, "content-type": "application/json", "user-agent": "becyde-collector" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401) throw new Error("becyde refused this collector. It was removed, or the form was deleted. Make a new collector key.");
  if (!r.ok) throw new Error("becyde answered " + r.status);
  return r.json();
}

export async function run(env, { fetcher } = {}) {
  if (env.BECYDE_API) API = env.BECYDE_API; // tests only: a local copy of becyde
  const k = readKey(env.BECYDE_KEY);
  const to = String(env.SEND_TO || k.to || "").trim();
  if (!/^https:\/\//.test(to)) throw new Error("No webhook link. Set SEND_TO.");
  const kind = kindOf(to);
  let sent = 0, skipped = 0, waiting = 0, doc = null, keys = [k.priv, ...(k.privOld || [])];
  for (let round = 0; round < 20; round++) {
    const res = await api(`forms/${k.id}/replies`, k.token);
    // the owner changed the form's keys: the new ones come sealed to this collector's own key
    if (res.rekey) { try { keys = [(await openFrom(k.me.priv, res.rekey)).priv, ...keys]; } catch {} }
    waiting = res.held?.n || 0;
    if (!res.replies.length) break;
    if (!doc) doc = await openDoc(k.key, (await api("forms/" + k.id, k.token)).blob, [k.pw, k.pwOld].filter(Boolean));
    const head = header(doc);
    for (const r of res.replies) {
      let blob = r.blob, p = null;
      if (blobSealed(blob)) {
        try { blob = (await openBlob(blob)).blob; } catch (e) { if (e.early || !/changed/.test(e.message)) { waiting++; continue; } }
      }
      for (const key of keys) { try { p = await openFrom(key, blob); break; } catch {} }
      if (p) {
        const reply = { at: p.at || r.created_at, answers: p.answers || {}, hidden: p.hidden, pay: p.pay, media: p.media, handle: await checked(p) };
        await post(kind, to, head.cols, row(head, reply), fetcher);
        sent++;
      } else skipped++; // unreadable: wrong keys or changed bytes. Taken off the relay like the app does.
      await api(`forms/${k.id}/ack`, k.token, { ids: [r.id] }); // one at a time, so a crash never sends one twice
    }
  }
  return { sent, skipped, waiting };
}

// a sender's @name counts only when their signature checks out, the same as in the app
async function checked(p) {
  if (!p.handle || !p.sig) return null;
  try {
    const { signPub } = await (await fetch(API + "accounts/" + encodeURIComponent(p.handle))).json();
    return (await verify(signPub, JSON.stringify(p.answers) + "|" + p.at, p.sig)) ? p.handle : null;
  } catch { return null; }
}

// the same columns as becyde's CSV, Google Sheets and app delivery
export function header(doc) {
  const qs = (doc?.blocks || []).filter((b) => !TEXT.has(b.type));
  const hidden = doc?.settings?.hidden || [];
  const pay = !!doc?.settings?.pay?.on;
  return { qs, hidden, pay, cols: ["Sent", "From", ...qs.map((q) => q.title || "Untitled"), ...hidden, ...(pay ? ["Total", "Currency", "Pay code", "Paid"] : [])] };
}
export function row(h, r) {
  const pics = (id) => { const n = ((r.media && r.media[id]) || []).length; return n ? ` [${n === 1 ? "1 picture" : n + " pictures"}]` : ""; };
  return [new Date(r.at).toISOString(), r.handle ? "@" + r.handle : "Anonymous",
    ...h.qs.map((q) => answerText(r.answers[q.id], q.type) + pics(q.id)),
    ...h.hidden.map((n) => (r.hidden && typeof r.hidden[n] === "string" ? r.hidden[n] : "")),
    ...(h.pay ? (r.pay ? [String(r.pay.total), r.pay.cur, r.pay.code, "No"] : ["", "", "", ""]) : [])];
}
export function answerText(v, type) {
  if (v == null || v === "") return "";
  if (v && typeof v === "object" && ("data" in v || "vid" in v) && "name" in v) return v.name || "File";
  if (type === "ranking" && Array.isArray(v)) return v.map((x, i) => `${i + 1}. ${x}`).join("  ");
  if (Array.isArray(v)) return v.join(", ");
  if (typeof v === "object") return Object.entries(v).map(([r, c]) => `${r}: ${c}`).join("; ");
  return String(v);
}

export function kindOf(url) {
  let u; try { u = new URL(url); } catch { return "json"; }
  const host = u.hostname.toLowerCase();
  if (host === "hooks.slack.com") return "slack";
  if ((host === "discord.com" || host === "discordapp.com") && u.pathname.startsWith("/api/webhooks/")) return "discord";
  return "json"; // Zapier, Make, n8n, your own server: one JSON object, one key per column
}
function message(cols, row, bold) {
  return "New reply\n" + cols.map((k, i) => (row[i] ? bold(k) + ": " + String(row[i]).replace(/\s+/g, " ").slice(0, 600) : "")).filter(Boolean).join("\n");
}
function fields(cols, row) {
  const o = {}, seen = {};
  cols.forEach((k, i) => { let key = String(k || "Question").slice(0, 80); if (seen[key]) key += " " + ++seen[key]; else seen[key] = 1; o[key] = row[i] == null ? "" : String(row[i]); });
  return o;
}
async function post(kind, url, cols, row, fetcher = fetch) {
  const body = kind === "slack" ? { text: message(cols, row, (k) => "*" + k + "*") }
    : kind === "discord" ? { content: message(cols, row, (k) => "**" + k + "**").slice(0, 1990) }
    : fields(cols, row);
  for (let tries = 0; ; tries++) {
    const r = await fetcher(url, { method: "POST", headers: { "content-type": "application/json", "user-agent": "becyde-collector" }, body: JSON.stringify(body) });
    if (r.ok) return;
    if (r.status === 429 && tries < 3) { await new Promise((ok) => setTimeout(ok, 1500 * (tries + 1))); continue; }
    throw new Error("Your app answered " + r.status + ". The reply stays on becyde and goes next time.");
  }
}
