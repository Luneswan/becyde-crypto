# becyde-crypto

The encryption code that runs on [becyde.com](https://becyde.com), published so anyone can read it and check that
the site runs exactly this.

becyde is a form builder where forms and replies are encrypted on your device. The server stores locked boxes it
can't open. This repo holds the parts that do the locking:

| File | What it does |
| --- | --- |
| [`crypto.js`](crypto.js) | Form encryption, reply encryption, the password vault, account signatures, form passwords |
| [`tlock.js`](tlock.js) | Replies sealed until a date, using drand's public time-lock beacon |
| [`vendor/bls.js`](vendor/bls.js) | The BLS12-381 maths for `tlock.js`: [@noble/curves](https://github.com/paulmillr/noble-curves), bundled unchanged |
| [`transparency-key.js`](transparency-key.js) | The public key that signs each release of the site |
| [`collector/`](collector) | Always on: a small Worker you deploy free in your own Cloudflare account (one click) that sends a form's replies to your app with your devices off |

How each piece works, and what the server can and can't see, is in [CRYPTO.md](CRYPTO.md).

## Check the live site

Every release of becyde.com is listed in `https://becyde.com/transparency.json` with the SHA-256 of every file,
signed with a key that is kept offline. This script checks that signature, builds the files in this repo the same
way the site does, and compares both with what the site is serving right now:

```sh
npm install
npm run verify
```

You can also open [becyde.com/transparency](https://becyde.com/transparency), which runs the same check in your
browser against the files it actually loaded.

## Run the tests

```sh
npm test               # round trips, wrong keys, changed bytes, form passwords, time-lock headers
npm run test:online    # also opens a time-locked reply with a real drand beacon
npm run test:collector # the collector: 32 ways the real world goes wrong
```

## Open data by hand

[`decrypt.mjs`](decrypt.mjs) opens a form or a reply with only the code in this repo, no website:

```sh
node decrypt.mjs form  <form key> <ciphertext file> [form password]
node decrypt.mjs reply <owner key .json> <ciphertext file>
```

Needs Node 20 or newer. No other dependencies; `esbuild` is only used by `verify`.

## Send replies to your app around the clock

[`collector/`](collector) holds a Cloudflare Worker you deploy in your own account. It opens a form's new replies
with the form's keys and posts them to Notion, Airtable, GitHub, Linear, Telegram, Google Chat, Microsoft Teams, Slack, Discord, Zapier, Make or
any webhook, each one once, in order, with retries when your app is down. Setup, and every edge case it handles, are in
[collector/README.md](collector/README.md).

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Luneswan/becyde-crypto)

## Read replies with your own code

`read.mjs` gives your script each new reply, opened on your own computer or server. Nothing to deploy.

1. In becyde, open the form's replies → **⋯** → **Export** → **Send to an app** → **Always on**. Leave the link
   empty and press **Make key**. Keep the key secret: it opens this form's replies.
2. Run it:

```sh
git clone https://github.com/Luneswan/becyde-crypto && cd becyde-crypto
BECYDE_KEY=bcol1.… node read.mjs            # one JSON object per line
BECYDE_KEY=bcol1.… node read.mjs --csv      # CSV
BECYDE_KEY=bcol1.… node read.mjs --watch    # keeps running
```

or in your code:

```js
import { readReplies } from "./read.mjs";
await readReplies(process.env.BECYDE_KEY, async (reply) => {
  // { Sent: "2026-…", From: "Anonymous", "Your question": "The answer", …, "Reply ID": "…" }
  await db.insert(reply);
});
```

Each reply is given out once, and counts as taken only when your function finishes without an error. If it throws,
the reply comes again next time. If your computer loses its connection right after, the same reply can come twice,
so use `Reply ID` to skip one you have. Your own devices still get every reply. Works in Node 20 or newer; it needs
no packages.

## Reporting a problem

See [SECURITY.md](SECURITY.md).

## License

MIT. `vendor/bls.js` is MIT, © Paul Miller; see [`vendor/LICENSE`](vendor/LICENSE).
