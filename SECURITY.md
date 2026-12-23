# Security

## Reporting a problem

If you find a weakness in this code or on becyde.com, please report it privately first.

- **Where:** the contact listed in [becyde.com/.well-known/security.txt](https://becyde.com/.well-known/security.txt),
  or GitHub's **Report a vulnerability** button on this repo's Security tab.
- **What helps:** what you found, how to reproduce it, and what an attacker could do with it.
- **Please don't** open a public issue for something that could put people's forms or replies at risk, test
  against other people's forms or accounts, or run load tests against the live site.

You'll get a reply within a few days. Once it's fixed, it's noted in the site's release notes, with credit if you
want it.

## In scope

- Anything in this repo: form, reply and vault encryption, form passwords, signatures, the time lock.
- A way for the server, or someone who controls it, to read forms or replies it shouldn't be able to.
- A way to make becyde.com serve code that doesn't match the signed list without
  [becyde.com/transparency](https://becyde.com/transparency) or `npm run verify` noticing.

## Known limits

These are by design and are described in [CRYPTO.md](CRYPTO.md):

- Whoever has a form's link can read the form. The key is in the part of the link after `#`.
- The server sees when replies arrive and how big they are, not what they say.
- With Google or GitHub sign-in, and with passkeys on browsers without passkey secrets, the server could unlock the
  account's keys. With a password, a passkey secret or a Page it can't. The other choices that let the server read
  something are listed in [CRYPTO.md](CRYPTO.md#when-the-server-can-read-more).
- The page's code comes from the server. A malicious release could steal keys, which is why every release is listed
  and signed, but someone has to look at the list for that to help.
- A reply sealed until a date depends on drand's beacon for that time. If drand stopped for good, a sealed reply
  could not be opened.
- A weak account password can be guessed offline by someone holding the vault. It is stretched with
  PBKDF2-SHA256 at 600,000 rounds to make that slow, and the recovery key is 12 random words.
