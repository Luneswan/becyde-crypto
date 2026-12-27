# How becyde's encryption works

Everything here runs in the browser with WebCrypto. Keys are made on the device and never sent to the server in
a form it can use. All encoded values are base64url without padding.

## Forms

- Each form has a random 256-bit key.
- The form (title, questions, look, settings, the owner's public reply key) is encrypted with AES-256-GCM and a
  random 96-bit IV: `iv.ciphertext` (`seal` / `open`).
- The key travels in the link after `#`. Browsers never send that part to a server, so the server stores the box
  but not the key.
- Pictures use the same key and cipher on raw bytes (`sealBytes` / `openBytes`).

### A form with its own password

The questions go in a second box inside the first (`sealDoc` / `openDoc`):

- The outer box (opened by the link key) holds only the title, description, a few look settings, a salt and the
  inner box.
- The inner box is locked with a key stretched from the form's password (PBKDF2-SHA256, 600,000 rounds, 16-byte
  salt).
- So the link alone shows the title, and the server has neither key.

## Replies

Each reply is encrypted to the form owner's P-256 public key (`sealFor` / `openFrom`), ECIES style:

1. The sender's device makes a one-time ECDH P-256 key pair.
2. It agrees a 256-bit secret with the owner's public key.
3. HKDF-SHA256 turns that into an AES-256-GCM key (salt: the one-time public key, info: `beside-reply-v1`).
4. The reply is encrypted with a random 96-bit IV.

The result is `ephemeralPublicKey.iv.ciphertext`. Only the owner's private key opens it, and two copies of the
same reply look unrelated.

### Reporting a message

When an owner reports a message that breaks the zero-tolerance rules, their device hands over that one message's
ECDH secret (`messageKey`), never the owner's own key. The server can then open and check that one message and
nothing else.

The sender's own device also checks before sending. A message it stops isn't sent, and its words stay on the device
unless the sender is banned: then the device sends the server the messages it stopped in the last 30 days, as plain
text over TLS. The server keeps only those that fail the same check, encrypted with a key it holds (so the operator
can read them), for up to 90 days or until the ban is lifted.

## Replies sealed until a date

A form can keep replies locked until it closes, so nobody can read them early: not the owner, and not becyde
(`tlock.js`).

- The lock uses [drand](https://drand.love)'s quicknet chain. Independent groups jointly sign each round number
  every 3 seconds, and no one can produce a round's signature before its time.
- A fresh 256-bit key encrypts the reply with AES-256-GCM. That key is locked to round R with identity-based
  encryption on BLS12-381, laid out byte for byte like drand's own `tlock` tool (`U ‖ V ‖ W`).
- The header (`"bct1"`, round, locked key) is bound in as associated data, so it can't be swapped.
- To open, the device fetches round R's signature from any drand relay, **checks it against drand's public key**
  (pinned in the code, never taken from the network), then unlocks the key and checks `U = rP`.
- In a reply, the time lock wraps the ciphertext part: `tl1.ephemeralPublicKey.iv.sealedCiphertext`.

## Accounts

- **Password vault:** the password (NFKC) is stretched with PBKDF2-SHA256, 600,000 rounds, into 64 bytes
  (`stretch`). The first 32 prove you know the password to the server; the other 32 encrypt your keys. The
  server never gets the second half.
- **Recovery key:** 12 random words that open the vault like a second password. The server keeps a salt, a hash of
  the words' proof and the vault key sealed with the words' key, never the words.
- **Signatures:** each account holds an ECDSA P-256 key. Replies to forms that require sign-in carry a signature
  over the reply (`sign` / `verify`).

## Releases

- Each deploy of becyde.com writes `transparency.json`: the release, its date, and the SHA-256 of every file the
  site serves.
- It is signed with an ECDSA P-256 key kept offline. The public half is in `transparency-key.js` and on
  [becyde.com/security](https://becyde.com/security).
- [becyde.com/transparency](https://becyde.com/transparency) checks the files your browser loaded against the
  list, and `npm run verify` here checks this repo against it.
- The only outside script the site allows is Google's sign-in button, loaded only for Sign in with Google.

## What the server sees

For a private form and an account locked with a password, passkey secret or Page:

- That a form exists, when it was made, and its encrypted box.
- When replies arrive and how big they are, and counts of views and starts.
- Keyed hashes of a sender's network and device, so blocks work. Raw IP addresses are never stored.
- Account handles, and the parts of the vault listed above.

It never sees the form's questions, a reply's answers, or any key that opens them. The exception is messages behind a
zero-tolerance ban ("Reporting a message", above). With such a ban it also keeps the city the network points to, the kind
of device, its language and the network's name, for up to a year.

### When the server can read more

Each of these is a choice, and the app says so before it's turned on:

| Choice | What the server can then read |
| --- | --- |
| A **Public** form (profile and feed) | The form's questions: its link is kept with the key. Replies stay sealed to the owner. |
| A **link preview** | The title, first question and picture shown in the preview. |
| **Sign in with Google or GitHub** | The vault key is derived on the server from the provider's ID and a server secret, so the server **could** unlock that account's keys, and with them its replies. |
| A **passkey without passkey secrets** (older browsers) | The server helps unlock the vault after checking the passkey, so the same applies. The account's Passkeys list says which kind each one is. |
| **Describe it** and **Change with AI** | What you type and, for changes, the form's questions, look and settings. They go to an AI model on Cloudflare and aren't kept. Never replies. |
| A form **designed by an outside assistant** (MCP) or **imported** from a link | The questions, as they pass through. The draft travels in the link and isn't stored; its pictures are, for up to a week. The form's keys are made later, in the owner's browser. |
| **Reporting** a message | That one message, through its own key (above). |
| **Being banned** (not a choice) | The messages behind the ban, also the ones the sender's device stopped (above). |

Profiles and follows are readable by the server and aren't encrypted.
