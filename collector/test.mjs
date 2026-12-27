// Offline test: a fake becyde relay and a fake app, no network. Run with `node collector/test.mjs`.
// Each case is a way the real world goes wrong; the collector must never send a reply twice, never lose one,
// and never let one bad reply hold up the rest.
import assert from "node:assert/strict";
import { newOwnerKeys, newSymKey, sealDoc, sealFor, stretch, formSalt, open, b64u } from "../crypto.js";
import { sealBlob } from "../tlock.js";
import { run, readKey, header, row, body, kindOf, retryAfter, pingCode, memoryStore, Stop, LIMITS } from "./core.js";

let pass = 0;
const ok = async (name, fn) => { try { await fn(); pass++; console.log("ok   " + name); } catch (e) { console.error("FAIL " + name + "\n  " + e.stack); process.exitCode = 1; } };

const form = await newOwnerKeys(), me = await newOwnerKeys(), key = await newSymKey();
const doc = { title: "Orders", blocks: [{ id: "h", type: "heading", title: "Hi" }, { id: "a", type: "short", title: "Name" }, { id: "b", type: "checkbox", title: "Toppings" }, { id: "c", type: "short", title: "Name" }], settings: { hidden: ["ref"] } };
let formBlob = await sealDoc(key, doc, form.pub);
const API = "https://relay.test/api/", SLACK = "https://hooks.slack.com/services/X", ZAP = "https://hooks.zapier.com/hooks/catch/1/x", DISCORD = "https://discord.com/api/webhooks/1/x";
const mk = (o = {}) => "bcol1." + b64u.enc(new TextEncoder().encode(JSON.stringify({ v: 2, id: "orders-1", token: "t".repeat(40), key, priv: form.priv, me: { priv: me.priv }, to: SLACK, ...o })));
const env = (o = {}) => ({ BECYDE_KEY: mk(o.key), BECYDE_API: API, ...o.env });
const noWait = async () => {};

// one fake world: the relay (pages of `page`, remembers acks) and the app (answers with `app(i)`)
function world(replies, { page = 2, app = () => 200, relayStatus = 200, ackFails = 0, extra } = {}) {
  const acked = new Set(), posts = [], calls = [];
  let ackFailsLeft = ackFails;
  const fetcher = async (url, o = {}) => {
    const u = new URL(url); calls.push((o.method || "GET") + " " + u.host + u.pathname);
    assert.ok(o.signal, "every request has a time limit");
    if (u.host === "relay.test") {
      assert.equal(o.headers.authorization, "Bearer " + "t".repeat(40));
      if (relayStatus !== 200) return new Response("no", { status: relayStatus });
      if (u.pathname === "/api/forms/orders-1/replies") return Response.json({ replies: replies.filter((r) => !r || !acked.has(r.id)).slice(0, Math.min(page, +u.searchParams.get("n") || 90)), ...(extra || {}) });
      if (u.pathname === "/api/forms/orders-1") return Response.json({ blob: formBlob });
      if (u.pathname === "/api/forms/orders-1/ack") { if (ackFailsLeft-- > 0) return new Response("down", { status: 502 }); JSON.parse(o.body).ids.forEach((i) => acked.add(i)); return Response.json({ ok: true }); }
      if (u.pathname.startsWith("/api/accounts/")) return Response.json({ signPub: null });
      return new Response("?", { status: 404 });
    }
    const status = app(posts.length, o);
    if (status instanceof Response) { posts.push({ url, status: status.status, body: JSON.parse(o.body), headers: o.headers }); return status; }
    posts.push({ url, status, body: JSON.parse(o.body), headers: o.headers });
    return new Response(status < 300 ? "ok" : "no", { status });
  };
  return { fetcher, acked, posts, calls, delivered: () => posts.filter((p) => p.status < 300) };
}
const reply = async (id, answers, extra = {}, pub = form.pub) => ({ id, created_at: 1765000000000, blob: await sealFor(pub, { answers, at: 1765000000000, ...extra }) });
const many = (n, f = (i) => ({ a: "P" + i })) => Promise.all(Array.from({ length: n }, (_, i) => reply("r" + String(i).padStart(3, "0"), f(i))));

