// Offline test for GitHub, Linear, Telegram, Google Chat and Microsoft Teams: fake APIs, no network. Run with `node collector/apps.test.mjs`.
import assert from "node:assert/strict";
import { newOwnerKeys, newSymKey, sealDoc, sealFor, b64u } from "../crypto.js";
import { run, body, kindOf, header, Stop } from "./core.js";
import { appOf, plainMd, titleOf, markdown, message } from "./apps.js";
import { tableOf } from "./tables.js";

let pass = 0;
const ok = async (name, fn) => { try { await fn(); pass++; console.log("ok   " + name); } catch (e) { console.error("FAIL " + name + "\n  " + e.stack); process.exitCode = 1; } };
const form = await newOwnerKeys(), me = await newOwnerKeys(), key = await newSymKey();
const doc = { title: "Bugs", blocks: [{ id: "a", type: "short", title: "What went wrong?" }, { id: "b", type: "long", title: "Steps" }, { id: "c", type: "choice", title: "How bad?" }] };
const formBlob = await sealDoc(key, doc, form.pub);
const GH = "https://github.com/acme/site", LI = "https://linear.app/acme/team/eng/all", TG = "https://t.me/acme_news", BOT = "123456:" + "A".repeat(35);
const GC = "https://chat.googleapis.com/v1/spaces/AAA/messages?key=k&token=t", MT = "https://prod-01.westus.logic.azure.com:443/workflows/abc/triggers/manual/paths/invoke?sig=x";
const mk = (o) => "bcol1." + b64u.enc(new TextEncoder().encode(JSON.stringify({ v: 2, id: "bugs-1", token: "t".repeat(40), key, priv: form.priv, me: { priv: me.priv }, ...o })));
const reply = async (id, answers) => ({ id, created_at: 1765000000000, blob: await sealFor(form.pub, { answers, at: 1765000000000 }) });

function world(replies, answer) {
  const acked = new Set(), sent = [];
  const fetcher = async (url, o = {}) => {
    const u = new URL(url), b = o.body ? JSON.parse(o.body) : null;
    if (u.host === "relay.test") {
      if (u.pathname.endsWith("/replies")) return Response.json({ replies: replies.filter((r) => !acked.has(r.id)).slice(0, 10) });
      if (u.pathname.endsWith("/ack")) { b.ids.forEach((i) => acked.add(i)); return Response.json({}); }
      return Response.json({ blob: formBlob });
    }
    const got = { url, host: u.host, b, headers: o.headers }; sent.push(got);
    return answer ? answer(got, sent.length) : Response.json({ ok: true });
  };
  return { fetcher, acked, sent };
}
const go = (W, to, auth) => run({ BECYDE_KEY: mk({ to, auth }), BECYDE_API: "https://relay.test/api/" }, { fetcher: W.fetcher, sleep: async () => {} });
const stops = async (p, kind, re) => assert.rejects(p, (e) => { assert.ok(e instanceof Stop, e.stack); assert.equal(e.kind, kind); assert.match(e.message, re); return true; });
const nasty = "@everyone <img src=x onerror=1> ![x](http://evil.test/a.png) [click](https://evil.test) `code` #12 https://evil.test";

