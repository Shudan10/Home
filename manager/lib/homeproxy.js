/*
 * The home front door: names that lead to an app only at home.
 *
 * A name published "home only" from Tunnel & domains gets a DNS record that
 * points at this machine's address on the home network rather than at the
 * tunnel. From anywhere else that address leads nowhere, so the app is only
 * reached on the home Wi-Fi, or over the router's VPN -- and never through
 * Cloudflare at all.
 *
 * To open without a port and over HTTPS, something on this machine has to
 * answer on 443 for those names. That is the vault's front door (vault/), the
 * Caddy that already serves the password vault on 443: one port, one door,
 * serving both. Its config is built when it starts (vault/start.sh) from the
 * vault's own site plus the file written here, and certificates come the
 * vault's way too, by DNS through Cloudflare -- Let's Encrypt never needs to
 * reach in. Like the vault, it answers only addresses on the home network.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadAppsConfig } from './apps.js';
import { compose, containerState, docker } from './dockerctl.js';
import { CONF_DIR } from './paths.js';

export const PROXY_CONTAINER = 'quickstart-home-vault-proxy';
const PROFILE = 'localnames';
const DIR = path.join(CONF_DIR, 'home-proxy');
const FILE = path.join(DIR, 'local.caddy');

/* One site in Caddy's own words. Names and addresses were checked when published (hostnameFor, customOrigin). */
function site(r) {
    const upstream = r.origin.startsWith('https://')
        ? `\treverse_proxy ${r.origin} {\n\t\t# Devices at home with HTTPS of their own almost always made the\n\t\t# certificate themselves; the hop being trusted is inside the house.\n\t\ttransport http {\n\t\t\ttls_insecure_skip_verify\n\t\t}\n\t}`
        : `\treverse_proxy ${r.origin}`;
    return [
        `${r.hostname} {`,
        '\t# Home only, whatever reaches the port: anything from outside the',
        "\t# private ranges (the home network, the router's VPN, Docker's own) is",
        '\t# dropped without an answer.',
        '\t@outside not remote_ip private_ranges',
        '\tabort @outside',
        '\ttls {',
        '\t\tdns cloudflare {env.LOCAL_CF_TOKEN}',
        '\t\t# As for the vault: no checking from here that the proof record',
        '\t\t# has appeared, since many home routers answer every DNS lookup',
        '\t\t# themselves and remember "no such record" from the first look.',
        '\t\tpropagation_delay 30s',
        '\t\tpropagation_timeout -1',
        '\t}',
        '\tencode zstd gzip',
        upstream,
        '}',
    ].join('\n');
}

/** Writes the home-only names out for the front door. True when what it says changed. */
export function write(routes) {
    const body = routes.length
        ? `# Written by the panel from Tunnel & domains: names published "home only".\n# Rewritten whenever they change, so edits here do not last.\n\n${routes.map(site).join('\n\n')}\n`
        : '';
    let was = null;
    try {
        was = fs.readFileSync(FILE, 'utf8');
    } catch {
        /* none yet */
    }
    if (was === body || (was === null && !body)) return false;
    fs.mkdirSync(DIR, { recursive: true });
    if (body) fs.writeFileSync(`${FILE}.tmp`, body, { mode: 0o644 });
    if (body) fs.renameSync(`${FILE}.tmp`, FILE);
    else fs.rmSync(FILE, { force: true });
    return true;
}

/**
 * Puts the front door in step with the home-only names: running while there
 * are any, restarted when they changed, and back to how Passwords leaves it
 * when there are none.
 */
export async function ensure(routes, onLine = () => {}) {
    const changed = write(routes);
    const state = await containerState(PROXY_CONTAINER).catch(() => ({ exists: false, running: false }));
    const passwordsOn = loadAppsConfig().passwords?.enabled === true;

    if (routes.length) {
        if (!state.running) onLine('Starting the home front door on port 443...');
        // Every time, not only when stopped: compose leaves a container that is
        // as it should be alone, and replaces one whose settings changed (a
        // new Cloudflare token after connecting again, say).
        await compose(['up', '-d', '--no-deps', 'vault-proxy'], { onLine, profile: PROFILE, timeoutMs: 20 * 60_000 });
        if (state.running && changed) {
            onLine('Restarting the home front door on its new names...');
            await docker(['restart', PROXY_CONTAINER], { timeoutMs: 120_000 });
        }
        if (changed) onLine('Its certificate comes from Let’s Encrypt through Cloudflare DNS, which takes a minute or so the first time.');
        return;
    }
    // None left. With Passwords on, the door is the vault's: it carries on,
    // without the names. With Passwords off, nothing needs it any more.
    if (!state.running) return;
    if (passwordsOn) {
        if (changed) await docker(['restart', PROXY_CONTAINER], { timeoutMs: 120_000 });
    } else {
        onLine('Nothing else uses the home front door, so it is stopped.');
        await docker(['stop', PROXY_CONTAINER], { timeoutMs: 120_000 }).catch(() => {});
    }
}
