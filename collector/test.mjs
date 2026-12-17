// Offline test: a fake becyde relay and a fake webhook. Run with `node test.mjs`.
import assert from "node:assert/strict";
import { newOwnerKeys, newSymKey, sealDoc, sealFor, b64u } from "../crypto.js";
import { run, readKey, header, row, kindOf } from "./worker.js";

let pass = 0;
const ok = (name, fn) => Promise.resolve().then(fn).then(() => { pass++; console.log("ok   " + name); }, (e) => { console.error("FAIL " + name + "\n  " + e.stack); process.exitCode = 1; });

const form = await newOwnerKeys(), me = await newOwnerKeys(), key = await newSymKey();
const doc = { title: "Orders", blocks: [{ id: "h", type: "heading", title: "Hi" }, { id: "a", type: "short", title: "Name" }, { id: "b", type: "checkbox", title: "Toppings" }, { id: "c", type: "short", title: "Name" }], settings: { hidden: ["ref"] } };
const formBlob = await sealDoc(key, doc, form.pub);
const mk = (o = {}) => "bcol1." + b64u.enc(new TextEncoder().encode(JSON.stringify({ v: 1, id: "orders-1", token: "t".repeat(40), key, priv: form.priv, me: { priv: me.priv }, to: "https://hooks.slack.com/services/X", ...o })));

// the relay: returns what this collector hasn't acked yet, in batches of 2
function relay(replies, { status = 200 } = {}) {
  const acked = new Set(), calls = [];
  const fetch = async (url, o = {}) => {
    const u = new URL(url); calls.push(o.method + " " + u.pathname);
    assert.equal(o.headers.authorization, "Bearer " + "t".repeat(40));
    if (status !== 200) return new Response("no", { status });
    if (u.pathname === "/api/forms/orders-1/replies") return Response.json({ replies: replies.filter((r) => !acked.has(r.id)).slice(0, 2) });
    if (u.pathname === "/api/forms/orders-1") return Response.json({ blob: formBlob });
    if (u.pathname === "/api/forms/orders-1/ack") { JSON.parse(o.body).ids.forEach((i) => acked.add(i)); return Response.json({ ok: true }); }
    return new Response("?", { status: 404 });
  };
  return { fetch, acked, calls };
}
const reply = async (id, answers, extra = {}) => ({ id, created_at: 1765000000000, blob: await sealFor(form.pub, { answers, at: 1765000000000, ...extra }) });

await ok("reads a collector key, refuses junk", () => {
  assert.equal(readKey(mk()).id, "orders-1");
  assert.throws(() => readKey("hello"), /isn't a collector key/);
  assert.throws(() => readKey("bcol1." + b64u.enc(new TextEncoder().encode("{}"))), /incomplete/);
});

await ok("columns match the app's table, duplicate titles numbered later", () => {
  const h = header(doc);
  assert.deepEqual(h.cols, ["Sent", "From", "Name", "Toppings", "Name", "ref"]);
  assert.deepEqual(row(h, { at: 0, answers: { a: "Sam", b: ["Ham", "Olives"] }, hidden: { ref: "ig" } }).slice(1), ["Anonymous", "Sam", "Ham, Olives", "", "ig"]);
});

await ok("picks the right format per link", () => {
  assert.equal(kindOf("https://hooks.slack.com/services/a"), "slack");
  assert.equal(kindOf("https://discord.com/api/webhooks/1/x"), "discord");
  assert.equal(kindOf("https://hooks.zapier.com/hooks/catch/1/x"), "json");
});

await ok("sends every waiting reply once, acks each, opens with the right key", async () => {
  const rs = [await reply("r1", { a: "Sam", b: ["Ham"] }), await reply("r2", { a: "Lee" }), await reply("r3", { a: "Kim" })];
  const R = relay(rs), sent = [];
  globalThis.fetch = R.fetch;
  const hook = async (url, o) => { sent.push(JSON.parse(o.body)); return new Response("ok"); };
  const out = await run({ BECYDE_KEY: mk(), BECYDE_API: "https://relay.test/api/" }, { fetcher: hook });
  assert.deepEqual(out, { sent: 3, skipped: 0, waiting: 0 });
  assert.deepEqual([...R.acked], ["r1", "r2", "r3"]);
  assert.match(sent[0].text, /^New reply\n\*Sent\*: .+\n\*From\*: Anonymous\n\*Name\*: Sam\n\*Toppings\*: Ham$/);
  // a second run finds nothing new
  const again = await run({ BECYDE_KEY: mk(), BECYDE_API: "https://relay.test/api/" }, { fetcher: hook });
  assert.equal(again.sent, 0); assert.equal(sent.length, 3);
});

await ok("app down: nothing acked, the reply waits for next time", async () => {
  const R = relay([await reply("r1", { a: "Sam" })]);
  globalThis.fetch = R.fetch;
  await assert.rejects(run({ BECYDE_KEY: mk(), BECYDE_API: "https://relay.test/api/" }, { fetcher: async () => new Response("x", { status: 500 }) }), /answered 500/);
  assert.equal(R.acked.size, 0);
});

await ok("a reply it can't open is skipped and taken off, never sent", async () => {
  const other = await newOwnerKeys();
  const R = relay([{ id: "bad", created_at: 1, blob: await sealFor(other.pub, { answers: { a: "x" } }) }]), sent = [];
  globalThis.fetch = R.fetch;
  const out = await run({ BECYDE_KEY: mk(), BECYDE_API: "https://relay.test/api/" }, { fetcher: async (u, o) => { sent.push(o); return new Response("ok"); } });
  assert.deepEqual(out, { sent: 0, skipped: 1, waiting: 0 }); assert.equal(sent.length, 0); assert.ok(R.acked.has("bad"));
});

await ok("new keys from the owner open newer replies", async () => {
  const next = await newOwnerKeys();
  const rs = [{ id: "n1", created_at: 1, blob: await sealFor(next.pub, { answers: { a: "New" }, at: 1 }) }];
  const R = relay(rs);
  const box = await sealFor(me.pub, { priv: next.priv, pub: next.pub });
  globalThis.fetch = async (url, o) => { const r = await R.fetch(url, o); if (new URL(url).pathname.endsWith("/replies")) { const j = await r.json(); return Response.json({ ...j, rekey: box }); } return r; };
  const sent = [];
  const out = await run({ BECYDE_KEY: mk(), BECYDE_API: "https://relay.test/api/" }, { fetcher: async (u, o) => { sent.push(JSON.parse(o.body)); return new Response("ok"); } });
  assert.equal(out.sent, 1); assert.match(sent[0].text, /New/);
});

await ok("removed from the form: a plain message, nothing sent", async () => {
  globalThis.fetch = relay([], { status: 401 }).fetch;
  await assert.rejects(run({ BECYDE_KEY: mk(), BECYDE_API: "https://relay.test/api/" }), /refused this collector/);
});

console.log(`\n${pass} passed`);
