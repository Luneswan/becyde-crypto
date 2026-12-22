// Notion and Airtable: a reply becomes one row in a database you already have. Paste the database's own link as
// the place to send to, plus an access token you made there (kept inside your collector key, or as SEND_KEY).
//
// Columns are matched by name. Missing ones are added as text; ones you already have keep their type, and the
// answer is turned into it (a number, a date, a pick) when it fits. An answer that doesn't fit, or a column that
// can't be written (a formula, say), lands in "Other answers" instead of being dropped.

import { Stop, retryAfter } from "./core.js";

const NOTION = "https://api.notion.com/v1/", NOTION_V = "2025-09-03", AIR = "https://api.airtable.com/v0/";
export const OTHER = "Other answers";

// the database a link points at, or null when it's an ordinary webhook link
export function tableOf(raw) {
  let u; try { u = new URL(String(raw || "").trim()); } catch { return null; }
  if (u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase();
  if (host === "airtable.com" || host === "www.airtable.com") {
    const m = /\/(app[A-Za-z0-9]{14})\/(tbl[A-Za-z0-9]{14})(?:\/|$)/.exec(u.pathname);
    return m ? { app: "airtable", name: "Airtable", base: m[1], table: m[2] } : null;
  }
  if (host === "notion.so" || host === "www.notion.so" || host === "app.notion.com") {
    const last = u.pathname.replace(/\/+$/, "").split("/").pop().replace(/-/g, "");
    const m = /([0-9a-f]{32})$/i.exec(last);
    return m ? { app: "notion", name: "Notion", db: m[1].toLowerCase() } : null;
  }
  return null;
}

const low = (s) => String(s).trim().toLowerCase();
// text in pieces of at most n, never cutting an emoji in half
export function pieces(s, n = 2000, max = 100) {
  const out = [];
  for (let i = 0; i < s.length && out.length < max;) {
    let j = Math.min(s.length, i + n);
    if (j < s.length && /[\uD800-\uDBFF]/.test(s[j - 1])) j--;
    out.push(s.slice(i, j)); i = j;
  }
  return out;
}
const num = (v) => { const s = String(v).replace(/[^\d.,-]/g, "").replace(/,(?=\d{3}(\D|$))/g, "").replace(",", "."); const n = Number(s); return s && Number.isFinite(n) ? n : null; };
const day = (v) => (/^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/.test(v) && Number.isFinite(Date.parse(v)) ? v : null);
const yes = (v) => (/^(yes|true)$/i.test(v) ? true : /^(no|false)$/i.test(v) ? false : null);
const rich = (v) => pieces(v).map((content) => ({ text: { content } }));

// one answer in a column of this type; undefined: it doesn't fit there
export function notionValue(type, v) {
  if (type === "title") return { title: rich(v) };
  if (type === "rich_text") return { rich_text: rich(v) };
  if (type === "number") { const n = num(v); return n == null ? undefined : { number: n }; }
  if (type === "date") { const d = day(v); return d ? { date: { start: d } } : undefined; }
  if (type === "checkbox") { const b = yes(v); return b == null ? undefined : { checkbox: b }; }
  if (type === "select") return v.length <= 100 && !v.includes(",") ? { select: { name: v } } : undefined;
  if (type === "multi_select") { const l = [...new Set(v.split(", "))]; return l.length <= 100 && l.every((x) => x && x.length <= 100 && !x.includes(",")) ? { multi_select: l.map((name) => ({ name })) } : undefined; }
  if (type === "email" && v.length <= 200) return { email: v };
  if (type === "phone_number" && v.length <= 200) return { phone_number: v };
  if (type === "url" && v.length <= 2000 && /^https?:\/\//i.test(v)) return { url: v };
  return undefined;
}
const AIR_TEXT = new Set(["singleLineText", "multilineText", "richText"]);
export function airValue(type, v) {
  if (AIR_TEXT.has(type)) return v.slice(0, 99000);
  if (["number", "currency", "percent", "duration", "rating"].includes(type)) { const n = num(v); return n == null || (type === "rating" && (n < 1 || n > 10)) ? undefined : n; }
  if (type === "date") { const d = day(v); return d ? d.slice(0, 10) : undefined; }
  if (type === "dateTime") return day(v) || undefined;
  if (type === "checkbox") { const b = yes(v); return b == null ? undefined : b; }
  if (type === "email" || type === "phoneNumber") return v.slice(0, 200);
  if (type === "url") return /^https?:\/\//i.test(v) ? v : undefined;
  if (type === "singleSelect") return v.length <= 100 ? v : undefined;
  if (type === "multipleSelects") return v.split(", ");
  return undefined;
}

// a writer for one run: looks at the columns once, adds what's missing, then writes a row per reply
export function tableWriter(t, auth, { call, sleep }) {
  let cols = null, source = null; // low(name) -> { name, type }
  const ask = async (method, url, body) => {
    for (let tries = 0; ; tries++) {
      let r;
      try {
        r = await call(url, { method, body: body ? JSON.stringify(body) : undefined, headers: { authorization: "Bearer " + auth, "content-type": "application/json",
          "user-agent": "becyde-collector", ...(t.app === "notion" ? { "notion-version": NOTION_V } : {}) } });
      } catch (e) { if (e instanceof Stop) throw e; throw new Stop(`Couldn't reach ${t.name} (${e.name === "TimeoutError" ? "it took too long" : "network"}). The reply waits on becyde and goes next time.`, "app"); }
      if (r.ok) { try { return await r.json(); } catch { return {}; } }
      const wait = retryAfter(r);
      r.body?.cancel?.().catch?.(() => {});
      if ((r.status === 429 || r.status === 503) && tries < 2 && (wait || 1500) <= 10000) { await sleep(wait || 1500 * (tries + 1)); continue; }
      if ([408, 409, 429].includes(r.status) || r.status >= 500) throw new Stop(`${t.name} answered ${r.status}. The reply waits on becyde and goes next time.`, "app", wait);
      if (r.status === 401) throw new Stop(`${t.name} refused the access token. Make a new one there, then a new collector key in becyde.`, "link");
      if (r.status === 403 || r.status === 404) throw new Stop(t.app === "notion"
        ? "Notion can't open that database. In Notion, open it, then ⋯ → Connections, and add your connection. It also needs permission to read, update and insert content."
        : "Airtable can't open that table. The token needs this base, with data.records:write, schema.bases:read and schema.bases:write.", "link");
      return null; // refused what was sent (400, 422)
    }
  };
  const look = async () => {
    cols = new Map();
    if (t.app === "airtable") {
      const r = await ask("GET", AIR + `meta/bases/${t.base}/tables`), tb = (r?.tables || []).find((x) => x.id === t.table);
      if (!tb) throw new Stop("Airtable doesn't have that table any more. Make a new collector key with the table's link.", "link");
      for (const f of tb.fields || []) cols.set(low(f.name), { name: f.name, type: f.type });
      return;
    }
    const db = await ask("GET", NOTION + "databases/" + t.db);
    source = db?.data_sources?.[0]?.id;
    if (!source) throw new Stop("That Notion link isn't a database. Open the database as a full page and copy its link.", "link");
    const ds = await ask("GET", NOTION + "data_sources/" + source);
    for (const [name, p] of Object.entries(ds?.properties || {})) cols.set(low(name), { name, type: p.type });
  };
  const ensure = async (names) => {
    const miss = [...new Map(names.filter((n) => !cols.has(low(n))).map((n) => [low(n), n])).values()];
    if (!miss.length) return;
    if (t.app === "airtable") {
      for (const name of miss) if (await ask("POST", AIR + `meta/bases/${t.base}/tables/${t.table}/fields`, { name, type: "multilineText" })) cols.set(low(name), { name, type: "multilineText" });
    } else {
      const r = await ask("PATCH", NOTION + "data_sources/" + source, { properties: Object.fromEntries(miss.map((n) => [n, { type: "rich_text", rich_text: {} }])) });
      if (r) for (const n of miss) cols.set(low(n), { name: n, type: "rich_text" });
    }
  };
  // fields: { column: text }. Returns false when the app refused the row.
  return async function write(fields) {
    if (!cols) await look();
    const entries = Object.entries(fields).map(([k, v]) => [clean(k), String(v ?? "")]).filter(([, v]) => v);
    const extra = [], out = {}, value = t.app === "notion" ? notionValue : airValue;
    await ensure(entries.map(([k]) => k));
    for (const [k, v] of entries) {
      const c = cols.get(low(k)), val = c && value(c.type, v);
      if (val === undefined) extra.push([k, v]); else out[c.name] = val;
    }
    if (extra.length) {
      await ensure([OTHER]);
      const c = cols.get(low(OTHER)), has = fields[OTHER] ? [String(fields[OTHER])] : [];
      const val = c && value(c.type, [...has, ...extra.filter(([k]) => low(k) !== low(OTHER)).map(([k, v]) => k + ": " + v)].join("\n"));
      if (val !== undefined) out[c.name] = val;
    }
    if (t.app === "airtable") return !!(await ask("POST", AIR + `${t.base}/${t.table}`, { fields: out, typecast: true }));
    // Notion shows a row by its title: the first answer, unless a question already fills that column
    const title = [...cols.values()].find((c) => c.type === "title");
    if (title && !out[title.name]) out[title.name] = notionValue("title", ((entries.find(([k]) => !["Sent", "From", "Reply ID"].includes(k)) || [, "New reply"])[1]).replace(/\s+/g, " ").slice(0, 120));
    return !!(await ask("POST", NOTION + "pages", { parent: { type: "data_source_id", data_source_id: source }, properties: out }));
  };
}
// a column name both apps accept
const clean = (k) => String(k).replace(/\s+/g, " ").trim().slice(0, 100) || "Question";