// ---------- the key ----------
await ok("reads a collector key; plain words for every bad one", async () => {
  assert.equal(readKey(mk()).id, "orders-1");
  assert.equal(readKey("  " + mk().replace(/(.{40})/g, "$1\n") + " ").id, "orders-1", "pasted with spaces and line breaks");
  assert.throws(() => readKey(""), (e) => e instanceof Stop && e.kind === "key" && /isn't set/.test(e.message));
  assert.throws(() => readKey("hello"), /isn't a collector key/);
  assert.throws(() => readKey(mk().slice(0, 60)), /cut short/);
  assert.throws(() => readKey("bcol1." + b64u.enc(new TextEncoder().encode("{}"))), /incomplete/);
});
await ok("no webhook link: says so, sends nothing", async () => {
  const W = world([await reply("r1", { a: "x" })]);
  await assert.rejects(run(env({ key: { to: "" } }), { fetcher: W.fetcher }), /No webhook link/);
  await assert.rejects(run(env({ key: { to: "http://insecure.example/x" } }), { fetcher: W.fetcher }), /No webhook link/);
  assert.equal(W.posts.length, 0);
});
await ok("SEND_TO overrides the key's link", async () => {
  const W = world([await reply("r1", { a: "x" })]);
  await run(env({ env: { SEND_TO: ZAP } }), { fetcher: W.fetcher });
  assert.equal(W.posts[0].url, ZAP);
});
await ok("ping code: same token, same code; 22 url-safe characters", async () => {
  const a = await pingCode("t".repeat(40)), b = await pingCode("t".repeat(40)), c = await pingCode("u".repeat(40));
  assert.equal(a, b); assert.notEqual(a, c); assert.match(a, /^[\w-]{22}$/);
});

// ---------- columns and formats ----------
await ok("columns match the app's table; duplicate titles numbered", () => {
  const h = header(doc);
  assert.deepEqual(h.cols, ["Sent", "From", "Name", "Toppings", "Name", "ref"]);
  assert.deepEqual(row(h, { at: 0, answers: { a: "Sam", b: ["Ham", "Olives"] }, hidden: { ref: "ig" } }).slice(1), ["Anonymous", "Sam", "Ham, Olives", "", "ig"]);
  const j = body("json", h, { at: 1765000000000, answers: { a: "Sam", c: "Lee" } }, "r1");
  assert.deepEqual(Object.keys(j), ["Sent", "From", "Name", "Toppings", "Name 2", "ref", "Reply ID"]);
});
await ok("picks the format per link (Slack, Discord and its mirrors, everything else JSON)", () => {
  assert.equal(kindOf(SLACK), "slack"); assert.equal(kindOf(DISCORD), "discord");
  assert.equal(kindOf("https://ptb.discord.com/api/webhooks/1/x"), "discord"); assert.equal(kindOf("https://discordapp.com/api/webhooks/1/x"), "discord");
  assert.equal(kindOf("https://discord.com/not-a-hook"), "json"); assert.equal(kindOf(ZAP), "json"); assert.equal(kindOf("junk"), "json");
});
await ok("a reply can't ping @everyone or a Slack channel, or hide a link", () => {
  const h = header(doc), r = { at: 1, answers: { a: "@everyone <!channel> <https://evil.test|click> & co" } };
  const sl = body("slack", h, r, "r1").text, dc = body("discord", h, r, "r1");
  assert.ok(!sl.includes("<!channel>") && !sl.includes("<https") && sl.includes("&lt;!channel&gt;") && sl.includes("&amp; co"));
  assert.deepEqual(dc.allowed_mentions, { parse: [] });
});
await ok("Discord stays under 2,000 characters, Slack under 4,000, and says the rest is in becyde", () => {
  const blocks = Array.from({ length: 40 }, (_, i) => ({ id: "q" + i, type: "long", title: "Question " + i }));
  const h = header({ blocks }), answers = Object.fromEntries(blocks.map((b) => [b.id, "word ".repeat(300)]));
  const d = body("discord", h, { at: 1, answers }, "r1").content, s = body("slack", h, { at: 1, answers }, "r1").text;
  assert.ok(d.length <= 2000 && /the rest is in becyde$/.test(d), "discord " + d.length);
  assert.ok(s.length <= 4000 && /the rest is in becyde$/.test(s), "slack " + s.length);
});
await ok("answers to deleted questions are kept, as Other answers", () => {
  const j = body("json", header(doc), { at: 1, answers: { a: "Sam", gone: "kept" } }, "r1");
  assert.equal(j["Other answers"], "kept");
});
await ok("Retry-After in seconds or as a date; nonsense ignored", () => {
  assert.equal(retryAfter(new Response("", { headers: { "retry-after": "3" } })), 3000);
  assert.ok(Math.abs(retryAfter(new Response("", { headers: { "retry-after": new Date(Date.now() + 60000).toUTCString() } })) - 60000) < 2000);
  assert.equal(retryAfter(new Response("", { headers: { "retry-after": "soon" } })), 0);
  assert.equal(retryAfter(new Response("", { headers: { "retry-after": "999999" } })), 3600000);
});

// ---------- the main loop ----------
await ok("sends every waiting reply once, in order, acks each", async () => {
  const W = world([await reply("r1", { a: "Sam", b: ["Ham"] }), await reply("r2", { a: "Lee" }), await reply("r3", { a: "Kim" })]);
  const out = await run(env(), { fetcher: W.fetcher });
  assert.equal(out.sent, 3); assert.deepEqual([...W.acked], ["r1", "r2", "r3"]);
  assert.match(W.posts[0].body.text, /^New reply\n\*Sent\*: .+\n\*From\*: Anonymous\n\*Name\*: Sam\n\*Toppings\*: Ham$/);
  assert.equal(W.posts[0].headers["idempotency-key"], "r1");
  assert.equal((await run(env(), { fetcher: W.fetcher })).sent, 0); assert.equal(W.posts.length, 3);
});
await ok("asks the relay for small pages", async () => {
  const W = world([await reply("r1", { a: "x" })]);
  let asked = "";
  await run(env(), { fetcher: (u, o) => { if (/replies/.test(u)) asked = new URL(u).search; return W.fetcher(u, o); } });
  assert.equal(asked, "?n=" + LIMITS.page);
});
await ok("a burst of 35: stays inside the free plan (≤ 40 requests, ≤ 10 replies a run), all go out, none twice", async () => {
  const W = world(await many(35), { page: 10 });
  const store = memoryStore();
  let runs = 0, more = true;
  while (more && runs < 10) {
    const before = W.calls.length; const out = await run(env(), { fetcher: W.fetcher, store }); runs++; more = out.more;
    assert.ok(W.calls.length - before <= LIMITS.requests, "requests " + (W.calls.length - before)); assert.ok(out.sent <= LIMITS.replies);
  }
  assert.equal(W.acked.size, 35); assert.equal(W.delivered().length, 35);
  assert.equal(new Set(W.delivered().map((p) => p.headers["idempotency-key"])).size, 35);
  assert.ok(runs <= 5, "runs " + runs);
});
await ok("ack fails after the post: next run only acks, never posts twice", async () => {
  const W = world([await reply("r1", { a: "x" }), await reply("r2", { a: "y" })], { ackFails: 1 });
  const store = memoryStore();
  await assert.rejects(run(env(), { fetcher: W.fetcher, store }), (e) => e.kind === "relay");
  assert.equal(W.posts.length, 1); assert.equal(W.acked.size, 0);
  const out = await run(env(), { fetcher: W.fetcher, store });
  assert.equal(W.posts.length, 2, "r1 not posted again"); assert.equal(out.sent, 1); assert.equal(W.acked.size, 2);
});
await ok("app down (500): nothing acked, the reply waits; a later run sends it", async () => {
  let down = true;
  const W = world([await reply("r1", { a: "x" })], { app: () => (down ? 500 : 200) });
  await assert.rejects(run(env(), { fetcher: W.fetcher }), (e) => e.kind === "app" && /answered 500/.test(e.message));
  assert.equal(W.acked.size, 0);
  down = false;
  assert.equal((await run(env(), { fetcher: W.fetcher })).sent, 1); assert.ok(W.acked.has("r1"));
});
await ok("app slow to answer (timeout): treated like down, nothing lost", async () => {
  const W = world([await reply("r1", { a: "x" })]);
  const hang = async (url, o) => (new URL(url).host === "relay.test" ? W.fetcher(url, o) : Promise.reject(Object.assign(new Error("timed out"), { name: "TimeoutError" })));
  await assert.rejects(run(env(), { fetcher: hang }), /took too long/);
  assert.equal(W.acked.size, 0);
});
await ok("429 with a short Retry-After: waits and retries in the same run", async () => {
  const waits = [];
  const W = world([await reply("r1", { a: "x" })], { app: (i) => (i === 0 ? new Response("slow", { status: 429, headers: { "retry-after": "2" } }) : 200) });
  const out = await run(env(), { fetcher: W.fetcher, sleep: async (ms) => waits.push(ms) });
  assert.equal(out.sent, 1); assert.deepEqual(waits, [2000]);
});
await ok("429 with a long Retry-After: stops and says when to try again", async () => {
  const W = world([await reply("r1", { a: "x" })], { app: () => new Response("slow", { status: 429, headers: { "retry-after": "120" } }) });
  await assert.rejects(run(env(), { fetcher: W.fetcher, sleep: noWait }), (e) => e.kind === "app" && e.wait === 120000);
  assert.equal(W.acked.size, 0);
});
await ok("app's link deleted (404): stops, says so, keeps the reply", async () => {
  const W = world([await reply("r1", { a: "x" })], { app: () => 404 });
  await assert.rejects(run(env(), { fetcher: W.fetcher }), (e) => e.kind === "link" && /stopped working/.test(e.message));
  assert.equal(W.acked.size, 0);
});
await ok("app refuses this one reply's body (400): sends it shorter, then as a note, never stuck", async () => {
  const W = world([await reply("r1", { a: "x".repeat(5000) }), await reply("r2", { a: "y" })], { app: (i, o) => (JSON.parse(o.body).text.length > 300 ? 400 : 200) });
  const out = await run(env(), { fetcher: W.fetcher });
  assert.equal(out.sent, 2); assert.equal(out.short, 1);
  const W2 = world([await reply("r1", { a: "x" })], { app: (i, o) => (/couldn't be sent here in full/.test(JSON.parse(o.body).text) ? 200 : 400) });
  assert.equal((await run(env(), { fetcher: W2.fetcher })).sent, 1);
  assert.match(W2.delivered()[0].body.text, /becyde\.com\/r\/orders-1/);
});
await ok("app refuses everything, even the note: stops, nothing acked", async () => {
  const W = world([await reply("r1", { a: "x" })], { app: () => 422 });
  await assert.rejects(run(env(), { fetcher: W.fetcher }), (e) => e.kind === "link");
  assert.equal(W.acked.size, 0);
});
await ok("a reply it can't open is taken off, never sent", async () => {
  const other = await newOwnerKeys();
  const W = world([await reply("bad", { a: "secret-x" }, {}, other.pub), await reply("r2", { a: "y" })]);
  const out = await run(env(), { fetcher: W.fetcher });
  assert.equal(out.skipped, 1); assert.equal(out.sent, 1); assert.ok(W.acked.has("bad"));
  assert.ok(!JSON.stringify(W.posts).includes("secret-x"));
});
await ok("hostile replies (wrong shapes, junk dates, huge, nested, __proto__) never crash or block", async () => {
  const W = world([
    await reply("h1", "not an object"), await reply("h2", JSON.parse('{"__proto__":{"x":1},"a":{"deep":[[["z"]]]},"b":42}'), { at: "yesterday" }),
    await reply("h3", { a: "x".repeat(200000) }, { at: 1e20, media: { a: "nope" }, hidden: [1], pay: "free" }),
    await reply("h7", { a: JSON.parse("[".repeat(3000) + "]".repeat(3000)) }),
    { id: "h4", created_at: 1, blob: 12345 }, { id: "h5", created_at: 1, blob: "a.b.c" }, { id: "h6", blob: "tl1.x.y.zz" }, { id: 7 }, null,
  ], { page: 10 });
  const out = await run(env(), { fetcher: W.fetcher, sleep: noWait });
  assert.equal(out.sent + out.skipped + out.waiting, 7, JSON.stringify(out));
  for (const p of W.posts) assert.ok(p.body.text.length < 4000);
});
await ok("a reply that keeps failing is sent as a note after 3 tries, so the rest go on", async () => {
  const W = world([await reply("r1", { a: "boom-me" }), await reply("r2", { a: "y" })]);
  const store = memoryStore();
  // an answer from the app this code doesn't expect, for this one reply only
  const broken = async (url, o) => (url === SLACK && (o.body || "").includes("boom-me") ? { get ok() { throw new TypeError("boom"); }, status: 200, headers: new Headers(), body: null } : W.fetcher(url, o));
  for (let i = 0; i < 3; i++) await assert.rejects(run(env(), { fetcher: broken, store }), (e) => e.kind === "bug" || e.kind === "app");
  const out = await run(env(), { fetcher: broken, store });
  assert.equal(W.acked.size, 2, JSON.stringify(out)); assert.equal(out.short, 1);
  assert.ok(W.delivered().some((p) => /open becyde to read it/.test(p.body.text)));
});
// a real time-locked reply, opened an hour ago; drand (the time-lock service) is faked as down
const lockedReply = async (id, answers) => ({ id, created_at: 1, blob: await sealBlob(await sealFor(form.pub, { answers, at: 1765000000000 }), Date.now() - 3600e3) });
const drandDown = (W) => async (url, o) => (/drand/.test(url) ? new Response("down", { status: 503 }) : W.fetcher(url, o));
await ok("time-locked replies: one a run (the slow kind), drand down means wait, not lose; the others still go", async () => {
  const W = world([await lockedReply("s1", { a: "x" }), await lockedReply("s2", { a: "y" }), await reply("n1", { a: "plain" })], { page: 10 });
  const store = memoryStore();
  for (let i = 0; i < 5; i++) {
    const out = await run(env(), { fetcher: drandDown(W), store });
    assert.equal(W.acked.has("s1") || W.acked.has("s2"), false, "never given up while drand is down");
    assert.ok(out.waiting >= 1 && out.more && /drand/.test(out.warn), JSON.stringify(out));
  }
  assert.ok(W.acked.has("n1"), "the plain reply behind them went out");
  assert.ok(W.calls.filter((c) => /drand/.test(c)).length <= 5 * 4, "one time lock a run, four relays at most");
});
await ok("a time-locked reply whose runs keep getting cut off: after 3 it goes as a note, never blocks", async () => {
  const W = world([await lockedReply("s9", { a: "x" })]);
  const store = memoryStore();
  for (let i = 0; i < 3; i++) store.tried("s9"); // three runs killed mid-maths: counted, never taken back
  const out = await run(env(), { fetcher: drandDown(W), store });
  assert.equal(out.sent, 1); assert.ok(W.acked.has("s9")); assert.match(W.delivered()[0].body.text, /open becyde to read it/);
});
if (process.argv.includes("--online")) await ok("online: a real time-locked reply opens with drand's real beacon and goes out", async () => {
  const W = world([await lockedReply("live1", { a: "Opened" })]);
  const out = await run(env(), { fetcher: (u, o) => (/drand/.test(u) ? fetch(u, o) : W.fetcher(u, o)) });
  assert.equal(out.sent, 1); assert.match(W.posts[0].body.text, /Opened/);
});
await ok("new keys from the owner open newer replies", async () => {
  const next = await newOwnerKeys();
  const box = await sealFor(me.pub, { priv: next.priv, pub: next.pub });
  const W = world([await reply("n1", { a: "New" }, {}, next.pub)], { extra: { rekey: box } });
  const out = await run(env(), { fetcher: W.fetcher });
  assert.equal(out.sent, 1); assert.match(W.posts[0].body.text, /New/);
});
await ok("removed from the form (401) or form deleted (404): a plain message, nothing sent", async () => {
  for (const status of [401, 404]) {
    const W = world([], { relayStatus: status });
    await assert.rejects(run(env(), { fetcher: W.fetcher }), (e) => e.kind === "gone" && /Make a new collector key/.test(e.message));
  }
});
await ok("becyde busy (429) or down (503): stops and tries again later", async () => {
  await assert.rejects(run(env(), { fetcher: world([], { relayStatus: 429 }).fetcher }), (e) => e.kind === "relay" && e.wait >= 60000);
  await assert.rejects(run(env(), { fetcher: world([], { relayStatus: 503 }).fetcher }), (e) => e.kind === "relay");
});

// ---------- password forms ----------
await ok("a password form opens with the stretched key in the collector key (no 600k rounds), names are right", async () => {
  const pdoc = { ...doc, settings: { ...doc.settings, access: "password", password: "hunter22" } };
  formBlob = await sealDoc(key, pdoc, form.pub);
  const salt = await formSalt(key), k = (await stretch("hunter22", salt)).enc;
  const W = world([await reply("p1", { a: "Sam" })]);
  const t0 = performance.now();
  const out = await run(env({ key: { pws: [{ s: salt, k }] } }), { fetcher: W.fetcher });
  assert.ok(performance.now() - t0 < 200, "fast: " + (performance.now() - t0));
  assert.equal(out.sent, 1); assert.match(W.posts[0].body.text, /\*Name\*: Sam/); assert.equal(out.warn, null);
});
await ok("the form's password changed: sends with the last known names and says so", async () => {
  const store = memoryStore(); store.saveHead(header(doc));
  const W = world([await reply("p2", { a: "Lee" })]);
  const out = await run(env(), { fetcher: W.fetcher, store }); // no stretched key for this password
  assert.equal(out.sent, 1); assert.match(W.posts[0].body.text, /\*Name\*: Lee/); assert.match(out.warn, /password or link change/);
  const W2 = world([await reply("p3", { a: "Kim" })]);
  const out2 = await run(env(), { fetcher: W2.fetcher }); // and no names known at all: answers still go, under Other answers
  assert.equal(out2.sent, 1); assert.match(W2.posts[0].body.text, /Other answers\*: Kim/);
  formBlob = await sealDoc(key, doc, form.pub);
});
await ok("the salt is the same on every save, so a stretched key keeps working after edits", async () => {
  const p = { ...doc, settings: { access: "password", password: "hunter22" } };
  const s1 = (await open(key, await sealDoc(key, p, form.pub))).salt, s2 = (await open(key, await sealDoc(key, { ...p, title: "Edited" }, form.pub))).salt;
  assert.equal(s1, s2); assert.equal(s1, await formSalt(key));
  assert.notEqual(await formSalt(key), await formSalt(await newSymKey()), "different forms, different salts");
});
await ok("an order reads as amounts, and the role from an Apply button is passed on", async () => {
  const { row, others, answerText } = await import("./core.js");
  assert.equal(answerText({ "Morning cup": 2, Bowl: 1 }, "items"), "2 \u00d7 Morning cup, 1 \u00d7 Bowl");
  assert.equal(answerText({ Mon: "Yes" }, "matrix"), "Mon: Yes");
  const h = header({ blocks: [{ id: "item", type: "items", title: "What" }] }), r = { answers: { item: { Cup: 3 } }, hidden: { role: "Barista", item: "Cup", other: "x" } };
  assert.equal(row(h, r)[2], "3 \u00d7 Cup"); assert.equal(others(h, r), "Role: Barista");
  assert.equal(others(header({ blocks: [], settings: { hidden: ["role"] } }), { hidden: { role: "Barista" } }), "");
});

console.log(`\n${pass} passed`);
