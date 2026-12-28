# The password vault's front door: Caddy, serving Vaultwarden over HTTPS at a
# name on the family's own domain.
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
COPY Caddyfile /etc/caddy/Caddyfile
