import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { MANIFEST, README, verifier } from './backup-run.js';
import { docker } from './dockerctl.js';
import { CONF_DIR, STACK_HOST, STACK_LOCAL } from './paths.js';
import { readEnvFile, updateEnvFile } from './store.js';

/*
 * Backups of everything the panel and its apps need to be put back: the
 * panel's settings and secrets (.env, conf/), Nextcloud's database and
 * config, and the data of Jellyfin, Family Hub, Email Aliases and the password
 * vault. Not Nextcloud's files themselves (they reach the family's devices,
 * and the drive, through Nextcloud's own sync), nor caches.
 *
 * To a drive, to a QSH folder in Nextcloud, or to a drive every night at 3 AM.
 * Each destination holds one backup, kept current: a source that changed is
 * packed again and swapped in, one that did not is left as it is, and a night
 * with no changes writes nothing. Everything is encrypted with the family's
 * backup passphrase, in the format the openssl command reads.
 *
 * Safe by construction, because a backup once cost this house a drive's worth
 * of files: it writes only inside its own folder ("QSH Backup" on a drive,
 * "QSH" in Nextcloud), only files it names itself, and the one thing it ever
 * removes is a file of its own that its last manifest named and this one does
 * not. Nothing is mirrored from anywhere, and nothing else is touched.
 */

const FILE = path.join(CONF_DIR, 'backups.json');
const TMP = path.join(CONF_DIR, '.backup-tmp');
const IMAGE = 'quickstart-home/manager:1';
const DRIVE_FOLDER = 'QSH Backup';
const NC_FOLDER = 'QSH';
const SEARCH_ROOTS = ['/media', '/run/media', '/mnt'];

export class BackupError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

// ------------------------------------------------------------- settings --

const DEFAULTS = { nextcloudUser: 'VictorResto', nightly: { enabled: false, anchor: null, tz: 'UTC' }, last: {}, nightlyDate: null };

export function loadConfig() {
    try {
        const c = JSON.parse(fs.readFileSync(FILE, 'utf8'));
        return { ...DEFAULTS, ...c, nightly: { ...DEFAULTS.nightly, ...(c.nightly ?? {}) }, last: c.last ?? {} };
    } catch {
        return structuredClone(DEFAULTS);
    }
}

function saveConfig(c) {
    fs.mkdirSync(CONF_DIR, { recursive: true });
    fs.writeFileSync(FILE, `${JSON.stringify(c, null, 2)}\n`, { mode: 0o600 });
}

const passphrase = () => String(readEnvFile().BACKUP_PASSPHRASE || '');
export const passphraseSet = () => passphrase().length >= 12;

export function setPassphrase(value) {
    const p = String(value ?? '');
    if (p.length < 12) throw new BackupError('Use at least 12 characters: this is all that keeps a lost drive unreadable.');
    if (p.length > 200) throw new BackupError('That is longer than 200 characters.');
    if (/[\r\n]/.test(p)) throw new BackupError('A passphrase cannot have a line break in it.');
    updateEnvFile({ BACKUP_PASSPHRASE: p });
}

export function status() {
    const c = loadConfig();
    return { passphraseSet: passphraseSet(), nextcloudUser: c.nextcloudUser, nightly: c.nightly, last: c.last };
}

// --------------------------------------------------------- destinations --

/*
 * Drives plugged in now, with their room. Looked for where desktop Linux
 * mounts removable media, through a throwaway container with the host's root
 * read-only. Folders on the internal disk (/media itself, a mount point whose
 * drive is unplugged) share its filesystem and are left out, as are optical
 * discs and other read-only kinds.
 */
export async function listDrives() {
    const script =
        `root_fs=$(df -P /host 2>/dev/null | awk 'NR==2 {print $1}')\n` +
        SEARCH_ROOTS.map(
            (r) => `
        for d in /host${r}/*/ /host${r}/*/*/; do
          [ -d "$d" ] || continue
          case "$d" in */lost+found/) continue;; esac
          set -- $(df -PT "$d" 2>/dev/null | awk 'NR==2 {print $1" "$2}')
          [ "$1" = "$root_fs" ] && continue
          case "$2" in iso9660|udf|squashfs|tmpfs|devtmpfs|overlay) continue;; esac
          df -P -k "$d" 2>/dev/null | awk -v p="$d" 'NR==2 {print p"\\t"$2"\\t"$4}'
        done`,
        ).join('\n');
    try {
        const { stdout } = await docker(['run', '--rm', '--network', 'none', '-v', '/:/host:ro', IMAGE, 'sh', '-c', script], { timeoutMs: 30_000 });
        const seen = new Set();
        const out = [];
        for (const line of stdout.split('\n')) {
            const [raw, totalK, freeK] = line.split('\t');
            if (!raw || !totalK) continue;
            const p = raw.replace(/^\/host/, '').replace(/\/+$/, '');
            if (!p || seen.has(p)) continue;
            seen.add(p);
            out.push({ path: p, name: path.basename(p), total: Number(totalK) * 1024, free: Number(freeK) * 1024 });
        }
        return out;
    } catch {
        return [];
    }
}

