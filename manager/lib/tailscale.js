/*
 * Tailscale on this machine: how it is doing, the other devices on its
 * tailnet, and HTTPS addresses for the apps.
 *
 * Only this machine. Everything here goes through the daemon already running
 * on the host, the same way the `tailscale` command does, so there is no
 * Tailscale account token to make or keep. Settings that belong to the whole
 * tailnet -- who is on it, access rules, turning HTTPS certificates on -- stay
 * in Tailscale's admin console, and the panel links there rather than asking
 * for the keys to it.
 *
 * Both halves run in a throwaway container with the host's root mounted
 * read-only, like the media folder check and the status probe in host.js:
 *
 *   reading  -- the local API on the daemon's socket, with curl. Nothing to
 *               install, and it answers even where the command is missing.
 *   changing -- the host's own `tailscale` command, pointed at that socket.
 *               It is a static binary, so it runs inside the panel's image,
 *               and it is always the version that matches the daemon. Writing
 *               the serve settings by hand would mean tracking a format that
 *               is Tailscale's to change.
 *
 * The socket is under /run, not /var/run: on the host one is a symlink to the
 * other, and inside the container that link points at the container's own.
 */

import { run } from './dockerctl.js';
import { loadAppsConfig } from './apps.js';
import { readEnvFile } from './store.js';

const SOCK = '/host/run/tailscale/tailscaled.sock';
const IMAGE = 'quickstart-home/manager:1';

/*
 * Which HTTPS port each app gets on this machine's Tailscale name.
 *
 * Nextcloud takes 443 so its address has no port in it -- that is the one
 * typed into file managers and phone apps. The rest get ports of their own,
 * not their usual ones: the usual ones already answer plain http over
 * Tailscale, and putting HTTPS on the same number would break every link and
 * bookmark that uses them.
 */
export const SERVE_APPS = [
    { key: 'nextcloud', label: 'Nextcloud', port: 443 },
    { key: 'jellyfin', label: 'Jellyfin', port: 8443 },
    { key: 'mealplan', label: 'Family Hub', port: 8444 },
    { key: 'panel', label: 'This panel', port: 8445 },
    { key: 'aliases', label: 'Email Aliases', port: 8446 },
];

let deps = { run };

/** Test seam: swap how commands are run. */
export function _setDeps(next) {
    deps = { ...deps, ...next };
}

/** Runs a shell script in a throwaway container that can see the host's files. */
function inHost(script, args = [], { timeoutMs = 30_000 } = {}) {
    return deps.run('docker', ['run', '--rm', '-v', '/:/host:ro', IMAGE, 'sh', '-c', script, 'sh', ...args], { timeoutMs });
}

const READ_SCRIPT = [
    `S=${SOCK}`,
    // Installed but stopped looks, from the socket alone, exactly like not
    // installed. The daemon's binary tells them apart.
    'D=0; for b in /host/usr/sbin/tailscaled /host/usr/bin/tailscaled /host/usr/local/bin/tailscaled; do [ -e "$b" ] && D=1; done',
    'echo "installed=$D"',
    '[ -S "$S" ] || exit 0',
    'echo "---status"',
    'curl -s --max-time 5 --unix-socket "$S" http://local-tailscaled.sock/localapi/v0/status',
    'echo',
    'echo "---serve"',
    'curl -s --max-time 5 --unix-socket "$S" http://local-tailscaled.sock/localapi/v0/serve-config',
    'echo',
].join('\n');

// Found where the official packages and the install script put it.
const CLI_SCRIPT = [
    `S=${SOCK}`,
    'for b in /host/usr/bin/tailscale /host/usr/local/bin/tailscale /host/usr/sbin/tailscale; do',
    '  if [ -x "$b" ]; then exec "$b" --socket="$S" "$@"; fi',
    'done',
    'echo "The tailscale command was not found on this machine." >&2',
    'exit 127',
].join('\n');

const cli = (args, opts) => inHost(CLI_SCRIPT, args, opts);

/** Splits the read script's output into its parts. */
export function parseProbe(stdout) {
    const text = String(stdout ?? '');
    const installed = /installed=1/.test(text);
    const part = (name) => {
        const m = text.split(`---${name}\n`)[1];
        if (m === undefined) return undefined;
        const body = m.split('\n---')[0].trim();
        if (!body) return null;
        try {
            return JSON.parse(body);
        } catch {
            return null;
        }
    };
    return { installed, status: part('status'), serve: part('serve') };
}

