// End-to-end encryption for becyde. All keys are made and used on the user's device.
// The server only ever stores ciphertext it cannot open.
//
//  form content   AES-GCM with a random form key; the key rides in the link's #fragment,
//                 which browsers never send to the server.
//  replies        ECIES: replier makes a throwaway ECDH P-256 key, agrees a secret with the
//                 owner's public key, HKDF -> AES-GCM. Only the owner's private key opens it.
//  vault          password -> PBKDF2-SHA256 (600k) -> 64 bytes: half proves you know the
//                 password to the server, half encrypts your keys. The server never sees the second half.
//  signed replies accounts hold an ECDSA key; replies required "signed in" carry a signature.

const te = new TextEncoder(), td = new TextDecoder();
const C = crypto.subtle;

export const b64u = {
  enc(buf) {
    const b = buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf;
    let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  },
  dec(str) {
    const s = atob(str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4));
    const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return b;
  },
};
export const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
export const randId = (n = 10) => {
  const a = "abcdefghjkmnpqrstuvwxyz23456789"; const r = rand(n);
  return [...r].map((x) => a[x % a.length]).join("");
};
export async function sha256(data) {
  return b64u.enc(await C.digest("SHA-256", typeof data === "string" ? te.encode(data) : data));
}

// ---------- symmetric ----------
export async function newSymKey() { return b64u.enc(rand(32)); }
async function aes(raw) { return C.importKey("raw", b64u.dec(raw), "AES-GCM", false, ["encrypt", "decrypt"]); }
export async function seal(rawKey, obj) {
  const iv = rand(12);
  const ct = await C.encrypt({ name: "AES-GCM", iv }, await aes(rawKey), te.encode(JSON.stringify(obj)));
  return b64u.enc(iv) + "." + b64u.enc(ct);
}
// raw bytes (pictures): same AES-GCM, no JSON round trip
export async function sealBytes(rawKey, bytes) {
  const iv = rand(12);
  return b64u.enc(iv) + "." + b64u.enc(await C.encrypt({ name: "AES-GCM", iv }, await aes(rawKey), bytes));
}
export async function openBytes(rawKey, blob) {
  const [iv, ct] = blob.split(".");
  return new Uint8Array(await C.decrypt({ name: "AES-GCM", iv: b64u.dec(iv) }, await aes(rawKey), b64u.dec(ct)));
}
export async function open(rawKey, blob) {
  const [iv, ct] = blob.split(".");
  const pt = await C.decrypt({ name: "AES-GCM", iv: b64u.dec(iv) }, await aes(rawKey), b64u.dec(ct));
  return JSON.parse(td.decode(pt));
}

// ---------- owner key pair (replies) ----------
const EC = { name: "ECDH", namedCurve: "P-256" };
export async function newOwnerKeys() {
  const kp = await C.generateKey(EC, true, ["deriveBits"]);
  return { pub: await C.exportKey("jwk", kp.publicKey), priv: await C.exportKey("jwk", kp.privateKey) };
}
async function hkdfKey(bits, salt, usage) {
  const k = await C.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  return C.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: te.encode("beside-reply-v1") }, k,
    { name: "AES-GCM", length: 256 }, false, [usage]);
}
export async function sealFor(ownerPubJwk, obj) {
  const pub = await C.importKey("jwk", ownerPubJwk, EC, false, []);
  const eph = await C.generateKey(EC, true, ["deriveBits"]);
  const bits = await C.deriveBits({ name: "ECDH", public: pub }, eph.privateKey, 256);
  const epk = new Uint8Array(await C.exportKey("raw", eph.publicKey));
  const iv = rand(12);
  const key = await hkdfKey(bits, epk, "encrypt");
  const ct = await C.encrypt({ name: "AES-GCM", iv }, key, te.encode(JSON.stringify(obj)));
  return [b64u.enc(epk), b64u.enc(iv), b64u.enc(ct)].join(".");
}
export async function openFrom(ownerPrivJwk, blob) {
  const [epkS, ivS, ctS] = blob.split(".");
  const priv = await C.importKey("jwk", ownerPrivJwk, EC, false, ["deriveBits"]);
  const epk = b64u.dec(epkS);
  const pub = await C.importKey("raw", epk, EC, false, []);
  const bits = await C.deriveBits({ name: "ECDH", public: pub }, priv, 256);
  const key = await hkdfKey(bits, epk, "decrypt");
  const pt = await C.decrypt({ name: "AES-GCM", iv: b64u.dec(ivS) }, key, b64u.dec(ctS));
  return JSON.parse(td.decode(pt));
}