async function driveTarget(anchor) {
    const drives = await listDrives();
    const drive = drives.find((d) => d.path === anchor);
    if (!drive) throw new BackupError('That drive is not plugged in. Plug it in, or pick another.', 409);
    const { stdout } = await docker(['run', '--rm', '--network', 'none', '-v', `${drive.path}:/dest-root`, IMAGE, 'stat', '-c', '%u %g', '/dest-root'], {
        timeoutMs: 30_000,
    });
    const [uid, gid] = stdout.trim().split(/\s+/);
    return {
        kind: 'drive',
        label: drive.name,
        where: `${drive.path}/${DRIVE_FOLDER}`,
        mounts: ['-v', `${drive.path}:/dest-root`, '-v', '/:/host:ro'],
        env: ['-e', 'DEST_GUARD=1'],
        dest: `/dest-root/${DRIVE_FOLDER}`,
        uid,
        gid,
    };
}

const NC_CONTAINER = 'quickstart-home-nextcloud';
const occ = (args, opts = {}) => docker(['exec', '-u', 'www-data', NC_CONTAINER, 'php', 'occ', ...args], { timeoutMs: 5 * 60_000, ...opts });

/** The Nextcloud accounts a backup can go to. */
export async function nextcloudUsers() {
    try {
        const { stdout } = await occ(['user:list', '--output=json'], { timeoutMs: 30_000 });
        return Object.entries(JSON.parse(stdout)).map(([id, name]) => ({ id, name }));
    } catch {
        return [];
    }
}

async function nextcloudTarget(user) {
    const users = await nextcloudUsers();
    if (!users.length) throw new BackupError('Nextcloud is not running, so nothing can be put in it.', 409);
    const u = users.find((x) => x.id === user);
    if (!u || !/^[A-Za-z0-9._@-]+$/.test(u.id)) throw new BackupError('Pick one of the Nextcloud accounts.');
    return {
        kind: 'nextcloud',
        label: `${u.name}'s Nextcloud`,
        user: u.id,
        where: `${u.id}/files/${NC_FOLDER}`,
        mounts: ['-v', 'quickstart-home-nextcloud-data:/ncdata'],
        env: [],
        dest: `/ncdata/data/${u.id}/files/${NC_FOLDER}`,
        // Nextcloud's own user, so the files are its to show and sync.
        uid: '33',
        gid: '33',
    };
}

// -------------------------------------------------------------- sources --

const volumeExists = async (name) => {
    try {
        await docker(['volume', 'inspect', name], { timeoutMs: 15_000 });
        return true;
    } catch {
        return false;
    }
};

const running = async (name) => {
    try {
        const { stdout } = await docker(['inspect', '-f', '{{.State.Running}}', name], { timeoutMs: 15_000 });
        return stdout.trim() === 'true';
    } catch {
        return false;
    }
};

/*
 * What a backup holds. `pause` is a container frozen for the moment its data
 * is read, so a database is never copied half-written; the JSON stores are
 * written whole and renamed, and are safe to read at any time.
 */
const SOURCES = [
    // Not its own record of backups, which changes on every run and would make every night look changed.
    { name: 'panel', label: 'The panel’s settings and passwords', bind: STACK_HOST, include: ['.env', 'conf'], exclude: ['conf/.backup-tmp', 'conf/backups.json'] },
    { name: 'nextcloud-database', label: 'Nextcloud’s database', dump: true },
    { name: 'nextcloud-config', label: 'Nextcloud’s settings', volume: 'quickstart-home-nextcloud-data', include: ['config'] },
    { name: 'jellyfin', label: 'Jellyfin’s library and settings', volume: 'quickstart-home-jellyfin-config', exclude: ['log', 'cache'], pause: 'quickstart-home-jellyfin' },
    { name: 'family-hub', label: 'Family Hub', volume: 'quickstart-home-mealplan-data' },
    { name: 'email-aliases', label: 'Email Aliases', volume: 'quickstart-home-aliases-data' },
    { name: 'passwords', label: 'The password vault', volume: 'quickstart-home-vaultwarden-data', exclude: ['icon_cache'], pause: 'quickstart-home-vaultwarden' },
    { name: 'passwords-certificate', label: 'The vault’s certificate', volume: 'quickstart-home-vault-caddy-data' },
    { name: 'mullvad', label: 'The Mullvad exit node’s sign-in', volume: 'quickstart-home-mullvad-tailscale' },
];