// Go's zero time, which is what LastSeen holds for a device that is online
// now or has never been seen.
const realTime = (t) => (t && !String(t).startsWith('0001-') ? t : null);

const firstLabel = (dnsName) => String(dnsName ?? '').replace(/\.$/, '').split('.')[0] || null;
const ipv4 = (ips = []) => ips.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) ?? null;
const ipv6 = (ips = []) => ips.find((a) => a.includes(':')) ?? null;

function device(node, users, self = false) {
    const dnsName = String(node.DNSName ?? '').replace(/\.$/, '') || null;
    // The MagicDNS label is the name: it is what the device answers to, and
    // what the admin console shows. HostName is whatever the OS calls itself,
    // which on an iPhone is "localhost".
    const name = firstLabel(dnsName) || node.HostName || 'unknown';
    let connection = null;
    if (!self && node.Online) {
        if (node.CurAddr) connection = 'direct';
        else if (node.Relay) connection = `relayed (${node.Relay})`;
    }
    return {
        id: node.ID ?? node.PublicKey ?? name,
        name,
        hostName: node.HostName ?? null,
        dnsName,
        os: node.OS ?? null,
        ip: ipv4(node.TailscaleIPs),
        ipv6: ipv6(node.TailscaleIPs),
        online: self ? true : Boolean(node.Online),
        lastSeen: realTime(node.LastSeen),
        connection,
        owner: users?.[String(node.UserID)]?.LoginName ?? null,
        exitNode: Boolean(node.ExitNode),
        // Offered as an exit node and approved in the admin console.
        exitNodeOption: Boolean(node.ExitNodeOption),
        keyExpiry: realTime(node.KeyExpiry),
        self,
    };
}

/**
 * What Tailscale serves on each HTTPS port, read out of its serve settings:
 * { 443: { target: 'http://127.0.0.1:8081', funnel: false }, ... }.
 *
 * Only the simple case is understood -- one proxy at "/" -- because that is
 * all the panel makes. Anything else on a port is reported as there, with no
 * target, so the panel knows to leave it alone.
 */
export function servedPorts(serve, dnsName) {
    const out = {};
    if (!serve || typeof serve !== 'object') return out;
    for (const [hostPort, web] of Object.entries(serve.Web ?? {})) {
        const i = hostPort.lastIndexOf(':');
        const host = hostPort.slice(0, i);
        const port = Number(hostPort.slice(i + 1));
        // Serve settings can also hold Tailscale Services, under names other
        // than this machine's own. Those are not this machine's to show.
        if (dnsName && host !== dnsName) continue;
        const handlers = web?.Handlers ?? {};
        const paths = Object.keys(handlers);
        const root = handlers['/'];
        out[port] = {
            target: paths.length === 1 && root?.Proxy ? root.Proxy : null,
            other: paths.length !== 1 || !root?.Proxy,
            funnel: Boolean(serve.AllowFunnel?.[hostPort]),
        };
    }
    // A port forwarded as raw TCP is just as taken.
    for (const [port, tcp] of Object.entries(serve.TCP ?? {})) {
        if (!out[port] && !tcp?.HTTPS) out[Number(port)] = { target: null, other: true, funnel: false };
    }
    return out;
}

/** The local port each app is reachable on, or why it cannot be served. */
function appPorts() {
    const cfg = loadAppsConfig();
    const env = readEnvFile();
    const port = (key) => (cfg[key]?.publish?.web ? Number(cfg[key].hostPort) || null : null);
    return {
        nextcloud: port('nextcloud'),
        jellyfin: port('jellyfin'),
        mealplan: port('mealplan'),
        aliases: port('aliases'),
        panel: Number(env.GUI_PORT) || 8420,
    };
}

const urlFor = (dnsName, port) => `https://${dnsName}${port === 443 ? '' : `:${port}`}`;

let cache = { at: 0, value: null };
const TTL_MS = 15_000;

export function forget() {
    cache = { at: 0, value: null };
}

/**
 * Everything the Tailscale tab shows, in one read.
 *
 * `installed`/`running` say which of the three starting points this is: not
 * on this machine, on it but signed out or stopped, or up.
 */
