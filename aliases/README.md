# Email Aliases

Hide My Email for [Quick Start Home](https://github.com/Shudan10/Home), on your
own domain. Each alias is an address like `quiet.river42@hide.yourdomain.com`
that forwards to a real inbox, through Cloudflare Email Routing — so a site
never learns your real address, and an alias that starts getting spam is
switched off or deleted.

## Setting it up

1. In Quick Start Home, install Email Aliases and set its password (Settings).
   It refuses everything until there is one, because it holds a Cloudflare token.
2. Open it. It asks for a Cloudflare API token of its own, with:
   - Account › Email Routing Addresses › Edit
   - Zone › Email Routing Rules › Edit
   - Zone › Zone Settings › Edit
   - Zone › Zone › Read
3. Pick the domain and a subdomain (`hide` by default). Cloudflare adds the
   mail records for that subdomain only, so email the domain already has is
   untouched.
4. Add an inbox — the real address mail goes to — and click the link Cloudflare
   emails it. Each person in the house can add their own.

On a phone, open it and use Add to Home Screen.

## How it works

- **One routing rule per alias**, named `Email Aliases: <label>`. Rules
  without that name are someone else's — made in Cloudflare's dashboard or by
  another tool — and are never shown, changed or deleted here.
- **Switched off**, an alias's rule is disabled and Cloudflare turns its mail
  away. There is no catch-all, so a made-up address on the subdomain bounces too.
- **Forwarding only.** Mail arrives in the inbox from its real sender; a reply
  goes from your real address. Email Routing cannot send as an alias.
- **Limits** are Cloudflare's: 200 aliases on a domain, 200 inboxes on an
  account, 25 MiB a message.
- **Inboxes** are kept in your Cloudflare account and shared by all its
  domains. One can only be removed while nothing forwards to it — on any domain
  in the account the token can see, catch-alls included.
- **The subdomain is fixed while it has aliases.** Moving to another one would
  leave them forwarding but out of reach, so they have to be deleted first.

## Data

In `/data`, owner-only:

- `config.json` — the token, the domain and its zone.
- `aliases.json` — each alias's note and when it was made. The aliases
  themselves are Cloudflare's rules; if this file is lost they are found again
  by their names, without their notes.
- `inboxes.json` — whose each inbox is.

`CLOUDFLARE_API_BASE` points it at another API, for testing.
