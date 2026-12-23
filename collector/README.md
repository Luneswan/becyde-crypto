# becyde collector

Sends a form's replies to your app (Notion, Airtable, GitHub, Linear, Telegram, Google Chat, Microsoft Teams, Slack, Discord,
Zapier, Make or any webhook) even when all your devices are off. It runs in **your own** Cloudflare account, on the free plan, so the keys and the answers never pass through
anyone else's servers.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Luneswan/becyde-crypto)

## Set it up (about 2 minutes)

1. In becyde, open the form's replies → **⋯** → **Export** → **Send to an app** → **Always on**. Paste your
   webhook link, press **Make collector key** and copy the key. Keep it secret: it opens this form's replies.
2. Press **Deploy to Cloudflare** (above, or in becyde). Sign in or make a free account; no card is needed.
   Paste the key where it asks for `BECYDE_KEY`, then press **Deploy**. Cloudflare also asks to connect GitHub
   or GitLab: it copies this code there, so you can see exactly what runs.
3. Copy the address Cloudflare shows (`https://becyde-collector.<you>.workers.dev`) and paste it in becyde under
   **Paste its address**, then press **Connect**. becyde pings it and waits until it reports in. You'll see
   *Working, nothing sent yet* within a few seconds.

That's all. From then on becyde shows *N replies sent · checked 2m ago* under **Status**, or a plain sentence
saying what's wrong.

### By hand, with a terminal

Needs Node.js 20 or newer.

```sh
git clone https://github.com/Luneswan/becyde-crypto
cd becyde-crypto
npx wrangler login
npx wrangler deploy
npx wrangler secret put BECYDE_KEY      # paste the collector key
```

Then do step 3 above with the address `wrangler deploy` printed.

To send to a different app later, run `npx wrangler secret put SEND_TO` and paste the new link (or make a new key
in becyde).

## How it works

- The form gets a viewer of its own: the collector. It holds a copy of the form's keys, like anyone you share the
  form with, and becyde lists it under **People**.
- When a reply arrives, becyde pings the collector's address. The ping has no answers in it, only a wake-up, and
  its address carries a code made from the key, so strangers can't make it run. Every 5 minutes it also checks
  on its own, in case a ping was missed.
- The collector fetches the sealed reply from becyde's relay, opens it on Cloudflare, and posts the answers to
  your webhook. Then it tells the relay it has it.
- becyde deletes a reply from its relay only once **you and the collector** both have it. If your app is down, the
  reply waits and goes next time.
- When something changes, and every 15 minutes, it reports a short status to becyde (how many sent, when it last checked, the last problem),
  which is what you see under **Status**. No answers are in it.

Your on-device filter (blocked words, hidden links) only runs on your own devices. The collector sends answers as
people wrote them.

## What it sends

One message per reply, in the format the link expects:

| Link | Format |
| --- | --- |
| Slack (`hooks.slack.com`) | `{ "text": … }`, one `*Question*: answer` line each. `<`, `>` and `&` are escaped, so a reply can't ping `@channel` or hide a link. Up to 3,900 characters. |
| Discord (`discord.com/api/webhooks`) | `{ "content": … }` with mentions turned off, so `@everyone` in a reply pings no one. Up to 1,990 characters. |
| Anything else (Zapier, Make, n8n, your own) | One JSON object: a key per question, in form order, plus `Sent`, `From` and `Reply ID`. |

Columns match the table becyde exports. Two questions with the same title become `Name` and `Name 2`. Answers to
questions you've since deleted come under `Other answers` rather than being dropped. Every post carries an
`Idempotency-Key` header with the reply's ID, so your app can ignore a repeat if it ever sees one.

### Notion and Airtable

Paste the link of a database (Notion) or a table (Airtable) instead of a webhook, and each reply becomes a row.

| | Notion | Airtable |
| --- | --- | --- |
| Link | Open the database as a full page, then copy its link | Open the table, copy the address bar |
| Token | A connection from notion.so/profile/integrations that can read, update and insert content | A token from airtable.com/create/tokens with this base, `data.records:write`, `schema.bases:read` and `schema.bases:write` |
| Also | In the database: ⋯ → Connections → add it | |

