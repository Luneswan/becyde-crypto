// Offline test for Notion, Airtable and read.mjs: fake APIs, no network. Run with `node collector/tables.test.mjs`.
import assert from "node:assert/strict";
import { newOwnerKeys, newSymKey, sealDoc, sealFor, b64u } from "../crypto.js";
import { run, Stop } from "./core.js";
import { tableOf, notionValue, airValue, pieces, OTHER } from "./tables.js";
import { readReplies, cell } from "../read.mjs";

let pass = 0;
const ok = async (name, fn) => { try { await fn(); pass++; console.log("ok   " + name); } catch (e) { console.error("FAIL " + name + "\n  " + e.stack); process.exitCode = 1; } };
const form = await newOwnerKeys(), me = await newOwnerKeys(), key = await newSymKey();
const doc = { title: "Orders", blocks: [{ id: "a", type: "short", title: "Name" }, { id: "b", type: "number", title: "How many" }, { id: "c", type: "calc", title: "Total" }, { id: "s", type: "sign", title: "Signature" }, { id: "d", type: "choice", title: "Size" }], settings: {} };
const formBlob = await sealDoc(key, doc, form.pub);
const AIR = "https://airtable.com/appAAAAAAAAAAAAAA/tblBBBBBBBBBBBBBB/viwCCCCCCCCCCCCCC?blocks=hide", NOT = "https://www.notion.so/acme/Orders-0123456789abcdef0123456789abcdef?v=ffffffffffffffffffffffffffffffff";
const mk = (o = {}) => "bcol1." + b64u.enc(new TextEncoder().encode(JSON.stringify({ v: 2, id: "orders-1", token: "t".repeat(40), key, priv: form.priv, me: { priv: me.priv }, to: AIR, auth: "tok", ...o })));
const reply = async (id, answers) => ({ id, created_at: 1765000000000, blob: await sealFor(form.pub, { answers, at: 1765000000000 }) });
const full = { a: "Mira", b: "3", c: 79.5, s: { name: "Signed: Mira", type: "image/png", size: 9, data: "x", sign: 1 }, d: "Large, hot" };

function world(replies, { fields = [{ name: "Name", type: "singleLineText" }], props = { Item: { type: "title" } }, status = () => 0 } = {}) {
  const acked = new Set(), rows = [], calls = []; fields = [...fields]; props = { ...props };
  const fetcher = async (url, o = {}) => {
    const u = new URL(url), b = o.body ? JSON.parse(o.body) : null, line = o.method + " " + u.host + u.pathname; calls.push(line);
    const st = status(line, b, calls); if (st) return st instanceof Response ? st : new Response("no", { status: st });
    if (u.host === "relay.test") {
      if (u.pathname.endsWith("/replies")) return Response.json({ replies: replies.filter((r) => !acked.has(r.id)).slice(0, 10) });
      if (u.pathname.endsWith("/ack")) { b.ids.forEach((i) => acked.add(i)); return Response.json({}); }
      return Response.json({ blob: formBlob });
    }
    assert.equal(o.headers.authorization, "Bearer tok");
    if (u.host === "api.airtable.com") {
      if (o.method === "GET") return Response.json({ tables: [{ id: "tblBBBBBBBBBBBBBB", fields }] });
      if (u.pathname.endsWith("/fields")) { assert.ok(!fields.some((f) => f.name.toLowerCase() === b.name.toLowerCase())); fields.push(b); return Response.json(b); }
      for (const k of Object.keys(b.fields)) if (!fields.some((f) => f.name === k)) return new Response("unknown field", { status: 422 });
      rows.push(b.fields); return Response.json({ id: "rec1" });
    }
    assert.equal(o.headers["notion-version"], "2025-09-03");
    if (u.pathname.startsWith("/v1/databases/")) return Response.json({ data_sources: [{ id: "ds1" }] });
    if (u.pathname === "/v1/data_sources/ds1") { if (b) Object.assign(props, b.properties); return Response.json({ properties: props }); }
    for (const k of Object.keys(b.properties)) if (!props[k]) return new Response("unknown", { status: 400 });
    assert.equal(b.parent.data_source_id, "ds1"); rows.push(b.properties); return Response.json({ id: "p" });
  };
  return { fetcher, acked, rows, calls, fields, props };
}
const go = (W, k = {}) => run({ BECYDE_KEY: mk(k), BECYDE_API: "https://relay.test/api/" }, { fetcher: W.fetcher, sleep: async () => {} });

