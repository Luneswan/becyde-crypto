// Sealed until a date. A reply is locked so that nobody, the form's owner and becyde included, can open it before
// a set time. The lock uses drand, a public randomness service run by many independent groups: every 3 seconds
// they jointly sign the next round number, and nobody can make a signature for a future round early. A reply is
// encrypted to the identity "round R" (identity-based encryption on BLS12-381), so it opens only with drand's
// signature for round R, which appears at the closing time.
//
// The layout of the locked key matches tlock (drand's own tool, quicknet chain), byte for byte: U ‖ V ‖ W. Unlike
// tlock, the beacon's signature is checked here against drand's public key before it is used, and the payload is
// AES-GCM from WebCrypto. The curve maths is @noble/curves (audited), bundled unchanged in vendor/bls.js.
// Needs BigInt (Safari 14+, Chrome 67+): canSeal() says so first.

// quicknet: the drand chain tlock uses. Pinned here, never taken from the network.
export const CHAIN = {
  hash: "52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971",
  pk: "83cf0f2896adee7eb8b5f01fcad3912212c437e0073e911fb90022d3e760183c8c4b450b6a0a6c3ac6a5776a2d1064510d1fec758c921cc22b0e17e63aaf4bcb5ed66304de9cf809bd274ca73bab4af5a6e9c76a4bc09e76eae8991ef5ece45a",
  genesis: 1692803367, period: 3,
};
// where beacons come from: any one will do, the signature is checked either way
export const RELAYS = ["https://api.drand.sh", "https://drand.cloudflare.com", "https://api2.drand.sh", "https://api3.drand.sh"];
const DST = "BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_";
const MAGIC = [0x62, 0x63, 0x74, 0x31]; // "bct1"
const HEAD = 4 + 8 + 96 + 32 + 32; // magic, round, U, V, W

export const canSeal = () => typeof BigInt === "function" && !!(globalThis.crypto && crypto.subtle);
let lib = null;
const load = () => (lib ||= import("./vendor/bls.js"));

// the first round whose beacon appears at or after `ms`, and when a round's beacon appears
export const roundFor = (ms) => Math.max(1, Math.ceil((ms / 1000 - CHAIN.genesis) / CHAIN.period) + 1);
export const roundTime = (r) => (CHAIN.genesis + (r - 1) * CHAIN.period) * 1000;

const enc = new TextEncoder();
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s) => { if (!/^([0-9a-f]{2})*$/i.test(s)) throw new Error("bad hex"); const o = new Uint8Array(s.length / 2); for (let i = 0; i < o.length; i++) o[i] = parseInt(s.substr(i * 2, 2), 16); return o; };
const xor = (a, b) => { if (a.length !== b.length) throw new Error("length"); const o = new Uint8Array(a.length); for (let i = 0; i < a.length; i++) o[i] = a[i] ^ b[i]; return o; };
const cat = (...p) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
const roundBytes = (r) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(r)); return b; };
const sha = (S, ...parts) => { const h = S.sha256.create(); for (const p of parts) h.update(typeof p === "string" ? enc.encode(p) : p); return h.digest(); };

// the field element maps tlock uses (H2, H3, H4)
function fp12Bytes(gt) {
  const fp = (x) => unhex(x.toString(16).padStart(96, "0"));
  const fp2 = (x) => cat(fp(x.c1), fp(x.c0));
  const fp6 = (x) => cat(fp2(x.c2), fp2(x.c1), fp2(x.c0));
  return cat(fp6(gt.c1), fp6(gt.c0));
}
const h2 = (S, gt, n) => sha(S, "IBE-H2", fp12Bytes(gt)).slice(0, n);
const h4 = (S, sigma, n) => sha(S, "IBE-H4", sigma).slice(0, n);
function h3(S, sigma, msg) {
  const base = sha(S, "IBE-H3", sigma, msg), order = S.bls12_381.fields.Fr.ORDER;
  for (let i = 1; i < 65535; i++) {
    const d = sha(S, new Uint8Array([i & 255, i >> 8]), base);
    d[0] = d[0] >> 1;
    const n = BigInt("0x" + hex(d));
    if (n < order) return n;
  }
  throw new Error("no scalar");
}

// lock a 32-byte key to round r: tlock's encryptOnG2RFC9380
async function lockKey(S, key, r) {
  const B = S.bls12_381, G2 = B.G2.ProjectivePoint;
  const qid = B.G1.hashToCurve(sha(S, roundBytes(r)), { DST });
  const gid = B.pairing(qid, G2.fromHex(CHAIN.pk));
  const sigma = crypto.getRandomValues(new Uint8Array(32));
  const rr = h3(S, sigma, key);
  const U = G2.BASE.multiply(rr).toRawBytes(true);
  const V = xor(sigma, h2(S, B.fields.Fp12.pow(gid, rr), 32));
  const W = xor(key, h4(S, sigma, 32));
  return cat(U, V, W);
}
// open it with round r's beacon signature: tlock's decryptOnG2, plus the U = rP check
function unlockKey(S, sig, body) {
  const B = S.bls12_381, V = body.slice(96, 128), W = body.slice(128, 160);
  let U; try { U = B.G2.ProjectivePoint.fromHex(body.slice(0, 96)); } catch { throw new Error("This sealed reply was changed."); }
  const sigma = xor(V, h2(S, B.pairing(B.G1.ProjectivePoint.fromHex(sig), U), 32));
  const key = xor(W, h4(S, sigma, 32));
  if (!B.G2.ProjectivePoint.BASE.multiply(h3(S, sigma, key)).equals(U)) throw new Error("This sealed reply was changed.");
  return key;
}