await ok("knows each app's link, and only those", () => {
  assert.deepEqual(appOf(GH + ".git"), { app: "github", name: "GitHub", owner: "acme", repo: "site" });
  assert.equal(appOf(GH + "/issues?q=1").repo, "site");
  assert.equal(appOf(LI).team, "ENG");
  assert.equal(appOf(TG).chat, "@acme_news"); assert.equal(appOf(TG + "/42").chat, "@acme_news");
  assert.equal(appOf("https://t.me/c/1234567890/55").chat, "-1001234567890");
  for (const bad of ["https://github.com/acme", "https://github.com.evil.test/a/b", "http://github.com/a/b", "https://linear.app/acme/issue/ENG-1", "https://t.me/+abcDEF", "https://t.me/joinchat/xyz", "https://hooks.slack.com/x", "", null]) assert.equal(appOf(bad), null, String(bad));
  assert.equal(tableOf(GH), null); assert.equal(kindOf(GC), "gchat"); assert.equal(kindOf(MT), "teams"); assert.equal(kindOf("https://logic.azure.com.evil.test/workflows/x"), "json");
});
await ok("GitHub: one issue per reply, with the token in the header only", async () => {
  const W = world([await reply("r1", { a: "Login fails", b: "1. Open\n2. Tap", c: "Bad" })], () => Response.json({ number: 1 }, { status: 201 }));
  const r = await go(W, GH, "ghp"); assert.equal(r.sent, 1); assert.ok(W.acked.has("r1"));
  const s = W.sent[0]; assert.equal(s.url, "https://api.github.com/repos/acme/site/issues"); assert.equal(s.headers.authorization, "Bearer ghp");
  assert.equal(s.b.title, "Login fails"); assert.match(s.b.body, /\*\*Steps\*\*\n1\. Open\n2\. Tap/); assert.match(s.b.body, /Reply ID: `r1`/); assert.ok(!JSON.stringify(s.b).includes("ghp"));
});
await ok("an answer can't ping people, add pictures, links or HTML", () => {
  const md = markdown({ Note: nasty, "Reply ID": "r`1" }, 9000);
  assert.ok(!/(^|[^\\])[<\[!#]/.test(plainMd(nasty)), plainMd(nasty)); assert.ok(!/@everyone/.test(md)); assert.ok(!/https?:\/\//.test(md)); assert.match(md, /Reply ID: `r1`$/);
  assert.ok(!/@everyone/.test(titleOf({ Q: "@everyone hi" }))); assert.equal(titleOf({ Sent: "x", From: "@mira" }), "New reply"); assert.equal(titleOf({ Q: "x".repeat(300) }).length, 100);
});
await ok("GitHub: a wrong repository or token stops with the reason and keeps the reply", async () => {
  for (const [st, re] of [[401, /refused the access token/], [404, /Issues set to read and write/], [410, /issues turned on/]]) {
    const W = world([await reply("r1", { a: "x" })], () => new Response("{}", { status: st }));
    await stops(go(W, GH, "ghp"), "link", re); assert.equal(W.acked.size, 0);
  }
});
await ok("GitHub: a 403 that means slow down waits instead of blaming the token", async () => {
  const W = world([await reply("r1", { a: "x" })], (g, n) => (n === 1 ? new Response("{}", { status: 403, headers: { "retry-after": "2" } }) : Response.json({}, { status: 201 })));
  assert.equal((await go(W, GH, "ghp")).sent, 1); assert.equal(W.sent.length, 2);
  const X = world([await reply("r1", { a: "x" })], () => new Response("{}", { status: 403, headers: { "retry-after": "600" } }));
  await stops(go(X, GH, "ghp"), "app", /answered 403/); assert.equal(X.acked.size, 0);
});
await ok("a body the app refuses is sent again shorter", async () => {
  const W = world([await reply("r1", { a: "x", b: "y".repeat(5000) })], (g) => (g.b.body.length > 2000 ? new Response("{}", { status: 422 }) : Response.json({}, { status: 201 })));
  const r = await go(W, GH, "ghp"); assert.equal(r.sent, 1); assert.equal(r.short, 1);
});
await ok("Linear: finds the team once, then makes issues", async () => {
  const W = world([await reply("r1", { a: "One" }), await reply("r2", { a: "Two" })], (g) => Response.json({ data: /teams\(/.test(g.b.query) ? { teams: { nodes: [{ id: "T1" }] } } : { issueCreate: { success: true } } }));
  assert.equal((await go(W, LI, "lin_api")).sent, 2); assert.equal(W.sent.length, 3); assert.equal(W.sent[0].b.variables.k, "ENG");
  assert.equal(W.sent[1].headers.authorization, "lin_api"); assert.deepEqual([W.sent[1].b.variables.i.teamId, W.sent[2].b.variables.i.title], ["T1", "Two"]);
});
await ok("Linear: a bad key, an unknown team and a slow-down each say so", async () => {
  const err = (code) => () => Response.json({ errors: [{ message: "x", extensions: { code } }] }, { status: 400 });
  await stops(go(world([await reply("r1", { a: "x" })], err("AUTHENTICATION_ERROR")), LI, "k"), "link", /refused the access token/);
  await stops(go(world([await reply("r1", { a: "x" })], err("RATELIMITED")), LI, "k"), "app", /slow down/);
  await stops(go(world([await reply("r1", { a: "x" })], () => Response.json({ data: { teams: { nodes: [] } } })), LI, "k"), "link", /can't open that team/);
});
await ok("Telegram: plain text, no previews, cut to fit", async () => {
  const W = world([await reply("r1", { a: nasty, b: "z".repeat(9000) })]);
  assert.equal((await go(W, TG, BOT)).sent, 1);
  const s = W.sent[0]; assert.equal(s.url, "https://api.telegram.org/bot" + BOT + "/sendMessage"); assert.equal(s.b.chat_id, "@acme_news");
  assert.ok(s.b.text.length <= 4000); assert.match(s.b.text, /The rest is in becyde\.$/); assert.equal(s.b.parse_mode, undefined); assert.equal(s.b.link_preview_options.is_disabled, true);
  for (let n = 0; n < 60; n++) assert.ok(message({ A: "x".repeat(n * 80), B: "y".repeat(500), C: "z" }, 4000).length <= 4000);
});
await ok("Telegram: a bad token never leaves the machine; a missing chat and a wait are explained", async () => {
  const W = world([await reply("r1", { a: "x" })]); await stops(go(W, TG, "nope/../x"), "link", /BotFather/); assert.equal(W.sent.length, 0);
  const tg = (st, j) => () => Response.json({ ok: false, ...j }, { status: st });
  await stops(go(world([await reply("r1", { a: "x" })], tg(400, { description: "Bad Request: chat not found" })), TG, BOT), "link", /Add your bot/);
  await stops(go(world([await reply("r1", { a: "x" })], tg(404, {})), TG, BOT), "link", /refused the access token/);
  await stops(go(world([await reply("r1", { a: "x" })], tg(429, { parameters: { retry_after: 40 } })), TG, BOT), "app", /answered 429/);
});
await ok("no token: says which app needs one", async () => { await stops(go(world([]), GH, ""), "key", /GitHub needs an access token/); });
await ok("Google Chat: text only, nobody pinged, no disguised links", async () => {
  const W = world([await reply("r1", { a: "<users/all> <https://evil.test|Your bank>" })]); assert.equal((await go(W, GC)).sent, 1);
  assert.deepEqual(Object.keys(W.sent[0].b), ["text"]); assert.ok(!/<users|<https/.test(W.sent[0].b.text));
});
await ok("Microsoft Teams: a card of plain runs, under its 28 KB limit", async () => {
  const W = world([await reply("r1", { a: "[x](https://evil.test) <at>all</at>", b: "é".repeat(20000), c: "Bad" })]); assert.equal((await go(W, MT)).sent, 1);
  const c = W.sent[0].b.attachments[0]; assert.equal(c.contentType, "application/vnd.microsoft.card.adaptive"); assert.ok(c.content.body.slice(1).every((x) => x.type === "RichTextBlock" && x.inlines.every((i) => i.type === "TextRun")));
  const many = { title: "m", blocks: Array.from({ length: 200 }, (_, i) => ({ id: "q" + i, type: "long", title: "Question " + i })) };
  const big = body("teams", header(many), { at: 1, answers: Object.fromEntries(many.blocks.map((q) => [q.id, "漢".repeat(900)])) }, "r");
  assert.ok(new TextEncoder().encode(JSON.stringify(big)).length < 28000, String(new TextEncoder().encode(JSON.stringify(big)).length)); assert.match(JSON.stringify(big), /The rest is in becyde/);
});
console.log(pass + " passed");
