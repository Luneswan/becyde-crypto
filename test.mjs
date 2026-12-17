// Round-trip and tamper tests for crypto.js and tlock.js.   node test.mjs   (add --online for the drand test)
import * as K from "./crypto.js";
import * as TL from "./tlock.js";

let pass = 0, fail = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log("ok    " + name); } catch (e) { fail++; console.log("FAIL  " + name + "  " + (e?.message || e)); } };
const eq = (a, b) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${JSON.stringify(a)} != ${JSON.stringify(b)}`); };
const throws = async (fn) => { try { await fn(); } catch { return; } throw new Error("should have failed"); };
const flip = (blob, part) => { const p = blob.split("."); const b = K.b64u.dec(p[part]); b[b.length - 1] ^= 1; p[part] = K.b64u.enc(b); return p.join("."); };
const obj = { title: "Bake sale", answers: { q1: "Two brownies", q2: ["Mon", "Tue"] }, n: 3 };

await t("form box: seal then open", async () => { const k = await K.newSymKey(); eq(await K.open(k, await K.seal(k, obj)), obj); });
await t("form box: wrong key fails", async () => { const b = await K.seal(await K.newSymKey(), obj); await throws(() => K.open(K.b64u.enc(K.rand(32)), b)); });
await t("form box: a changed byte fails", async () => { const k = await K.newSymKey(); await throws(async () => K.open(k, flip(await K.seal(k, obj), 1))); });
await t("pictures: bytes round trip", async () => { const k = await K.newSymKey(), b = K.rand(5000); eq([...await K.openBytes(k, await K.sealBytes(k, b))], [...b]); });
await t("replies: only the owner's key opens them", async () => {
  const owner = await K.newOwnerKeys(), other = await K.newOwnerKeys(), blob = await K.sealFor(owner.pub, obj);
  eq(await K.openFrom(owner.priv, blob), obj); await throws(() => K.openFrom(other.priv, blob));
});
await t("replies: a changed byte fails", async () => { const o = await K.newOwnerKeys(); await throws(async () => K.openFrom(o.priv, flip(await K.sealFor(o.pub, obj), 2))); });
await t("replies: two seals of the same reply differ", async () => { const o = await K.newOwnerKeys(); if ((await K.sealFor(o.pub, obj)) === (await K.sealFor(o.pub, obj))) throw new Error("same"); });
await t("password: same password and salt give the same keys; halves differ", async () => {
  const salt = K.b64u.enc(K.rand(16)), a = await K.stretch("correct horse", salt), b = await K.stretch("correct horse", salt), c = await K.stretch("correct horsf", salt);
  eq(a, b); if (a.auth === a.enc || a.enc === c.enc) throw new Error("keys not separate");
});
await t("signatures: verify, and refuse a changed message", async () => {
  const k = await K.newSignKeys(), s = await K.sign(k.priv, "reply 42");
  if (!(await K.verify(k.pub, "reply 42", s))) throw new Error("did not verify"); if (await K.verify(k.pub, "reply 43", s)) throw new Error("verified a changed message");
});
await t("form password: link alone shows only the title", async () => {
  const k = await K.newSymKey(), doc = { title: "Private", blocks: [{ title: "Secret question" }], settings: { access: "password", password: "hunter22" } };
  const blob = await K.sealDoc(k, doc, { x: 1 });
  const outer = await K.open(k, blob); if (!outer.lock || JSON.stringify(outer).includes("Secret question")) throw new Error("questions outside the inner box");
  await throws(() => K.openDoc(k, blob, ["wrong-one"]));
  eq((await K.openDoc(k, blob, ["hunter22"])).blocks, doc.blocks);
});
await t("time lock: header layout and opening time", async () => {
  const at = Date.now() + 3600e3, b = await TL.seal(new TextEncoder().encode("hi"), at);
  if (!TL.isSealed(b)) throw new Error("not marked sealed"); if (TL.opensAt(b) < at || TL.opensAt(b) > at + 3000) throw new Error("wrong round");
});
await t("time lock: refuses to open early", async () => {
  const b = await TL.seal(new TextEncoder().encode("hi"), Date.now() + 3600e3);
  try { await TL.open(b); throw new Error("opened early"); } catch (e) { if (!e.early) throw e; }
});
await t("time lock: forged beacon is refused", async () => {
  const fake = { ok: true, json: async () => ({ round: 1000, signature: "a".repeat(96) }) };
  await throws(() => TL.beacon(1000, { fetcher: async () => fake, relays: ["https://example.invalid"] }));
});
if (process.argv.includes("--online")) {
  await t("time lock: a reply sealed to a past round opens with drand's beacon", async () => {
    const o = await K.newOwnerKeys(), blob = await TL.sealBlob(await K.sealFor(o.pub, obj), Date.now() - 60e3);
    eq(await K.openFrom(o.priv, (await TL.openBlob(blob)).blob), obj);
  });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
