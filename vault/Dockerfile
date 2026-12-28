# The home front door: Caddy on port 443, serving the password vault, and any
# app published as "home only", over HTTPS at names on the family's own domain.
#
# Nothing here is reachable from the internet. The name points at this
# machine's address on the home network, so it only works at home or over the
# router's VPN, and the certificate is proved through Cloudflare DNS (the
# DNS-01 challenge) rather than by Let's Encrypt connecting in. That takes
# Caddy's Cloudflare DNS module, which the stock image does not have, so it is
# built in here with xcaddy, at the same pinned Caddy version as the image it
# goes into.
FROM caddy:2.11.9-builder AS build
RUN xcaddy build --with github.com/caddy-dns/cloudflare

FROM caddy:2.11.9
COPY --from=build /usr/bin/caddy /usr/bin/caddy
# The vault's site, and the script that builds the config at start (the vault's
# site when it has a name, plus the home-only names the panel publishes).
COPY vault.caddy /etc/caddy/vault.caddy
COPY start.sh /start.sh
CMD ["/start.sh"]