export const sourceLabels = () => SOURCES.map(({ name, label }) => ({ name, label }));

// ------------------------------------------------------------ the run ----

const helper = (target, extra, cmd, { env = {}, input } = {}) =>
    docker(['run', '--rm', '-i', '--network', 'none', ...target.mounts, ...target.env, ...extra, IMAGE, 'node', '/app/lib/backup-run.js', ...cmd], {
        timeoutMs: 60 * 60_000,
        env,
        input,
    });

const readme = (target, files) => `Quick Start Home backup
=======================

Made ${new Date().toString()}, into ${target.where}.
Each .tar.gz.enc file is one part, encrypted with your backup passphrase.

  ${files.map((f) => `${f.file.padEnd(34)} ${f.label}`).join('\n  ')}

To open one, on a Mac or Linux (the passphrase is asked for):

  openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -md sha256 \\
      -in passwords.tar.gz.enc -out passwords.tar.gz
  tar xzf passwords.tar.gz

Putting one back
----------------
Each archive is the contents of that app's Docker volume (panel.tar.gz holds
.env and conf/ from the install folder, ~/.quickstart-home). With the app
stopped in the panel, unpack it into the volume, for example:

  docker run --rm -v quickstart-home-vaultwarden-data:/data -v "$PWD":/in alpine \\
      sh -c 'cd /data && tar xzf /in/passwords.tar.gz'

Nextcloud's database goes back with:

  docker exec -i quickstart-home-nextcloud-db sh -c \\
      'mariadb -uroot -p"$MARIADB_ROOT_PASSWORD"' < nextcloud.sql

(after unpacking nextcloud-database.tar.gz to get nextcloud.sql).

Without the passphrase these files cannot be opened by anyone.
`;

/* Nextcloud's database, dumped to a file the helper can pack, or null when there is none. */
async function dumpDatabase(onLine) {
    if (!(await running('quickstart-home-nextcloud-db'))) return null;
    onLine('Dumping Nextcloud’s database...');
    fs.rmSync(TMP, { recursive: true, force: true });
    fs.mkdirSync(path.join(TMP, 'nextcloud-database'), { recursive: true });
    const inside = '/tmp/qsh-backup-nextcloud.sql';
    await docker(
        ['exec', 'quickstart-home-nextcloud-db', 'sh', '-c', `MYSQL_PWD="$MARIADB_ROOT_PASSWORD" mariadb-dump -uroot --single-transaction --skip-dump-date --all-databases > ${inside}`],
        { timeoutMs: 30 * 60_000 },
    );
    try {
        await docker(['cp', `quickstart-home-nextcloud-db:${inside}`, path.join(TMP, 'nextcloud-database', 'nextcloud.sql')], { timeoutMs: 30 * 60_000 });
    } finally {
        await docker(['exec', 'quickstart-home-nextcloud-db', 'rm', '-f', inside], { timeoutMs: 60_000 }).catch(() => {});
    }
    return `${STACK_HOST}/conf/.backup-tmp/nextcloud-database`;
}

/**
 * One backup to one place. `target` is { kind: 'drive', anchor } or
 * { kind: 'nextcloud', user }. A nightly run with nothing changed writes
 * nothing at all.
 */
export async function run(where, onLine = () => {}, { nightly = false } = {}) {
    const pass = passphrase();
    if (pass.length < 12) throw new BackupError('Set a backup passphrase first.', 409);
    const target = where.kind === 'nextcloud' ? await nextcloudTarget(where.user) : await driveTarget(where.anchor);
    return runTo(target, onLine, { pass, nightly });
}