// seal: bytes -> "bct1" ‖ round ‖ locked key ‖ iv ‖ AES-GCM(bytes), the header bound in as associated data
export async function seal(bytes, untilMs) {
  if (!canSeal()) throw new Error("This browser can't seal replies. Update it to send this form.");
  const S = await load(), r = roundFor(untilMs);
  const key = crypto.getRandomValues(new Uint8Array(32)), iv = crypto.getRandomValues(new Uint8Array(12));
  const head = cat(new Uint8Array(MAGIC), roundBytes(r), await lockKey(S, key, r));
  const k = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: head }, k, bytes));
  key.fill(0);
  return cat(head, iv, ct);
}

export const isSealed = (b) => b instanceof Uint8Array && b.length > HEAD + 12 + 16 && MAGIC.every((m, i) => b[i] === m);
export const sealedRound = (b) => Number(new DataView(b.buffer, b.byteOffset + 4, 8).getBigUint64(0));
export const opensAt = (b) => roundTime(sealedRound(b));

// a round's beacon, from the first relay that answers, checked against drand's key before it is trusted
const beacons = new Map();
export async function beacon(r, { fetcher = fetch, relays = RELAYS } = {}) {
  if (beacons.has(r)) return beacons.get(r);
  const S = await load();
  let last;
  for (const host of relays) {
    try {
      const res = await fetcher(`${host}/${CHAIN.hash}/public/${r}`, { cache: "force-cache" });
      if (!res.ok) { last = new Error(res.status === 425 || res.status === 404 ? "early" : "relay " + res.status); continue; }
      const j = await res.json();
      if (Number(j.round) !== r || typeof j.signature !== "string" || j.signature.length !== 96) { last = new Error("bad beacon"); continue; }
      const sig = unhex(j.signature);
      if (!S.bls12_381.verifyShortSignature(sig, sha(S, roundBytes(r)), unhex(CHAIN.pk), { DST })) { last = new Error("forged beacon"); continue; }
      beacons.set(r, sig);
      return sig;
    } catch (e) { last = e; }
  }
  throw last || new Error("no relay");
}

// open: throws { early: true, at } before the time; otherwise the original bytes
export async function open(b, opts) { return (await openKeyed(b, opts)).bytes; }
async function openKeyed(b, opts) {
  if (!isSealed(b)) throw new Error("Not a sealed reply.");
  const r = sealedRound(b), at = roundTime(r);
  if (Date.now() < at) throw Object.assign(new Error("Sealed until " + new Date(at).toLocaleString()), { early: true, at });
  if (!canSeal()) throw new Error("This browser can't open sealed replies. Update it to read them.");
  const S = await load();
  const head = b.slice(0, HEAD), iv = b.slice(HEAD, HEAD + 12), ct = b.slice(HEAD + 12);
  const key = unlockKey(S, await beacon(r, opts), head.slice(12));
  const k = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]);
  try { return { bytes: new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: head }, k, ct)), key }; }
  catch { throw new Error("This sealed reply was changed."); }
}

// for tests: the locked-key layer alone, so it can be checked against tlock both ways
export const _ibe = { lockKey: async (key, r) => lockKey(await load(), key, r), unlockKey: async (sig, body) => unlockKey(await load(), sig, body) };

// A reply's blob is "<epk>.<iv>.<ct>" (crypto.js sealFor). Sealed, its ct goes inside the time lock:
// "tl1.<epk>.<iv>.<sealed ct>". Same size as before plus about 270 characters.
const b64e = (u) => { let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const b64d = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
export const blobSealed = (blob) => typeof blob === "string" && blob.startsWith("tl1.");
export async function sealBlob(blob, untilMs) {
  const [epk, iv, ct] = blob.split(".");
  return ["tl1", epk, iv, b64e(await seal(b64d(ct), untilMs))].join(".");
}
export const blobOpensAt = (blob) => roundTime(Number(new DataView(b64d(blob.split(".")[3].slice(0, 16)).buffer).getBigUint64(4)));
// back to "<epk>.<iv>.<ct>", and the seal's key (only ever sent with a zero-tolerance report)
export async function openBlob(blob, opts) {
  const [, epk, iv, sealed] = blob.split(".");
  const { bytes, key } = await openKeyed(b64d(sealed), opts);
  return { blob: [epk, iv, b64e(bytes)].join("."), tlKey: b64e(key) };
}
