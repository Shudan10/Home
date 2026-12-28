import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';

import * as cf from './cloudflare.js';
import { CONF_DIR } from './paths.js';
import { readEnvFile, updateEnvFile } from './store.js';

/*
 * The password vault's address: a name on the family's own domain that points
 * at this machine on the home network, and the Cloudflare token Caddy proves
 * the name with for its certificate.
 *
 * Home only, on purpose. The name's A record holds a private address, so from
 * the internet it leads nowhere; at home, or over the router's VPN, it is the
 * vault, with a real certificate. The vault is never offered to the tunnel.
 *
 * The token is the vault's own, and needs Zone › DNS › Edit and Zone › Zone ›
 * Read and nothing else. It is kept in .env (Caddy reads it from there) and
 * never sent back to the page.
 */

const FILE = path.join(CONF_DIR, 'passwords.json');
/* What marks the A record as the panel's, so it never changes one it did not make. */
const COMMENT = 'Quick Start Home password vault (home network only)';

export const PERMISSIONS = ['Zone › DNS › Edit', 'Zone › Zone › Read'];

export class VaultError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

const load = () => {
    try {
        return JSON.parse(fs.readFileSync(FILE, 'utf8'));
    } catch {
        return {};
    }
};
const save = (v) => {
    fs.mkdirSync(CONF_DIR, { recursive: true });
    fs.writeFileSync(FILE, `${JSON.stringify(v, null, 2)}\n`, { mode: 0o600 });
};

const token = () => (readEnvFile().VAULT_CF_TOKEN || '').trim();

/** Whether the vault can start: it needs its name and a token for the certificate. */
export function blockers() {
    const v = load();
    if (!token() || !v.hostname) return ['Set up its address first, under Passwords › Setup.'];
    return [];
}

/** Where things stand, for the page. Never the token. */
export function status() {
    const v = load();
    return {
        tokenSet: Boolean(token()),
        zones: v.zones ?? [],
        hostname: v.hostname ?? null,
        zoneId: v.zoneId ?? null,
        lanIp: v.lanIp ?? null,
        signups: (readEnvFile().VAULT_SIGNUPS_ALLOWED ?? 'true') !== 'false',
        permissions: PERMISSIONS,
    };
}

