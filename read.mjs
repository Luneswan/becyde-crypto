#!/usr/bin/env node
// Read a form's replies from your own code or a terminal. Nothing runs in the cloud: this computer opens them.
//
//   BECYDE_KEY=bcol1.… node read.mjs              one JSON object per line, for each new reply
//   BECYDE_KEY=bcol1.… node read.mjs --csv        the same as CSV
//   BECYDE_KEY=bcol1.… node read.mjs --watch      keep running, and print replies as they arrive
//
// The key: in becyde, the form's replies → ⋯ → Export → Send to an app → Always on. Leave the link empty.
// Each reply is given out once. It counts as taken when your code has finished with it without an error; if your
// code throws, it comes again next time. Your own devices still get every reply as usual.
//
//   import { readReplies } from "./read.mjs";
//   await readReplies(process.env.BECYDE_KEY, async (reply) => { await db.insert(reply); });

import { pathToFileURL } from "node:url";
import { run, Stop, memoryStore } from "./collector/core.js";

export { Stop };
export async function readReplies(key, onReply, { api, fetcher } = {}) {
  const store = memoryStore(), limits = { requests: 1e6, replies: 1e6, sealed: 1e6, page: 50, tries: 3 };
  let n = 0;
  for (;;) {
    const r = await run({ BECYDE_KEY: key, ...(api ? { BECYDE_API: api } : {}) }, { store, limits, deliver: onReply, ...(fetcher ? { fetcher } : {}) });
    n += r.sent;
    if (!r.more) return { read: n, waiting: r.waiting, next: r.next, warning: r.warn };
  }
}
// a cell a spreadsheet can't mistake for a formula
export const cell = (v) => { let s = String(v ?? ""); if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+([.,]\d+)?$/.test(s)) s = "'" + s; return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const has = (f) => process.argv.includes(f), key = process.env.BECYDE_KEY, api = process.env.BECYDE_API;
  let head = null;
  const out = (o) => {
    if (!has("--csv")) return console.log(JSON.stringify(o));
    const cols = Object.keys(o);
    if (!head || cols.join("\n") !== head) { head = cols.join("\n"); console.log(cols.map(cell).join(",")); }
    console.log(cols.map((c) => cell(o[c])).join(","));
  };
  const once = async () => { const r = await readReplies(key, out, { api }); if (r.warning) console.error(r.warning); if (r.waiting) console.error(`${r.waiting} time-locked ${r.waiting === 1 ? "reply is" : "replies are"} still waiting.`); };
  try {
    await once();
    while (has("--watch")) {
      await new Promise((ok) => setTimeout(ok, 30000));
      try { await once(); } catch (e) { if (!(e instanceof Stop) || e.kind === "gone" || e.kind === "key") throw e; console.error(e.message); }
    }
  } catch (e) { console.error(e instanceof Stop ? e.message : e); process.exitCode = 1; }
}
