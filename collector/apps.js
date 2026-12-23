// GitHub, Linear and Telegram: each reply becomes an issue or a message, through the app's own API and a token.
// Paste the link of a repository, a Linear team, or a Telegram channel or group instead of a webhook link.
// Anyone can answer a form, so nothing here lets an answer ping people, hide a link or change the layout.
import { Stop, retryAfter, asJson } from "./core.js";

export function appOf(link) {
  let u; try { u = new URL(String(link || "").trim()); } catch { return null; }
  if (u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, ""), p = u.pathname.split("/").filter(Boolean);
  if (host === "github.com" && p.length >= 2 && p.slice(0, 2).every((x) => /^[\w.-]{1,100}$/.test(x))) return { app: "github", name: "GitHub", owner: p[0], repo: p[1].replace(/\.git$/, "") };
  if (host === "linear.app" && p[1] === "team" && /^[A-Za-z0-9]{1,10}$/.test(p[2] || "")) return { app: "linear", name: "Linear", team: p[2].toUpperCase() };
  // t.me/name is public; a private group's or channel's message link is t.me/c/<number>/<message>
  if (host === "t.me" && p[0] === "c" && /^\d{5,15}$/.test(p[1] || "")) return { app: "telegram", name: "Telegram", chat: "-100" + p[1] };
  if (host === "t.me" && /^[A-Za-z]\w{3,31}$/.test(p[0] || "") && p.length <= 2 && !["joinchat", "share", "addstickers"].includes(p[0].toLowerCase())) return { app: "telegram", name: "Telegram", chat: "@" + p[0] };
  return null;
}

const one = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
// Markdown that people will see as they wrote it: no tags, pictures, links or @mentions out of an answer
export const plainMd = (s) => String(s ?? "").replace(/\r/g, "").replace(/[\\`*_~[\]|#!]/g, "\\$&").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/(^|[^\w])@(?=[\w-])/g, "$1@\u200b").replace(/:\/\//g, ":\u200b//").replace(/\n{3,}/g, "\n\n");
const SKIP = new Set(["Sent", "Reply ID"]);
const answers = (fields) => Object.entries(fields).filter(([k, v]) => !SKIP.has(k) && one(v));
export const titleOf = (fields) => { const first = answers(fields).find(([k]) => k !== "From"), t = first ? one(first[1]) : "New reply"; return (t.length > 100 ? t.slice(0, 99) + "…" : t).replace(/@(?=[\w-])/g, "@\u200b"); };
export function markdown(fields, cap) {
  let out = "";
  for (const [k, v] of answers(fields)) { const part = "**" + plainMd(one(k)) + "**\n" + plainMd(v) + "\n\n"; if (out.length + part.length > cap) { out += "The rest is in becyde.\n\n"; break; } out += part; }
  return out + "Reply ID: `" + one(fields["Reply ID"]).replace(/`/g, "") + "`";
}
export function message(fields, cap) {
  let out = "New reply";
  for (const [k, v] of answers(fields)) { const part = "\n\n" + one(k) + "\n" + String(v).trim(); if (out.length + part.length > cap - 30) { const room = cap - 40 - out.length; if (room > 60) out += part.slice(0, room) + "…"; out += "\n\nThe rest is in becyde."; break; } out += part; }
  return out;
}

const FIX = {
  github: "GitHub can't add issues there. The token needs this repository, with Issues set to read and write, and the repository needs issues turned on.",
  linear: "Linear can't open that team. Check the team's link, and that the key belongs to someone on it.",
  telegram: "Telegram can't post there. Add your bot to the channel or group (as an admin in a channel), then try again.",
};
export function appWriter(t, auth, { call, sleep }) {
  let team = null;
  // [status, answer]. Anything that may work later stops the run and keeps the reply waiting.
  const ask = async (url, body, headers = {}) => {
    for (let tries = 0; ; tries++) {
      let r;
      try { r = await call(url, { method: "POST", body: asJson(body), headers: { "content-type": "application/json", "user-agent": "becyde-collector", ...headers } }); }
      catch (e) { if (e instanceof Stop) throw e; throw new Stop(`Couldn't reach ${t.name} (${e.name === "TimeoutError" ? "it took too long" : "network"}). The reply waits on becyde and goes next time.`, "app"); }
      let j = null; try { j = await r.json(); } catch { /* not JSON */ }
      const wait = retryAfter(r) || (Number(j?.parameters?.retry_after) || 0) * 1000, slow = r.status === 429 || (r.status === 403 && (wait || r.headers.get("x-ratelimit-remaining") === "0"));
      if ((slow || r.status === 503) && tries < 2 && (wait || 1500) <= 10000) { await sleep(wait || 1500 * (tries + 1)); continue; }
      if (slow || r.status === 408 || r.status >= 500) throw new Stop(`${t.name} answered ${r.status}. The reply waits on becyde and goes next time.`, "app", wait);
      if (r.status === 401 || (t.app === "telegram" && r.status === 404)) throw new Stop(`${t.name} refused the access token. Make a new one there, then a new collector key in becyde.`, "link");
      if ([403, 404, 410].includes(r.status)) throw new Stop(FIX[t.app], "link");
      return [r.status, j];
    }
  };
  const gql = async (query, variables) => {
    const [, j] = await ask("https://api.linear.app/graphql", { query, variables }, { authorization: auth });
    const code = j?.errors?.[0]?.extensions?.code;
    if (code === "AUTHENTICATION_ERROR") throw new Stop("Linear refused the access token. Make a new one there, then a new collector key in becyde.", "link");
    if (code === "RATELIMITED") throw new Stop("Linear asked to slow down. The reply waits on becyde and goes next time.", "app");
    return j?.errors ? null : j?.data;
  };
  // true when the app took it, false when it refused what was sent (the caller tries a shorter one)
  return async (fields) => {
    if (t.app === "github") {
      const [s] = await ask(`https://api.github.com/repos/${t.owner}/${t.repo}/issues`, { title: titleOf(fields), body: markdown(fields, 60000) },
        { authorization: "Bearer " + auth, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" });
      return s >= 200 && s < 300;
    }
    if (t.app === "linear") {
      if (!team) { const d = await gql("query($k:String!){teams(filter:{key:{eq:$k}}){nodes{id}}}", { k: t.team }); team = d?.teams?.nodes?.[0]?.id; if (!team) throw new Stop(FIX.linear, "link"); }
      const d = await gql("mutation($i:IssueCreateInput!){issueCreate(input:$i){success}}", { i: { teamId: team, title: titleOf(fields), description: markdown(fields, 60000) } });
      return !!d?.issueCreate?.success;
    }
    if (!/^\d+:[\w-]{20,}$/.test(auth)) throw new Stop("That isn't a Telegram bot token. Get one from @BotFather, then make a new collector key in becyde.", "link");
    const [s, j] = await ask(`https://api.telegram.org/bot${auth}/sendMessage`, { chat_id: t.chat, text: message(fields, 4000), link_preview_options: { is_disabled: true } });
    if (s === 400 && /chat not found|not enough rights|kicked/i.test(j?.description || "")) throw new Stop(FIX.telegram, "link");
    return s >= 200 && s < 300;
  };
}