export async function connect(input) {
    const t = String(input ?? '').trim();
    if (!/^[A-Za-z0-9_-]{20,}$/.test(t)) throw new VaultError('That does not look like a Cloudflare API token.');
    const zones = await cf.listZones(t);
    if (!zones.length) throw new VaultError('That token cannot see any domains. Give it Zone › Zone › Read for yours.');
    updateEnvFile({ VAULT_CF_TOKEN: t });
    const v = { ...load(), zones: zones.map((z) => ({ id: z.id, name: z.name })) };
    // A new token that cannot see the vault's domain cannot prove its name
    // either: the address is forgotten, so the vault waits for a new one
    // rather than failing to renew its certificate weeks from now.
    if (v.zoneId && !zones.some((z) => z.id === v.zoneId)) {
        delete v.zoneId;
        delete v.zoneName;
        delete v.hostname;
        updateEnvFile({ VAULT_HOSTNAME: '' });
    }
    save(v);
    return status();
}

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** A private IPv4 address: the only kind this name may point at. */
function privateIPv4(ip) {
    if (!net.isIPv4(ip)) return false;
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/*
 * The vault's name, pointed at this machine's home address. DNS only (grey
 * cloud): Cloudflare's proxy cannot reach a private address, and the point is
 * that nothing outside can either.
 */
export async function setAddress({ zoneId, name, lanIp }) {
    const t = token();
    if (!t) throw new VaultError('Connect a Cloudflare token first.', 409);
    const v = load();
    const zone = (v.zones ?? []).find((z) => z.id === zoneId);
    if (!zone) throw new VaultError('Pick one of your domains.');
    const label = String(name ?? '').trim().toLowerCase();
    if (!LABEL.test(label)) throw new VaultError('The name is letters, numbers and dashes, like "vault".');
    const ip = String(lanIp ?? '').trim();
    if (!privateIPv4(ip)) throw new VaultError('Give this machine’s address on the home network, like 192.168.1.20.');
    const hostname = `${label}.${zone.name}`;

    const records = await recordsFor(t, zone.id, hostname);
    const existing = records.find(ours);
    // A TXT or MX on the same name lives beside an A record; an address of
    // somebody else's, or a CNAME, cannot.
    const clash = records.find((r) => r !== existing && ['A', 'AAAA', 'CNAME'].includes(r.type));
    if (clash) {
        throw new VaultError(
            `${hostname} already has a ${clash.type} record pointing at ${clash.content}. The panel will not replace a record it did not make: pick another name, or remove that one in Cloudflare first.`,
            409,
        );
    }
    const body = { type: 'A', name: hostname, content: ip, proxied: false, ttl: 300, comment: COMMENT };
    if (existing) {
        await cf.call(t, 'PATCH', `/zones/${zone.id}/dns_records/${existing.id}`, body);
    } else {
        await cf.call(t, 'POST', `/zones/${zone.id}/dns_records`, body);
    }
    // A new name: the old one's record goes, if it is still the panel's.
    if (v.hostname && v.hostname !== hostname && v.zoneId) await removeRecord(t, v.zoneId, v.hostname).catch(() => {});
    save({ ...v, zoneId: zone.id, zoneName: zone.name, hostname, lanIp: ip });
    updateEnvFile({ VAULT_HOSTNAME: hostname });
    return status();
}

/* Every record on a name: the first one alone is not always the panel's. */
const recordsFor = async (t, zoneId, hostname) =>
    (await cf.call(t, 'GET', `/zones/${zoneId}/dns_records?name.exact=${encodeURIComponent(hostname)}&per_page=50`)) ?? [];
const ours = (r) => r.type === 'A' && r.comment === COMMENT;

async function removeRecord(t, zoneId, hostname) {
    for (const r of (await recordsFor(t, zoneId, hostname)).filter(ours)) {
        await cf.call(t, 'DELETE', `/zones/${zoneId}/dns_records/${r.id}`);
    }
}

/** Forgets the name and the token, and takes away the A record if it is still the panel's. The vault's data is untouched. */
export async function disconnect() {
    const v = load();
    const t = token();
    if (t && v.hostname && v.zoneId) await removeRecord(t, v.zoneId, v.hostname).catch(() => {});
    save({});
    updateEnvFile({ VAULT_CF_TOKEN: '', VAULT_HOSTNAME: '' });
    return status();
}

export function setSignups(on) {
    updateEnvFile({ VAULT_SIGNUPS_ALLOWED: on ? 'true' : 'false' });
    return status();
}

/*
 * The certificate Caddy is serving, asked of it directly on the stack's
 * network: whether there is one yet, and until when. Let's Encrypt takes a
 * minute or two the first time.
 */
export function certificate() {
    const v = load();
    if (!v.hostname) return Promise.resolve(null);
    return new Promise((resolve) => {
        const socket = tls.connect({ host: 'vault-proxy', port: 443, servername: v.hostname, timeout: 5000 }, () => {
            const cert = socket.getPeerCertificate();
            socket.end();
            resolve({ ok: true, validTo: cert?.valid_to ? new Date(cert.valid_to).toISOString() : null, issuer: cert?.issuer?.O ?? null });
        });
        const fail = (err) => {
            socket.destroy();
            const why = /self.signed|unable to verify|UNABLE_TO_GET_ISSUER|internal error|handshake failure|alert/i.test(err.message)
                ? 'Caddy has not got its certificate yet. The first one takes a minute or two; the Passwords logs say how it is going.'
                : /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|timeout/i.test(err.message)
                  ? 'The vault is not running.'
                  : err.message;
            resolve({ ok: false, error: why });
        };
        socket.on('error', fail);
        socket.on('timeout', () => fail(new Error('timeout')));
    });
}

/*
 * A copy of the vault's data, as a .tar.gz streamed to `res`.
 *
 * Vaultwarden is stopped for the few seconds the copy takes, so its database
 * is never caught half-written, and started again after -- whatever happens
 * in between: the browser giving up half-way, the copy failing, or the copy
 * taking far too long. One backup at a time, so a second cannot start the
 * vault again while the first is still copying it. The website icons it
 * caches are left out; it fetches them again.
 */
let backingUp = false;
export const backupRunning = () => backingUp;

/** For a job about to touch the vault: waits out a backup in progress. */
export async function waitForBackup(onLine = () => {}) {
    if (!backingUp) return;
    onLine('Waiting for the vault backup being made to finish.');
    while (backingUp) await new Promise((r) => setTimeout(r, 1000));
}

const BACKUP_TIMEOUT_MS = 10 * 60_000;

export async function backup(res, { docker, container, wasRunning }) {
    if (backingUp) throw new VaultError('A backup is already being made.', 409);
    backingUp = true;
    try {
        if (wasRunning) await docker(['stop', '-t', '20', container], { timeoutMs: 60_000 });
        // Named, so it can be removed: killing `docker run` leaves the
        // container it started still copying.
        const helper = `quickstart-home-vault-backup-${Date.now()}`;
        await new Promise((resolve, reject) => {
            const child = spawn('docker', [
                'run', '--rm', '--name', helper, '--network', 'none',
                '--mount', 'type=volume,source=quickstart-home-vaultwarden-data,target=/data,readonly',
                'quickstart-home/manager:1',
                'tar', 'czf', '-', '-C', '/data', '--exclude=./icon_cache', '.',
            ]);
            let err = '';
            let settled = false;
            const done = (e) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (e) {
                    child.kill('SIGKILL');
                    // Gone before the vault is started again, so it never
                    // copies a database that is in use.
                    docker(['rm', '-f', helper], { timeoutMs: 30_000 })
                        .catch(() => {})
                        .finally(() => reject(e));
                } else resolve();
            };
            const timer = setTimeout(() => done(new Error('The backup took too long and was stopped.')), BACKUP_TIMEOUT_MS);
            child.stderr.on('data', (d) => (err += d));
            child.stdout.pipe(res, { end: false });
            // The browser went away: nothing reads the copy any more, so stop it.
            res.on('close', () => {
                if (!res.writableEnded) done(new Error('The download was cancelled.'));
            });
            child.on('error', done);
            child.on('close', (code) => done(code === 0 ? null : new Error(err.trim() || `tar exited ${code}`)));
        });
        res.end();
    } finally {
        try {
            if (wasRunning) await docker(['start', container], { timeoutMs: 60_000 }).catch(() => {});
        } finally {
            backingUp = false;
        }
    }
}
