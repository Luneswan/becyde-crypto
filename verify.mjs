// Checks that becyde.com runs exactly the code in this repo.
//
//   npm install && npm run verify
//
// 1. Downloads https://becyde.com/transparency.json, the signed list of every file the site serves.
// 2. Checks its signature against the public key in transparency-key.js (the same key shown on /security).
// 3. Builds each file in this repo the way the site does (esbuild, same version and settings, then the release tag
//    on import paths; vendor/ is served as is) and checks its SHA-256 against the signed list.
// 4. Downloads the copy the site is serving right now and checks that too.
import fs from "node:fs";
import { createHash, webcrypto } from "node:crypto";
import { posix } from "node:path";
import { transformSync } from "esbuild";
import { PUB } from "./transparency-key.js";

const SITE = process.argv[2] || "https://becyde.com";
const FILES = ["crypto.js", "tlock.js", "vendor/bls.js", "transparency-key.js"];
// tools/build.mjs on becyde: what the site's build does to a .js file
const TARGET = ["es2017", "chrome64", "safari12", "firefox78", "edge79"];
const minify = (rel, text) => rel.startsWith("vendor/") ? text
  : transformSync(text, { loader: "js", format: "esm", target: TARGET, minify: true, legalComments: "none", supported: { "dynamic-import": true, destructuring: true } }).code;
// then every quoted path to another served file gets "?v=<release>", so a release's files never mix with another's
// ("/name" also moves under /b/<release>/)
const tag = (rel, text, list) => rel.startsWith("vendor/") ? text : text.replace(/(["'`])(\.{0,2}\/[\w./-]+\.(?:js|json|css))\1/g, (m, q, ref) => {
  const abs = ref.startsWith("/") ? ref.slice(1) : posix.normalize(posix.join(posix.dirname(rel), ref));
  if (!list.files[abs] || abs === "index.html") return m;
  return q + (ref.startsWith("/") && abs !== "sw.js" ? "/b/" + list.v + ref : ref) + "?v=" + list.v + q;
});
const build = (rel, text, list) => tag(rel, minify(rel, text), list);
const hash = (buf) => createHash("sha256").update(buf).digest("base64url");
const b64d = (s) => Buffer.from(s, "base64url");

let bad = 0;
const say = (ok, what, more = "") => { if (!ok) bad++; console.log((ok ? "ok    " : "FAIL  ") + what + (more ? "  " + more : "")); };

const j = await (await fetch(SITE + "/transparency.json", { cache: "no-store" })).json();
const key = await webcrypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: PUB.x, y: PUB.y, ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
const signed = !!j.sig && await webcrypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, b64d(j.sig), new TextEncoder().encode(j.m));
say(signed, "signature on transparency.json");
const list = JSON.parse(j.m);
console.log(`      release ${list.v}, built ${list.built}`);

for (const rel of FILES) {
  const want = list.files[rel];
  if (!want) { say(false, rel, "not in the signed list"); continue; }
  say(hash(build(rel, fs.readFileSync(new URL(rel, import.meta.url), "utf8"), list)) === want, rel + " built from this repo matches the signed list");
  const live = await fetch(`${SITE}/b/${list.v}/${rel}?v=${list.v}`, { cache: "no-store" });
  say(live.ok && hash(Buffer.from(await live.arrayBuffer())) === want, rel + " served by the site matches the signed list");
}
console.log(bad ? `\n${bad} check(s) failed.` : "\nEverything matches.");
process.exit(bad ? 1 : 0);
