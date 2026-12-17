// Opens becyde data by hand, without the website, using only the code in this repo.
//
//   node decrypt.mjs form  <form key>             <file with the form's ciphertext>  [form password]
//   node decrypt.mjs reply <owner key .json file> <file with a reply's ciphertext>
//
// The form key is the part of a form link after "#". The owner key is the private JWK of the form's owner,
// which only ever exists on the owner's own devices. A reply sealed until a date ("tl1." ...) is opened with
// drand's public beacon for that time, so it only works once that time has passed.
import fs from "node:fs";
import { openDoc, openFrom } from "./crypto.js";
import { blobSealed, openBlob } from "./tlock.js";

const [, , kind, keyArg, file, password] = process.argv;
const usage = () => { console.error("usage:\n  node decrypt.mjs form <form key> <ciphertext file> [password]\n  node decrypt.mjs reply <owner key .json> <ciphertext file>"); process.exit(2); };
if (!kind || !keyArg || !file) usage();
const blob = fs.readFileSync(file, "utf8").trim();

try {
  if (kind === "form") {
    const doc = await openDoc(keyArg.replace(/^.*#/, ""), blob, password ? [password] : []);
    console.log(JSON.stringify(doc, null, 2));
  } else if (kind === "reply") {
    const priv = JSON.parse(fs.readFileSync(keyArg, "utf8"));
    const plain = blobSealed(blob) ? (await openBlob(blob)).blob : blob;
    console.log(JSON.stringify(await openFrom(priv, plain), null, 2));
  } else usage();
} catch (e) {
  if (e?.lock) console.error("This form has its own password. Add it as the last argument.");
  else if (e?.early) console.error(e.message);
  else console.error("Couldn't open it: wrong key, or the data was changed.");
  process.exit(1);
}