Columns are matched by name. Missing ones are added as text. If you change a column's type, answers are turned into
it when they fit (a number, a date, a pick); anything that doesn't fit goes in `Other answers`. The token travels
inside your collector key and goes only to Notion or Airtable. To use a different one, set the `SEND_KEY` secret.

### GitHub, Linear and Telegram

Paste the app's link and a token, and each reply becomes an issue or a message.

| | Link | Token |
| --- | --- | --- |
| GitHub | The repository, like `github.com/you/project` | A fine-grained token for that one repository, with Issues set to read and write |
| Linear | The team's page in Linear | A personal API key that can create issues |
| Telegram | A public channel or group, like `t.me/yourchannel`. For a private one, the link of any message in it | Your bot's token from @BotFather. Add the bot to the channel (as an admin) or group first |

In a public repository, everyone can read the issues, and so the replies. Answers are written as plain text: an
@mention, a link, a picture or a `#12` in an answer does nothing.

### Google Chat and Microsoft Teams

These are webhook links, so there is no token. In Google Chat: the space's menu, *Apps & integrations*, *Webhooks*. In
Microsoft Teams: the channel's menu, *Workflows*, the one that posts when a webhook request comes in.

## Things that go wrong, and what it does

| What happens | What the collector does |
| --- | --- |
| Your app is down, slow (no answer in 15 s) or answers 5xx | Keeps the reply, tries again after 1, 2, 5, 15, 30, then every 60 minutes. Status says *Couldn't reach your app*. |
| Your app says *slow down* (429) | Waits as long as it asks: in the same run if that's 10 seconds or less, otherwise later. |
| Your app's link was deleted (404, 410, 401, 403) | Stops and says so. The replies wait on becyde until you paste a new link. |
| Your app refuses one reply (400, 413, 422) | Sends it again shorter (answers cut to 120 characters), then as a one-line note with a link to the reply in becyde. One odd reply never holds up the rest. |
| A post goes through but telling the relay fails | Remembers it sent it, so the next run only tells the relay. It is never posted twice. |
| A ping, the 5-minute timer and `/check` all arrive at once | One run at a time: the collector is a single Durable Object, and the others just ask it to look again. |
| 500 replies arrive at once | Takes 10 at a time, 10 a run, one run a second, staying inside the free plan's limits. All of them go, in order. |
| A reply is sealed until a date (time lock) | Opens one a run, once drand (the public time-lock service) has published that moment. If drand is down, it waits and says so; nothing is lost. |
| A reply can't be opened (sealed to other keys, or changed bytes) | Skips it and tells the relay; becyde's own app drops these too. |
| A reply keeps failing for a reason nobody expected | Tries 3 times, then sends a one-line note with a link, so the queue keeps moving. |
| You change the form's keys | The new keys come sealed to the collector; it opens newer replies with them. |
| The form has a password | The key holds a stretched copy of the password, never the password itself, so opening the form takes no slow maths on Cloudflare. If you change the password, replies still go with the last known question names, and Status asks you to make a new key. |
| You press **Stop** in becyde, or delete the form | The relay refuses the collector at once. Status says so; nothing more is sent. |
| The key is pasted with line breaks or spaces | Ignored. A key that's cut short says *cut short or changed*. |

## Limits on the free plan

All well inside Cloudflare's free plan (100,000 requests a day, 10 ms CPU and 50 requests per run, 5 cron
triggers per account). A run uses at most 40 requests and opens at most 10 replies. A form getting thousands of
replies a day still fits; it just sends them a few seconds apart.

## Stop it

Turn it off in becyde (Send to an app → **Stop**). The collector's access ends at once and it can't read new
replies. Then delete the Worker in Cloudflare (Workers & Pages → becyde-collector → Settings → Delete), or
`npx wrangler delete`.

## Test

```sh
npm run test:collector             # 32 cases: every row in the table above, with a fake relay and app
node collector/test.mjs --online   # also opens a real time-locked reply with drand's real beacon
```

The pure logic is in [`core.js`](core.js); [`worker.js`](worker.js) is only the Cloudflare part (the Durable
Object, its alarm and storage, the ping and the timer).
