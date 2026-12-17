# becyde collector

Sends a form's replies to your app (Zapier, Make, Slack, Discord or any webhook) even when all your devices are
off. It runs in **your own** Cloudflare account, on the free plan, so the keys and the answers never pass through
anyone else.

## How it works

- In becyde, the form joins a viewer of its own: the collector. It gets a copy of the form's keys, like any person
  you share the form with.
- When a reply arrives, becyde pings your collector (no answers in the ping). Every 10 minutes it also checks on
  its own, in case a ping was missed.
- The collector takes the sealed reply from becyde's relay, opens it, and posts the answers to your webhook.
- becyde deletes a reply from its relay only once **you and the collector** both have it. If your app is down,
  the reply waits and goes next time.
- Nothing is stored in the collector. The relay remembers what it already took.

Your on-device filter (blocked words, hidden links) only runs on your own devices. The collector sends answers as
people wrote them.

## Set it up (about 5 minutes)

You need a free Cloudflare account and Node.js 20 or newer.

1. In becyde, open the form's replies → **⋯** → **Export** → **Send to an app** → **Always on**. Paste your webhook link and
   copy the collector key it gives you. Keep it secret: it opens this form's replies.
2. Get this folder (it needs `../crypto.js` and `../tlock.js` next to it):

   ```sh
   git clone https://github.com/Luneswan/becyde-crypto
   cd becyde-crypto/collector
   npx wrangler login
   npx wrangler deploy
   npx wrangler secret put BECYDE_KEY
   ```

   Paste the collector key when asked.
3. `wrangler deploy` prints your collector's address (`https://becyde-collector.<you>.workers.dev`). Paste it
   back in becyde, so it's pinged the moment a reply arrives.
4. Open `https://becyde-collector.<you>.workers.dev/check`. It runs once and shows how many replies it sent.

To send to a different app later: `npx wrangler secret put SEND_TO` and paste the new link.

## Stop it

Turn it off in becyde (Send to an app → Stop sending). The collector's access ends at once and it can't read
new replies. Then delete the worker: `npx wrangler delete`.

## Test

```sh
node test.mjs
```