export async function status({ force = false } = {}) {
    if (!force && cache.value && Date.now() - cache.at < TTL_MS) return cache.value;

    let probe;
    try {
        const { stdout } = await inHost(READ_SCRIPT, [], { timeoutMs: 20_000 });
        probe = parseProbe(stdout);
    } catch (err) {
        return { installed: false, running: false, error: `Could not ask Tailscale: ${err.message}` };
    }

    const s = probe.status;
    const value = {
        installed: probe.installed || Boolean(s),
        running: s?.BackendState === 'Running',
        state: s?.BackendState ?? null,
        version: String(s?.Version ?? '').split('-')[0] || null,
        // Only set while it waits for somebody to sign in.
        authURL: s?.AuthURL || null,
    };
    if (!s?.Self) {
        cache = { at: Date.now(), value };
        return value;
    }

    const users = s.User ?? {};
    const self = device(s.Self, users, true);
    const tailnet = s.CurrentTailnet ?? {};
    value.self = self;
    value.account = users[String(s.Self.UserID)]?.LoginName ?? tailnet.Name ?? null;
    value.tailnet = tailnet.Name ?? null;
    value.magicDNS = Boolean(tailnet.MagicDNSEnabled);
    value.health = (s.Health ?? []).filter(Boolean);
    // CertDomains is filled in once HTTPS certificates are on for the tailnet,
    // which is a switch in the admin console and the one thing this cannot do.
    value.https = { enabled: Array.isArray(s.CertDomains) && s.CertDomains.length > 0, domain: s.CertDomains?.[0] ?? null };

    // Mullvad's exit nodes are peers too, once a device has the add-on: a few
    // hundred of them, one per city and server. They are locations to pick on
    // a phone, not devices of yours, so they are counted and not listed.
    const isMullvad = (p) => /\.mullvad\.ts\.net\.?$/.test(String(p.DNSName ?? ''));
    const peers = Object.values(s.Peer ?? {});
    value.mullvadLocations = peers.filter(isMullvad).length;
    value.devices = [
        self,
        ...peers
            .filter((p) => !isMullvad(p))
            .map((p) => device(p, users))
            .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name)),
    ];

    // This machine sending its own internet traffic through an exit node. On
    // a server that is almost never wanted: the Cloudflare connector, image
    // pulls and every app's outgoing traffic go out through it too.
    const exit = s.ExitNodeStatus;
    if (exit?.ID) {
        const node = peers.find((p) => p.ID === exit.ID);
        value.exitNode = {
            name: node ? (isMullvad(node) ? String(node.DNSName).split('.')[0] : device(node, users).name) : exit.ID,
            mullvad: Boolean(node && isMullvad(node)),
            online: Boolean(exit.Online),
        };
    }

    const served = servedPorts(probe.serve, self.dnsName);
    const ports = appPorts();
    value.serve = SERVE_APPS.map((app) => {
        const local = ports[app.key];
        const there = served[app.port];
        const target = local ? `http://127.0.0.1:${local}` : null;
        // Ours: one proxy to this machine's loopback, on the port this app is
        // given. Anything else on that port was set up by hand and stays.
        const ours = Boolean(there?.target?.startsWith('http://127.0.0.1:'));
        const entry = {
            key: app.key,
            label: app.label,
            port: app.port,
            localPort: local,
            on: ours,
            // Pointing at a port the app is no longer on, after it was moved.
            stale: ours && target !== null && there.target !== target,
            // On, but the app's network port has since been turned off, so
            // the address has nothing to reach.
            broken: ours && target === null,
            funnel: Boolean(there?.funnel),
            url: self.dnsName ? urlFor(self.dnsName, app.port) : null,
            blocked: null,
        };
        if (there && !ours) {
            entry.blocked = `Port ${app.port} is already used by something else set up with tailscale serve${there.target ? ` (${there.target})` : ''}. The panel leaves it alone.`;
        } else if (!local && !ours) {
            entry.blocked = `${app.label} is not on a port of this machine, so there is nothing to point HTTPS at. Turn on its network port in its settings first.`;
        }
        return entry;
    });

    cache = { at: Date.now(), value };
    return value;
}

class TailscaleError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

const commandError = (err) =>
    String(err.stderr || err.stdout || err.message || '')
        .trim()
        .split('\n')
        .filter(Boolean)
        .slice(-3)
        .join(' ');