await ok("knows a Notion or Airtable link from a webhook link", () => {
  assert.deepEqual(tableOf(AIR), { app: "airtable", name: "Airtable", base: "appAAAAAAAAAAAAAA", table: "tblBBBBBBBBBBBBBB" });
  assert.equal(tableOf(NOT).db, "0123456789abcdef0123456789abcdef");
  assert.equal(tableOf("https://app.notion.com/p/01234567-89ab-cdef-0123-456789abcdef").db, "0123456789abcdef0123456789abcdef");
  for (const bad of ["https://airtable.com/shrXXXX", "https://airtable.com.evil.test/appAAAAAAAAAAAAAA/tblBBBBBBBBBBBBBB", "http://www.notion.so/0123456789abcdef0123456789abcdef", "https://hooks.zapier.com/hooks/catch/1/x", "x", ""]) assert.equal(tableOf(bad), null, bad);
});
await ok("Airtable: adds the missing columns, then one row per reply", async () => {
  const W = world([await reply("r1", full), await reply("r2", { a: "Jo" })]);
  const r = await go(W);
  assert.equal(r.sent, 2); assert.equal(W.acked.size, 2); assert.equal(W.rows.length, 2);
  assert.equal(W.rows[0].Name, "Mira"); assert.equal(W.rows[0].Total, "79.5"); assert.equal(W.rows[0].Signature, "Signed: Mira"); assert.equal(W.rows[0]["Reply ID"], "r1");
  assert.equal(W.calls.filter((c) => /meta\/bases\/[^/]+\/tables$/.test(c)).length, 1, "columns looked up once a run");
});
await ok("Airtable: columns you already have keep their type; what doesn't fit isn't lost", async () => {
  const W = world([await reply("r1", { ...full, b: "a few" })], { fields: [{ name: "name", type: "singleLineText" }, { name: "How many", type: "number" }, { name: "Total", type: "currency" }, { name: "Size", type: "formula" }] });
  await go(W);
  assert.equal(W.rows[0].name, "Mira"); assert.equal(W.rows[0].Total, 79.5); assert.ok(!("How many" in W.rows[0]));
  assert.match(W.rows[0][OTHER], /How many: a few/); assert.match(W.rows[0][OTHER], /Size: Large, hot/);
});
await ok("Notion: one call adds every column, the title is the first answer", async () => {
  const W = world([await reply("r1", full), await reply("r2", { b: "2" })], {});
  const r = await go(W, { to: NOT });
  assert.equal(r.sent, 2); assert.equal(W.calls.filter((c) => c.startsWith("PATCH")).length, 1);
  assert.equal(W.rows[0].Item.title[0].text.content, "Mira"); assert.equal(W.rows[0].Total.rich_text[0].text.content, "79.5"); assert.equal(W.rows[1].Item.title[0].text.content, "2");
});
await ok("Notion values: each type, and what doesn't fit", () => {
  assert.deepEqual(notionValue("number", "$1,250.50"), { number: 1250.5 }); assert.equal(notionValue("number", "lots"), undefined);
  assert.deepEqual(notionValue("date", "2026-12-23"), { date: { start: "2026-12-23" } }); assert.equal(notionValue("date", "2026-99-23"), undefined);
  assert.deepEqual(notionValue("checkbox", "Yes"), { checkbox: true }); assert.equal(notionValue("select", "a, b"), undefined);
  assert.deepEqual(notionValue("multi_select", "a, b, a"), { multi_select: [{ name: "a" }, { name: "b" }] });
  assert.equal(notionValue("url", "javascript:alert(1)"), undefined); assert.equal(notionValue("people", "x"), undefined);
  assert.equal(airValue("formula", "x"), undefined); assert.equal(airValue("date", "2026-12-23T10:00:00.000Z"), "2026-12-23");
});
await ok("long answers go in pieces, never through the middle of an emoji", () => {
  const s = "a".repeat(1999) + "🙂" + "b".repeat(3000), p = pieces(s);
  assert.equal(p.join(""), s); assert.ok(p.every((x) => x.length <= 2000 && !/[\uD800-\uDBFF]$/.test(x)));
});
await ok("a refused token, a closed database, no token: plain words, nothing acked", async () => {
  for (const [st, re] of [[401, /refused the access token/], [404, /can't open that table/]]) {
    const W = world([await reply("r1", full)], { status: (l) => (/airtable/.test(l) ? st : 0) });
    await assert.rejects(go(W), (e) => e instanceof Stop && e.kind === "link" && re.test(e.message)); assert.equal(W.acked.size, 0);
  }
  const N = world([await reply("r1", full)], { status: (l) => (/notion/.test(l) ? 404 : 0) });
  await assert.rejects(go(N, { to: NOT }), /Connections/);
  await assert.rejects(go(world([]), { auth: "" }), (e) => e.kind === "key" && /access token/.test(e.message));
});
await ok("slow down and down: waits, the reply stays", async () => {
  let n = 0; const W = world([await reply("r1", full)], { status: (l) => (/POST api.airtable.com.*tblB{14}$/.test(l) && n++ < 1 ? new Response("", { status: 429, headers: { "retry-after": "1" } }) : 0) });
  assert.equal((await go(W)).sent, 1);
  const D = world([await reply("r1", full)], { status: (l) => (/airtable/.test(l) ? 503 : 0) });
  await assert.rejects(go(D), (e) => e.kind === "app"); assert.equal(D.acked.size, 0);
});
await ok("60 new columns: carries on in the next run, no row twice", async () => {
  const many = { ...doc, blocks: Array.from({ length: 60 }, (_, i) => ({ id: "q" + i, type: "short", title: "Q " + i })) };
  const blob = await sealDoc(key, many, form.pub), W = world([await reply("r1", Object.fromEntries(many.blocks.map((b, i) => [b.id, "v" + i])))]);
  const f = async (u, o) => (/forms\/orders-1$/.test(u) ? Response.json({ blob }) : W.fetcher(u, o));
  let runs = 0, sent = 0;
  while (!sent && runs++ < 6) { W.calls.length = 0; try { sent = (await run({ BECYDE_KEY: mk(), BECYDE_API: "https://relay.test/api/" }, { fetcher: f, sleep: async () => {} })).sent; } catch (e) { assert.equal(e.kind, "budget"); } assert.ok(W.calls.length <= 41); }
  assert.equal(sent, 1); assert.equal(W.rows.length, 1); assert.equal(W.rows[0]["Q 59"], "v59");
});
await ok("your own code: each reply once, only taken when your code finished", async () => {
  const W = world(await Promise.all(Array.from({ length: 25 }, (_, i) => reply("r" + i, { a: "P" + i }))));
  const got = [], k = mk({ to: "", auth: "" });
  await assert.rejects(readReplies(k, (r) => { if (got.length === 3) throw new Error("disk full"); got.push(r.Name); }, { api: "https://relay.test/api/", fetcher: W.fetcher }), /disk full/);
  assert.equal(W.acked.size, 3);
  const r = await readReplies(k, async (x) => { got.push(x.Name); }, { api: "https://relay.test/api/", fetcher: W.fetcher });
  assert.equal(r.read, 22); assert.equal(new Set(got).size, 25); assert.equal(got.length, 25);
});
await ok("CSV cells can't run as formulas", () => { assert.equal(cell("=1+1"), "'=1+1"); assert.equal(cell("-5"), "-5"); assert.equal(cell('a"b,c'), '"a""b,c"'); });
console.log(`\n${pass} passed`);