// The key to one sealed message (its ECDH secret), never the owner's own key: handed to the server
// only to prove a zero-tolerance report, so it can open that one message and check it itself.
export async function messageKey(ownerPrivJwk, blob) {
  const priv = await C.importKey("jwk", ownerPrivJwk, EC, false, ["deriveBits"]);
  const pub = await C.importKey("raw", b64u.dec(blob.split(".")[0]), EC, false, []);
  return b64u.enc(new Uint8Array(await C.deriveBits({ name: "ECDH", public: pub }, priv, 256)));
}

// ---------- password vault ----------
export async function stretch(password, saltB64) {
  const base = await C.importKey("raw", te.encode(password.normalize("NFKC")), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await C.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: b64u.dec(saltB64), iterations: 600000 }, base, 512));
  return { auth: b64u.enc(bits.slice(0, 32)), enc: b64u.enc(bits.slice(32)) };
}

// ---------- account signing ----------
const SIG = { name: "ECDSA", namedCurve: "P-256" };
export async function newSignKeys() {
  const kp = await C.generateKey(SIG, true, ["sign", "verify"]);
  return { pub: await C.exportKey("jwk", kp.publicKey), priv: await C.exportKey("jwk", kp.privateKey) };
}
export async function sign(privJwk, msg) {
  const k = await C.importKey("jwk", privJwk, SIG, false, ["sign"]);
  return b64u.enc(await C.sign({ name: "ECDSA", hash: "SHA-256" }, k, te.encode(msg)));
}
export async function verify(pubJwk, msg, sig) {
  const k = await C.importKey("jwk", pubJwk, SIG, false, ["verify"]);
  return C.verify({ name: "ECDSA", hash: "SHA-256" }, k, b64u.dec(sig), te.encode(msg));
}

// ---------- a form's own password ----------
// The questions sit in a second box locked by the password, inside the one the link's key opens: the
// link alone shows the title, and the server has neither key.
// The box's salt comes from the link key: unique to each form and the same on every save, so a stretched
// password keeps working across edits. That lets a collector carry the stretched key, never the password.
export async function formSalt(key) {
  return b64u.enc(new Uint8Array(await C.digest("SHA-256", te.encode("becyde form password salt|" + key))).slice(0, 16));
}
let pwKey = null;
// a locked form's front page (title and description) in the languages the owner gave it: nothing from the questions
export function coverWords(doc) {
  const s = doc.settings || {}, tr = {};
  for (const [l, t] of Object.entries(s.tr || {})) if (t && (t.title || t.desc)) tr[l] = { title: t.title, desc: t.desc };
  return { lang: s.lang, tr };
}
export async function sealDoc(key, doc, ownerPub) {
  const full = { ...doc, ownerPub }, s = doc.settings || {};
  if (s.access !== "password") return seal(key, full);
  const pw = s.password || "";
  if (pw.length < 6) throw new Error("password needed");
  if (!pwKey || pwKey.pw !== pw || pwKey.key !== key) { const salt = await formSalt(key); pwKey = { pw, key, salt, enc: (await stretch(pw, salt)).enc }; }
  const t = doc.theme || {};
  return seal(key, { lock: 1, salt: pwKey.salt, title: doc.title, desc: doc.desc, settings: coverWords(doc),
    theme: { accent: t.accent, font: t.font, base: t.base, bg: t.bg === "image" ? "tint" : t.bg }, box: await seal(pwKey.enc, full) });
}
// throws { lock } when it needs a password none of `pws` opens. `stretched` ([{ s: salt, k: key }]) are
// passwords already run through stretch(), tried first: no 600k-round wait (a collector has no time for one).
export async function openDoc(key, blob, pws = [], stretched = []) {
  const d = await open(key, blob);
  if (!d.lock) return d;
  for (const x of stretched) if (x && x.s === d.salt) try { return await open(x.k, d.box); } catch {}
  for (const pw of pws) if (pw) try { return await open((await stretch(pw, d.salt)).enc, d.box); } catch {}
  throw Object.assign(new Error("locked"), { lock: d });
}