/**
 * Turns HTTPS on for one app: https://<this machine>.<tailnet>.ts.net[:port]
 * goes to the app's port on this machine.
 *
 * Tailscale fetches and renews the certificate itself, and keeps the setting
 * across reboots. It adds X-Forwarded-Proto on the way through, which is how
 * Nextcloud -- trusting the docker gateway the request arrives from -- knows
 * to make https links rather than http ones.
 */
export async function serveOn(key, onLine = () => {}) {
    const st = await status({ force: true });
    if (!st.running) throw new TailscaleError('Tailscale is not running on this machine.', 409);
    if (!st.https?.enabled) {
        throw new TailscaleError('HTTPS certificates are not on for your tailnet yet. Turn them on in the admin console first (the steps are on this page).', 409);
    }
    const app = st.serve.find((a) => a.key === key);
    if (!app) throw new TailscaleError('There is no such app.', 404);
    if (app.blocked) throw new TailscaleError(app.blocked, 409);

    const target = `http://127.0.0.1:${app.localPort}`;
    onLine(`Serving ${target} at ${app.url}`);
    try {
        // --bg keeps it after this command exits, and across reboots. --yes so
        // it never stops to ask a question there is nobody here to answer.
        const { stdout } = await cli(['serve', '--bg', '--yes', `--https=${app.port}`, target], { timeoutMs: 60_000 });
        for (const line of String(stdout).split('\n').filter(Boolean)) onLine(line);
    } catch (err) {
        throw new TailscaleError(`Tailscale would not set that up: ${commandError(err)}`, 502);
    } finally {
        forget();
    }
    onLine(`${app.label} is at ${app.url}. The first visit can take a few seconds while Tailscale gets its certificate.`);
    return { url: app.url };
}

/** Turns it off again. Only ever removes a setting the panel would have made. */
export async function serveOff(key, onLine = () => {}) {
    const st = await status({ force: true });
    const app = st.serve?.find((a) => a.key === key);
    if (!app) throw new TailscaleError('There is no such app.', 404);
    if (!app.on) return { removed: false };
    onLine(`Removing ${app.url}`);
    try {
        await cli(['serve', '--yes', `--https=${app.port}`, 'off'], { timeoutMs: 60_000 });
    } catch (err) {
        throw new TailscaleError(`Tailscale would not remove it: ${commandError(err)}`, 502);
    } finally {
        forget();
    }
    return { removed: true };
}

/**
 * Re-points any HTTPS address still aimed at a port its app has moved off.
 * Called on the panel's periodic tick, so changing an app's port does not
 * leave its Tailscale address answering with an error.
 */
export async function reconcile(log = () => {}) {
    const st = await status({ force: true });
    if (!st.running || !st.https?.enabled) return;
    for (const app of st.serve ?? []) {
        if (!app.stale) continue;
        try {
            await cli(['serve', '--bg', '--yes', `--https=${app.port}`, `http://127.0.0.1:${app.localPort}`], { timeoutMs: 60_000 });
            log(`tailscale      : ${app.label} moved to port ${app.localPort}; its HTTPS address follows`);
        } catch (err) {
            log(`tailscale      : could not re-point ${app.label}: ${commandError(err)}`);
        }
    }
    forget();
}

// ------------------------------------------------- Tailscale itself, here --

/*
 * Installing, switching on and off, signing in and out, and uninstalling
 * Tailscale on this machine -- for anyone who would rather not have it, or
 * wants it off for a while.
 *
 * These change the host itself rather than a container, so they run in the
 * host's own namespaces: a privileged throwaway container that joins those
 * of the host's first process (nsenter), so it has the host's package
 * manager, systemd and files. The panel holds the Docker socket, so this is
 * nothing it could not already do; it is only ever done when asked.
 */
function onHost(script, onLine, { timeoutMs = 10 * 60_000 } = {}) {
    return deps.run(
        'docker',
        // The panel's init is not PID 1 there, and would say so on every line.
        ['run', '--rm', '--privileged', '--pid=host', '--net=host', '-e', 'TINI_SUBREAPER=1', IMAGE, 'nsenter', '-t', '1', '-m', '-u', '-i', '-n', '-p', '--', 'sh', '-c', script],
        { onLine, timeoutMs },
    );
}