/** The run itself, to a target already worked out. Separate so it can be tried on a test folder. */
export async function runTo(target, onLine, { pass, sources = SOURCES } = {}) {
    onLine(`Backing up to ${target.label} (${target.where}).`);

    const previous = JSON.parse((await helper(target, [], ['read', target.dest])).stdout || '{}');
    // A new passphrase means every part is written again, under it.
    const samePass = previous.salt && previous.verifier === verifier(pass, previous.salt);
    const salt = samePass ? previous.salt : crypto.randomBytes(16).toString('hex');
    const prior = new Map((samePass ? previous.files ?? [] : []).map((f) => [f.name, f]));

    const files = [];
    let changed = !samePass;
    try {
        for (const src of sources) {
            let mount;
            let fp = 'meta';
            if (src.dump) {
                const dir = await dumpDatabase(onLine);
                if (!dir) continue;
                mount = ['-v', `${dir}:/src:ro`];
                fp = 'content';
            } else if (src.bind) {
                mount = ['-v', `${src.bind}:/src:ro`];
            } else {
                if (!(await volumeExists(src.volume))) continue;
                mount = ['-v', `${src.volume}:/src:ro`];
            }
            const env = ['-e', 'BACKUP_PASSPHRASE', '-e', `FP=${fp}`];
            if (src.include) env.push('-e', `INCLUDE=${src.include.join('\n')}`);
            if (src.exclude) env.push('-e', `EXCLUDE=${src.exclude.join('\n')}`);
            const pause = src.pause && (await running(src.pause)) ? src.pause : null;
            if (pause) await docker(['pause', pause], { timeoutMs: 60_000 });
            let result;
            try {
                const { stdout } = await helper(target, [...mount, ...env], ['pack', src.name, target.dest, prior.get(src.name)?.fingerprint ?? ''], {
                    env: { BACKUP_PASSPHRASE: pass },
                });
                result = JSON.parse(stdout);
            } finally {
                if (pause) await docker(['unpause', pause], { timeoutMs: 60_000 }).catch(() => {});
            }
            if (!result.skipped) changed = true;
            onLine(`  ${src.label}: ${result.skipped ? 'unchanged' : `saved (${Math.max(1, Math.round((result.size ?? 0) / 1048576))} MB)`}`);
            files.push({ name: src.name, label: src.label, file: result.file, fingerprint: result.fingerprint, size: result.size ?? prior.get(src.name)?.size ?? null });
        }
    } finally {
        fs.rmSync(TMP, { recursive: true, force: true });
    }

    // A part the last backup had and this one has not (an app since removed).
    if ([...prior.keys()].some((n) => !files.some((f) => f.name === n))) changed = true;
    if (!changed) {
        onLine('Nothing has changed since the last backup, so nothing was written.');
        return { target: target.where, changed: false };
    }
    const manifest = { version: 1, madeAt: new Date().toISOString(), salt, verifier: verifier(pass, salt), iterations: 600000, files };
    await helper(target, [], ['finish', target.dest, target.uid, target.gid], { input: JSON.stringify({ manifest, readme: readme(target, files) }) });
    if (target.kind === 'nextcloud') {
        onLine('Letting Nextcloud know about the new files...');
        await occ(['files:scan', `--path=/${target.user}/files/${NC_FOLDER}`]).catch((err) => onLine(`Nextcloud did not rescan the folder: ${err.message}`));
    }
    onLine(`Done: ${files.length} parts in ${target.where}.`);
    return { target: target.where, changed: true, files: files.length };
}

/** Remembers how a run went, for the page. */
export function record(kind, result) {
    const c = loadConfig();
    c.last = { ...c.last, [kind]: { at: new Date().toISOString(), ...result } };
    saveConfig(c);
}

export function setNextcloudUser(user) {
    const c = loadConfig();
    c.nextcloudUser = String(user ?? '');
    saveConfig(c);
}

export async function setNightly({ enabled, anchor, tz }) {
    const c = loadConfig();
    if (enabled) {
        const drives = await listDrives();
        if (!drives.some((d) => d.path === anchor)) throw new BackupError('Pick a drive that is plugged in.');
        if (!passphraseSet()) throw new BackupError('Set a backup passphrase first.', 409);
    }
    let zone = 'UTC';
    try {
        if (tz) {
            Intl.DateTimeFormat('en-US', { timeZone: tz });
            zone = tz;
        }
    } catch {
        zone = 'UTC';
    }
    c.nightly = { enabled: Boolean(enabled), anchor: enabled ? anchor : c.nightly.anchor, tz: zone };
    saveConfig(c);
    return status();
}

// ------------------------------------------------------------ the clock --

/* The date and hour now in the family's time zone, which the page told us. */
function localNow(tz) {
    const parts = Object.fromEntries(
        new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
            .formatToParts(new Date())
            .map((p) => [p.type, p.value]),
    );
    return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

/*
 * 3 AM where the family is, once a night. Checked every minute; a night the
 * machine was off is simply missed, rather than run at breakfast.
 */
export function startNightly(log, startJob) {
    const tick = () => {
        try {
            const c = loadConfig();
            if (!c.nightly.enabled || !c.nightly.anchor) return;
            const { date, hour } = localNow(c.nightly.tz || 'UTC');
            if (hour !== 3 || c.nightlyDate === date) return;
            c.nightlyDate = date;
            saveConfig(c);
            startJob(c.nightly.anchor);
        } catch (err) {
            log(`nightly backup : ${err.message}`);
        }
    };
    setInterval(tick, 60_000).unref();
}

export const _forTests = { localNow, MANIFEST, README };
