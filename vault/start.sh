#!/bin/sh
# Builds Caddy's config each time the container starts, from two parts:
#
#  - the vault's own site (vault.caddy), when the vault has a name;
#  - the home-only names published from the Tunnel & domains page, which the
#    panel writes to conf/home-proxy/ in the install folder (mounted here
#    read-only at /etc/qsh).
#
# So this one front door on port 443 serves the vault, the home-only names, or
# both -- and with neither it simply waits. Written fresh at every start: the
# panel restarts this container whenever the names change.
set -eu
f=/tmp/Caddyfile
{
	printf '{\n\tadmin off\n}\n\n'
	if [ -n "${VAULT_HOSTNAME:-}" ]; then cat /etc/caddy/vault.caddy; fi
	printf '\nimport /etc/qsh/home-proxy/*.caddy\n'
} > "$f"
exec caddy run --config "$f" --adapter caddyfile