const hostStep = async (script, onLine, failure) => {
    try {
        await onHost(script, onLine);
    } catch (err) {
        throw new TailscaleError(`${failure}: ${commandError(err)}`, 502);
    } finally {
        forget();
    }
};

// Signing in: Tailscale hands out a link, which the page shows (status()
// reads it back as authURL). `login` waits for somebody to open it, so it is
// given a little while and then left; the daemon keeps the link.
const LOGIN = 'timeout 20 tailscale login 2>&1 || true';

const INSTALL_SCRIPT = `set -e
if command -v tailscaled >/dev/null 2>&1; then
  echo "Tailscale is already installed."
else
  echo "Installing Tailscale with its official installer (tailscale.com/install.sh)"
  if command -v curl >/dev/null 2>&1; then curl -fsSL https://tailscale.com/install.sh | sh
  elif command -v wget >/dev/null 2>&1; then wget -qO- https://tailscale.com/install.sh | sh
  else echo "This machine has neither curl nor wget to download the installer with."; exit 1
  fi
fi
systemctl enable --now tailscaled 2>/dev/null || true
${LOGIN}`;

const UNINSTALL_SCRIPT = `set -e
if command -v tailscale >/dev/null 2>&1; then
  echo "Signing this machine out of Tailscale"
  tailscale logout 2>/dev/null || true
fi
systemctl disable --now tailscaled 2>/dev/null || true
if command -v dpkg >/dev/null 2>&1 && dpkg -s tailscale >/dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive apt-get purge -y tailscale
  rm -f /etc/apt/sources.list.d/tailscale.list /usr/share/keyrings/tailscale-archive-keyring.gpg
elif command -v rpm >/dev/null 2>&1 && rpm -q tailscale >/dev/null 2>&1; then
  if command -v dnf >/dev/null 2>&1; then dnf remove -y tailscale; else yum remove -y tailscale; fi
  rm -f /etc/yum.repos.d/tailscale.repo
elif command -v pacman >/dev/null 2>&1 && pacman -Q tailscale >/dev/null 2>&1; then
  pacman -Rns --noconfirm tailscale
elif command -v apk >/dev/null 2>&1 && apk info -e tailscale >/dev/null 2>&1; then
  apk del tailscale
elif command -v snap >/dev/null 2>&1 && snap list tailscale >/dev/null 2>&1; then
  snap remove tailscale
else
  echo "Tailscale is here, but not from a package this panel knows how to remove. Remove it the way it was put on."
  exit 1
fi
rm -rf /var/lib/tailscale
echo "Tailscale is no longer on this machine."`;

/** Puts Tailscale on this machine and starts signing it in. */
export async function install(onLine = () => {}) {
    await hostStep(INSTALL_SCRIPT, onLine, 'Tailscale could not be installed');
    onLine('Installed. Open the sign-in link on the Tailscale page to put this machine on your tailnet.');
}

/** Switches it on (it remembers how it was set up) or off (it stays signed in, and off across restarts). */
export async function setRunning(on, onLine = () => {}) {
    const st = await status({ force: true });
    if (!st.installed) throw new TailscaleError('Tailscale is not installed on this machine.', 409);
    if (on) {
        // Signed out: switching on means signing in.
        if (st.state === 'NeedsLogin') return signIn(onLine);
        // A plain `up`, with no flags, turns it on and changes nothing else.
        await hostStep('timeout 30 tailscale up', onLine, 'Tailscale would not turn on');
        onLine('Tailscale is on.');
    } else {
        await hostStep('tailscale down', onLine, 'Tailscale would not turn off');
        onLine('Tailscale is off. It stays signed in, and stays off after a restart until it is turned on here.');
    }
}

export async function signIn(onLine = () => {}) {
    await hostStep(`systemctl start tailscaled 2>/dev/null || true\n${LOGIN}`, onLine, 'Could not start signing in');
    onLine('Open the sign-in link on the Tailscale page.');
}

export async function signOut(onLine = () => {}) {
    await hostStep('tailscale logout', onLine, 'Tailscale would not sign out');
    onLine('Signed out. This machine is off your tailnet until it is signed in again.');
}

/** Takes Tailscale off this machine: signed out, the package, its package source and its settings. */
export async function uninstall(onLine = () => {}) {
    await hostStep(UNINSTALL_SCRIPT, onLine, 'Tailscale could not be uninstalled');
}
