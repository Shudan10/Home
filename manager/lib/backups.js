import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { MANIFEST, README, verifier } from './backup-run.js';
import { docker, run as run_, spawnLive } from './dockerctl.js';
import { CONF_DIR, STACK_HOST } from './paths.js';
import { readEnvFile, updateEnvFile } from './store.js';

/*
 * Backups of everything the panel and its apps need to be put back: the
 * panel's settings and secrets (.env, conf/), Nextcloud's database and
 * config, and the data of Jellyfin, Family Hub, Email Aliases and the password
 * vault. Not Nextcloud's files themselves (they reach the family's devices,
 * and the drive, through Nextcloud's own sync), nor caches.
 *
 * To a drive, to a "QSH Backup" folder in Nextcloud, or to a drive every night at 3 AM.
 * Each destination holds one backup, kept current: a source that changed is
 * packed again and swapped in, one that did not is left as it is, and a night
 * with no changes writes nothing. (Nextcloud's database usually has changed:
 * its background jobs write to it all day.) Everything is encrypted with the family's
 * backup passphrase, in the format the openssl command reads.
 *
 * Safe by construction, because a backup once cost this house a drive's worth
 * of files: it writes only inside its own folder ("QSH Backup" on a drive,
 * "QSH Backup" in Nextcloud), only files it names itself, never through a link, and
 * it deletes nothing -- not even its own parts. A part is only ever replaced
 * by a complete newer copy of itself; one that could not be saved this time,
 * or whose app is gone, keeps its last copy. Nothing is mirrored from
 * anywhere, and nothing else is touched.
 */

const FILE = path.join(CONF_DIR, 'backups.json');
const IMAGE = 'quickstart-home/manager:1';
const DRIVE_FOLDER = 'QSH Backup';
const NC_FOLDER = 'QSH Backup';
const SEARCH_ROOTS = ['/media', '/run/media', '/mnt'];

export class BackupError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

// ------------------------------------------------------------- settings --

const DEFAULTS = {
    nextcloudUser: 'VictorResto',
    // Every night at 3 AM: to a drive, and (separately) to Nextcloud.
    nightly: { enabled: false, anchor: null, tz: 'UTC' },
    nightlyNextcloud: { enabled: false, user: null, tz: 'UTC' },
    last: {},
    nightlyDate: null,
    nightlyNextcloudDate: null,
};

export function loadConfig() {
    try {
        const c = JSON.parse(fs.readFileSync(FILE, 'utf8'));
        return {
            ...DEFAULTS,
            ...c,
            nightly: { ...DEFAULTS.nightly, ...(c.nightly ?? {}) },
            nightlyNextcloud: { ...DEFAULTS.nightlyNextcloud, ...(c.nightlyNextcloud ?? {}) },
            last: c.last ?? {},
        };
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
    return { passphraseSet: passphraseSet(), nextcloudUser: c.nextcloudUser, nightly: c.nightly, nightlyNextcloud: c.nightlyNextcloud, last: c.last };
}

// --------------------------------------------------------- destinations --

/*
 * Drives plugged in now, with their room. Looked for where desktop Linux
 * mounts removable media, through a throwaway container with the host's root
 * read-only. Only real mount points: a folder on the internal disk (/media
 * itself, or a mount point whose drive is unplugged) shares its filesystem
 * and is left out, and so is a plain folder on a drive (its device is the
 * same as the folder above it). Optical discs and the like are left out too.
 */
export async function listDrives() {
    const script =
        `root_fs=$(df -P /host 2>/dev/null | awk 'NR==2 {print $1}')\n` +
        SEARCH_ROOTS.map(
            (r) => `
        for d in /host${r}/*/ /host${r}/*/*/; do
          [ -d "$d" ] || continue
          case "$d" in */lost+found/) continue;; esac
          [ "$(stat -c %d "$d")" = "$(stat -c %d "$d/..")" ] && continue
          set -- $(df -PT "$d" 2>/dev/null | awk 'NR==2 {print $1" "$2}')
          [ "$1" = "$root_fs" ] && continue
          case "$2" in iso9660|udf|squashfs|tmpfs|devtmpfs|overlay) continue;; esac
          df -P -k "$d" 2>/dev/null | awk -v p="$d" 'NR==2 {print p"\\t"$2"\\t"$4}'
        done`,
        ).join('\n');
    try {
        const { stdout } = await docker(['run', '--rm', '--network', 'none', '--mount', 'type=bind,src=/,dst=/host,readonly', IMAGE, 'sh', '-c', script], { timeoutMs: 30_000 });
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

/*
 * --mount, never -v, for anything on the host: -v makes a missing folder,
 * which for a drive unplugged a moment ago is an empty folder on the internal
 * disk where its mount point was -- and the drive then comes back somewhere
 * else. --mount refuses instead.
 */
const bind = (src, dst, readonly = false) => ['--mount', `type=bind,src=${src},dst=${dst}${readonly ? ',readonly' : ''}`];
const vol = (name, dst, readonly = false) => ['--mount', `type=volume,src=${name},dst=${dst}${readonly ? ',readonly' : ''}`];

async function driveTarget(anchor) {
    const drives = await listDrives();
    const drive = drives.find((d) => d.path === anchor);
    if (!drive) throw new BackupError('That drive is not plugged in. Plug it in, or pick another.', 409);
    if (drive.path.includes(',')) throw new BackupError('A drive with a comma in its name cannot be used.');
    const { stdout } = await docker(['run', '--rm', '--network', 'none', ...bind(drive.path, '/dest-root'), IMAGE, 'stat', '-c', '%u %g', '/dest-root'], {
        timeoutMs: 30_000,
    });
    const [uid, gid] = stdout.trim().split(/\s+/);
    return {
        kind: 'drive',
        label: drive.name,
        where: `${drive.path}/${DRIVE_FOLDER}`,
        mounts: [...bind(drive.path, '/dest-root'), ...bind('/', '/host', true)],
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
    if (!u || !/^[A-Za-z0-9._@-]+$/.test(u.id) || u.id.startsWith('.')) throw new BackupError('Pick one of the Nextcloud accounts.');
    return {
        kind: 'nextcloud',
        label: `${u.name}'s Nextcloud`,
        user: u.id,
        where: `${u.id}/files/${NC_FOLDER}`,
        mounts: vol('quickstart-home-nextcloud-data', '/ncdata'),
        // Only into an account Nextcloud has made its own files folder for:
        // making it here would make it root's, and the account could not use it.
        env: ['-e', `REQUIRE_PARENT=/ncdata/data/${u.id}/files`],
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

/* Running and not paused, Paused, or neither. A paused container counts as running to Docker. */
async function stateOf(name) {
    try {
        const { stdout } = await docker(['inspect', '-f', '{{.State.Running}} {{.State.Paused}}', name], { timeoutMs: 15_000 });
        const [r, p] = stdout.trim().split(' ');
        return { running: r === 'true', paused: p === 'true' };
    } catch {
        return { running: false, paused: false };
    }
}

/*
 * What a backup holds. `pause` is a container frozen for the moment its data
 * is read, so a database is never copied half-written; the JSON stores are
 * written whole and renamed, and are safe to read at any time.
 */
const SOURCES = [
    // Not its own record of backups, which changes on every run and would make every night look changed.
    { name: 'panel', label: 'The panel’s settings and passwords', bind: STACK_HOST, include: ['.env', 'conf'], exclude: ['conf/backups.json'] },
    { name: 'nextcloud-database', label: 'Nextcloud’s database', dump: true, db: 'quickstart-home-nextcloud-db' },
    {
        name: 'nextcloud-config',
        label: 'Nextcloud’s settings, apps and appearance',
        volume: 'quickstart-home-nextcloud-data',
        include: ['config', 'custom_apps', 'themes'],
        // Avatars and theming from its app data; previews and the rest it makes again.
        appdata: ['avatar', 'theming'],
    },
    { name: 'jellyfin', label: 'Jellyfin’s settings, users and watch history', volume: 'quickstart-home-jellyfin-config', exclude: ['log', 'cache'], pause: 'quickstart-home-jellyfin' },
    { name: 'family-hub', label: 'Family Hub', volume: 'quickstart-home-mealplan-data' },
    { name: 'email-aliases', label: 'Email Aliases', volume: 'quickstart-home-aliases-data' },
    { name: 'passwords', label: 'The password vault', volume: 'quickstart-home-vaultwarden-data', exclude: ['icon_cache'], pause: 'quickstart-home-vaultwarden' },
    { name: 'passwords-certificate', label: 'The vault’s certificate', volume: 'quickstart-home-vault-caddy-data' },
    { name: 'mullvad', label: 'The Mullvad exit node’s sign-in', volume: 'quickstart-home-mullvad-tailscale' },
];
const PAUSED = SOURCES.map((s) => s.pause).filter(Boolean);

export const sourceLabels = () => SOURCES.map(({ name, label }) => ({ name, label }));

/*
 * Anything a backup left paused -- the panel restarted, or an unpause was
 * killed, part-way -- is let go again. At start-up, and before every pause.
 */
export async function unpauseStale(log = () => {}) {
    for (const name of PAUSED) {
        if ((await stateOf(name)).paused) {
            await docker(['unpause', name], { timeoutMs: 60_000 }).catch(() => {});
            log(`backups        : ${name} was left paused by a backup, and is running again`);
        }
    }
}

// ------------------------------------------------------------ the run ----

/*
 * One helper container. Named, so that if anything goes wrong with it -- the
 * run is cancelled, or times out -- the container itself is removed, not just
 * the command that started it.
 */
async function helper(target, extra, cmd, { env = {}, input } = {}) {
    const name = `quickstart-home-backup-${crypto.randomBytes(4).toString('hex')}`;
    try {
        return await docker(
            ['run', '--rm', '-i', '--name', name, '--network', 'none', ...target.mounts, ...target.env, ...extra, IMAGE, 'node', '/app/lib/backup-run.js', ...cmd],
            { timeoutMs: 60 * 60_000, env, input },
        );
    } catch (err) {
        await docker(['rm', '-f', name], { timeoutMs: 30_000 }).catch(() => {});
        throw err;
    }
}

const readme = (target, files) => `Quick Start Home backup
=======================

Updated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC, in ${target.where}.
Each .enc file is one part, encrypted with your backup passphrase.

  ${files.map((f) => `${f.file.padEnd(34)} ${f.label}${f.kept ? '   (kept from an earlier backup)' : ''}`).join('\n  ')}

To open one, on a Mac or Linux (the passphrase is asked for):

  openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -md sha256 \\
      -in passwords.tar.gz.enc -out passwords.tar.gz
  tar xzf passwords.tar.gz

(If a Mac's openssl does not know -pbkdf2, install one with Homebrew:
brew install openssl, and use $(brew --prefix openssl)/bin/openssl.)

Putting one back
----------------
Each .tar.gz part is the contents of that app's Docker volume (panel.tar.gz
holds .env and conf/ from the install folder, ~/.quickstart-home). With the
app stopped in the panel, unpack it into its volume, for example:

  docker run --rm -v quickstart-home-vaultwarden-data:/data -v "$PWD":/in alpine \\
      sh -c 'cd /data && tar xzf /in/passwords.tar.gz'

Nextcloud's database is a dump of the nextcloud database. With Nextcloud
running, put it back with:

  openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -md sha256 \\
      -in nextcloud-database.sql.gz.enc | gunzip | \\
      docker exec -i quickstart-home-nextcloud-db sh -c \\
      'mariadb -uroot -p"$MARIADB_ROOT_PASSWORD" "$MARIADB_DATABASE"'

Without the passphrase these files cannot be opened by anyone.
`;

/* The app-data folders of Nextcloud's to include (data/appdata_<id>/<name>), found by looking. */
async function appdataIncludes(target, names) {
    try {
        const { stdout } = await docker(
            ['run', '--rm', '--network', 'none', ...vol('quickstart-home-nextcloud-data', '/src', true), IMAGE, 'sh', '-c', 'for d in /src/data/appdata_*/; do [ -d "$d" ] && echo "${d#/src/}"; done'],
            { timeoutMs: 30_000 },
        );
        const dirs = stdout.split('\n').map((l) => l.trim().replace(/\/$/, '')).filter((l) => /^data\/appdata_[A-Za-z0-9]+$/.test(l));
        return dirs.flatMap((d) => names.map((n) => `${d}/${n}`));
    } catch {
        return [];
    }
}

/**
 * One backup to one place. `where` is { kind: 'drive', anchor } or
 * { kind: 'nextcloud', user }. A run with nothing changed writes nothing.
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
    await unpauseStale(onLine);

    const previous = JSON.parse((await helper(target, [], ['read', target.dest])).stdout || '{"files":[]}');
    // A part counts as already saved only if it was saved with this
    // passphrase: after a change, every part is written again under the new one.
    const prior = new Map(
        (previous.files ?? []).filter((f) => f.vsalt && f.verifier && f.verifier === verifier(pass, f.vsalt)).map((f) => [f.name, f]),
    );

    const parts = [];
    let changed = false;
    for (const src of sources) {
        const env = ['-e', 'BACKUP_PASSPHRASE', '-e', `LABEL=${src.label}`];
        const prev = prior.get(src.name)?.fingerprint ?? '';
        let result = null;
        try {
            if (src.dump) {
                result = await packDump(target, src, env, prev, pass, onLine);
            } else {
                let mount;
                if (src.bind) mount = bind(src.bind, '/src', true);
                else if (await volumeExists(src.volume)) mount = vol(src.volume, '/src', true);
                if (mount) {
                    let include = src.include ?? [];
                    if (src.appdata) include = [...include, ...(await appdataIncludes(target, src.appdata))];
                    const e = [...env];
                    if (include.length) e.push('-e', `INCLUDE=${include.join('\n')}`);
                    if (src.exclude) e.push('-e', `EXCLUDE=${src.exclude.join('\n')}`);
                    result = await packFolder(target, src, [...mount, ...e], prev, pass);
                }
            }
        } catch (err) {
            // One part failing is no reason to lose the rest, or the copy of it
            // already on the drive: that stays, and the run says what failed.
            onLine(`  ${src.label}: could not be saved this time (${briefly(err)}). The copy from before is kept.`);
            result = { failed: true };
        }
        if (!result) {
            // Not here now (not installed, or not running): its last copy, if
            // there is one, stays where it is. Nothing is ever deleted.
            if (prior.has(src.name)) onLine(`  ${src.label}: not here now; the copy from before is kept.`);
            continue;
        }
        if (result.failed) {
            parts.push({ ...src, file: prior.get(src.name)?.file, kept: true, failed: true });
            continue;
        }
        if (!result.skipped) changed = true;
        onLine(`  ${src.label}: ${result.skipped ? 'unchanged' : `saved (${Math.max(1, Math.round((result.size ?? 0) / 1048576))} MB)`}`);
        parts.push({ ...src, file: result.file });
    }
    // What the folder holds from before and was not saved this time is kept and listed.
    for (const f of previous.files ?? []) {
        if (!parts.some((p) => p.name === f.name)) parts.push({ name: f.name, label: f.label ?? f.name, file: f.file, kept: true });
    }
    const failed = parts.filter((p) => p.failed);
    if (!changed) {
        onLine(failed.length ? 'Nothing else had changed.' : 'Nothing has changed since the last backup, so nothing was written.');
    } else {
        await helper(target, [], ['finish', target.dest, target.uid, target.gid], {
            input: JSON.stringify({ readme: readme(target, parts.filter((p) => p.file)) }),
        });
        if (target.kind === 'nextcloud') {
            onLine('Letting Nextcloud know about the new files...');
            await occ(['files:scan', `--path=/${target.user}/files/${NC_FOLDER}`]).catch((err) => onLine(`Nextcloud did not rescan the folder: ${briefly(err)}`));
        }
        onLine(`Done, in ${target.where}.`);
    }
    if (failed.length) throw new BackupError(`${failed.map((p) => p.label).join(', ')} could not be saved this time; the copies from before are kept.`, 500);
    return { target: target.where, changed };
}

const briefly = (err) => String(err?.stderr || err?.message || err).trim().split('\n').filter(Boolean).pop()?.slice(0, 300) ?? 'unknown error';

/* A folder or volume, paused around if it needs to be, tried twice: a live folder can change under tar once. */
async function packFolder(target, src, extra, prev, pass) {
    for (let attempt = 1; ; attempt++) {
        let paused = false;
        try {
            if (src.pause) {
                const st = await stateOf(src.pause);
                if (st.paused) await docker(['unpause', src.pause], { timeoutMs: 60_000 });
                if (st.running) {
                    paused = true;
                    await docker(['pause', src.pause], { timeoutMs: 60_000 });
                }
            }
            const { stdout } = await helper(target, extra, ['pack', src.name, target.dest, prev], { env: { BACKUP_PASSPHRASE: pass } });
            return JSON.parse(stdout);
        } catch (err) {
            if (attempt >= 2) throw err;
        } finally {
            if (paused) await docker(['unpause', src.pause], { timeoutMs: 60_000 }).catch(() => {});
        }
    }
}

/* Nextcloud's database, streamed from mariadb-dump straight into the encrypted part: never on disk in the clear. */
async function packDump(target, src, env, prev, pass, onLine) {
    if (!(await stateOf(src.db)).running) return null;
    onLine('Dumping Nextcloud’s database...');
    const dump = spawnLive('docker', [
        'exec', src.db, 'sh', '-c',
        'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" exec mariadb-dump -uroot --single-transaction --skip-dump-date --databases "$MARIADB_DATABASE"',
    ]);
    let result;
    try {
        const { stdout } = await helper(target, env, ['pack-stdin', src.name, target.dest, prev], { env: { BACKUP_PASSPHRASE: pass }, input: dump.child.stdout });
        result = JSON.parse(stdout);
    } finally {
        if (dump.child.exitCode === null) dump.child.kill('SIGTERM');
    }
    const { code, stderr } = await dump.done;
    if (code !== 0) throw new Error(`the dump failed: ${stderr.trim().split('\n').pop() || `exit ${code}`}`);
    return result;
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
    if (enabled) {
        const drives = await listDrives();
        if (!drives.some((d) => d.path === anchor)) throw new BackupError('Pick a drive that is plugged in.');
        if (!passphraseSet()) throw new BackupError('Set a backup passphrase first.', 409);
    }
    const zone = String(tz || '');
    try {
        Intl.DateTimeFormat('en-US', { timeZone: zone });
    } catch {
        throw new BackupError('This browser did not say which time zone it is in, so 3 AM could not be worked out.');
    }
    if (!zone) throw new BackupError('This browser did not say which time zone it is in, so 3 AM could not be worked out.');
    // Read after the drive check, which can take seconds: a 3 AM run or a
    // finished backup saved meanwhile is not written back over.
    const c = loadConfig();
    c.nightly = { enabled: Boolean(enabled), anchor: enabled ? anchor : c.nightly.anchor, tz: zone };
    saveConfig(c);
    return status();
}

// ------------------------------------------------------------ restoring --

/*
 * Restoring a backup: chosen parts put back into their apps. The dangerous
 * direction, so in this order for every part, and nothing replaced unless all
 * of it worked:
 *
 *   1. the passphrase is checked against the part's own verifier;
 *   2. the part is read all the way through (a damaged one fails here);
 *   3. what is there now is kept, in <install>/restore-safety/<when>/,
 *      which the panel never deletes;
 *   4. the app is stopped, its data replaced, and it is started again if it
 *      was running.
 *
 * The panel's own settings go last, and the panel restarts on them.
 */
const SAFETY_DIR = 'restore-safety';

const RESTORE = {
    panel: { panel: true },
    'nextcloud-database': { dump: true, db: 'quickstart-home-nextcloud-db', stop: ['quickstart-home-nextcloud'] },
    'nextcloud-config': { volume: 'quickstart-home-nextcloud-data', include: ['config', 'custom_apps', 'themes'], appdata: ['avatar', 'theming'], stop: ['quickstart-home-nextcloud'] },
    jellyfin: { volume: 'quickstart-home-jellyfin-config', stop: ['quickstart-home-jellyfin'] },
    'family-hub': { volume: 'quickstart-home-mealplan-data', stop: ['quickstart-home-mealplan'] },
    'email-aliases': { volume: 'quickstart-home-aliases-data', stop: ['quickstart-home-aliases'] },
    passwords: { volume: 'quickstart-home-vaultwarden-data', stop: ['quickstart-home-vaultwarden'] },
    'passwords-certificate': { volume: 'quickstart-home-vault-caddy-data', stop: ['quickstart-home-vault-proxy'] },
    mullvad: { volume: 'quickstart-home-mullvad-tailscale', stop: ['quickstart-home-mullvad'] },
};

/* The same places as a backup, but read-only: a restore never writes to the backup. */
async function sourceOf(where) {
    const t = where.kind === 'nextcloud' ? await nextcloudTarget(where.user) : await driveTarget(where.anchor);
    const mounts = t.kind === 'nextcloud' ? vol('quickstart-home-nextcloud-data', '/ncdata', true) : [...bind(where.anchor, '/dest-root', true), ...bind('/', '/host', true)];
    return { ...t, mounts, env: t.kind === 'drive' ? ['-e', 'DEST_GUARD=1'] : [] };
}

/*
 * .env keys that belong to this machine rather than to the backup: kept as
 * they are when the panel's settings are put back. Where the install is and
 * how it is reached, the passwords Nextcloud's database volume was created
 * with (MariaDB reads them only when it first starts), and the passphrase
 * these backups are made with now.
 */
const MACHINE_KEYS = ['STACK_DIR', 'GUI_PORT', 'MANAGER_BIND', 'NEXTCLOUD_DB_PASSWORD', 'NEXTCLOUD_DB_ROOT_PASSWORD', 'BACKUP_PASSPHRASE'];

/* The passphrase to restore with: the one typed in, or the panel's own. */
const restorePass = (typed) => (String(typed ?? '').length >= 12 ? String(typed) : passphrase());

/** What a backup holds, for the page: each part, when it was saved, and whether the passphrase opens it. */
export async function inspect(where, typed) {
    const src = await sourceOf(where);
    const m = JSON.parse((await helper(src, [], ['read', src.dest])).stdout || '{"files":[]}');
    const pass = restorePass(typed);
    const parts = [];
    for (const f of m.files ?? []) {
        const plan = RESTORE[f.name];
        let installed = false;
        if (plan?.panel) installed = true;
        else if (plan?.dump) installed = (await stateOf('quickstart-home-nextcloud-db')).running;
        else if (plan?.volume) installed = await volumeExists(plan.volume);
        parts.push({
            name: f.name,
            label: f.label ?? f.name,
            savedAt: f.savedAt ?? null,
            size: f.size ?? null,
            known: Boolean(plan),
            installed,
            opens: Boolean(pass && f.vsalt && f.verifier === verifier(pass, f.vsalt)),
        });
    }
    return { where: src.where, updatedAt: m.updatedAt ?? null, parts };
}

async function stopFor(names, onLine) {
    const was = [];
    for (const n of names) {
        const st = await stateOf(n);
        if (st.paused) await docker(['unpause', n], { timeoutMs: 60_000 }).catch(() => {});
        if (st.running) {
            onLine(`  Stopping ${n.replace('quickstart-home-', '')}...`);
            await docker(['stop', '-t', '30', n], { timeoutMs: 120_000 });
            was.push(n);
        }
    }
    return was;
}

const startAgain = async (names, onLine) => {
    for (const n of names) {
        await docker(['start', n], { timeoutMs: 120_000 }).catch((err) => onLine(`  Could not start ${n} again: ${briefly(err)}. Start it from its page.`));
    }
};

/** Puts the chosen parts back. `parts` is a list of part names from inspect(). */
export async function restore(where, typed, names, onLine = () => {}) {
    const pass = restorePass(typed);
    if (pass.length < 12) throw new BackupError('Give the passphrase the backup was made with.', 400);
    return restoreFrom(await sourceOf(where), pass, names, onLine);
}

/** The restore itself, from a source already worked out. Separate so it can be tried on test volumes. */
export async function restoreFrom(src, pass, names, onLine = () => {}, { plans = RESTORE } = {}) {
    const m = JSON.parse((await helper(src, [], ['read', src.dest])).stdout || '{"files":[]}');
    const chosen = [...new Set(names)].map((n) => (m.files ?? []).find((f) => f.name === n)).filter(Boolean);
    if (!chosen.length) throw new BackupError('Pick at least one part to put back.');
    for (const f of chosen) {
        const plan = plans[f.name];
        if (!plan) throw new BackupError(`This panel does not know how to put back ${f.label ?? f.name}.`);
        // The file is the one this part is always saved as: a manifest edited
        // by hand cannot point one part at another's file, or out of the folder.
        if (f.file !== `${f.name}${plan.dump ? '.sql.gz.enc' : '.tar.gz.enc'}`) throw new BackupError(`${f.label ?? f.name} in that backup is not the file it should be. Nothing was put back.`);
        if (!(f.vsalt && f.verifier === verifier(pass, f.vsalt))) throw new BackupError(`The passphrase does not open ${f.label ?? f.name}. Nothing was put back.`);
    }
    const when = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const safetyHost = `${STACK_HOST}/${SAFETY_DIR}/${when}`;
    const env = { BACKUP_PASSPHRASE: pass };
    const penv = ['-e', 'BACKUP_PASSPHRASE'];
    onLine(`Putting back ${chosen.length} part${chosen.length === 1 ? '' : 's'} from ${src.where}.`);
    onLine(`What is there now is kept first, in ${safetyHost}.`);

    // Every part read through before any is replaced.
    for (const f of chosen) {
        onLine(`  Checking ${f.label ?? f.name}...`);
        await helper(src, penv, ['check', `${src.dest}/${f.file}`], { env });
    }
    for (const f of chosen) {
        const plan = plans[f.name];
        if (plan.dump && !(await stateOf(plan.db)).running) throw new BackupError('Nextcloud’s database is not running, so its backup cannot go back in. Start Nextcloud first.', 409);
        if (plan.volume && !(await volumeExists(plan.volume))) throw new BackupError(`${f.label ?? f.name} is not installed here. Install it first, then put its backup back.`, 409);
    }

    // Every app involved is stopped once, all its parts go back, and it is
    // started once at the end: Nextcloud never runs with its settings put back
    // and its database not yet, or the other way round. The database goes
    // first, the panel's own settings last.
    const order = (f) => (plans[f.name].dump ? 0 : plans[f.name].panel ? 2 : 1);
    chosen.sort((a, b) => order(a) - order(b));
    const stopped = await stopFor([...new Set(chosen.flatMap((f) => plans[f.name].stop ?? []))], onLine);
    const safetyLocal = path.join(CONF_DIR, '..', SAFETY_DIR, when);
    let restartPanel = false;
    let nextcloudTouched = false;
    try {
        for (const f of chosen) {
            const plan = plans[f.name];
            const label = f.label ?? f.name;
            onLine(`${label}:`);
            if (plan.dump) {
                onLine('  Keeping a copy of the database as it is now...');
                fs.mkdirSync(safetyLocal, { recursive: true, mode: 0o700 });
                // The database's own image has no gzip: dumped plain, copied out,
                // and compressed here. A dump that fails stops the restore.
                const kept = path.join(safetyLocal, 'nextcloud-database.sql');
                try {
                    await docker(['exec', plan.db, 'sh', '-c',
                        'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" exec mariadb-dump -uroot --single-transaction --databases "$MARIADB_DATABASE" --result-file=/tmp/qsh-safety.sql'], { timeoutMs: 30 * 60_000 });
                    await docker(['cp', `${plan.db}:/tmp/qsh-safety.sql`, kept], { timeoutMs: 30 * 60_000 });
                } finally {
                    await docker(['exec', plan.db, 'rm', '-f', '/tmp/qsh-safety.sql'], { timeoutMs: 60_000 }).catch(() => {});
                }
                fs.chmodSync(kept, 0o600);
                await run_('gzip', ['-f', kept]);
                onLine('  Putting the database back...');
                const out = spawnLive('docker', ['run', '--rm', '-i', '--network', 'none', ...src.mounts, ...src.env, ...penv, IMAGE, 'node', '/app/lib/backup-run.js', 'decrypt', `${src.dest}/${f.file}`], { env });
                await docker(['exec', '-i', plan.db, 'sh', '-c', 'MYSQL_PWD="$MARIADB_ROOT_PASSWORD" exec mariadb -uroot'], { timeoutMs: 60 * 60_000, input: out.child.stdout });
                const { code, stderr } = await out.done;
                if (code !== 0) throw new Error(stderr.trim().split('\n').pop() || `decrypt exited ${code}`);
                nextcloudTouched = true;
                onLine('  Back.');
                continue;
            }
            if (plan.panel) {
                restartPanel = true;
                // This machine's own: where it is installed, how it is reached,
                // and the passwords its database volume was made with. A backup
                // put back onto another machine (or another folder) brings its
                // own, and the panel would come back pointing at a folder that
                // is not there, or Nextcloud at a password its database does not have.
                const here = readEnvFile();
                const keep = Object.fromEntries(MACHINE_KEYS.filter((k) => here[k] !== undefined).map((k) => [k, here[k]]));
                const extra = [...bind(STACK_HOST, '/target'), ...bind(STACK_HOST, '/safety-root'), '-e', 'INCLUDE=.env\nconf'];
                await helper(src, extra, ['safety', f.name, `/safety-root/${SAFETY_DIR}/${when}`]);
                // Over what is there, not cleared first: settings made since the
                // backup that it does not name (the backups' own) are kept.
                await helper(src, [...extra, ...penv, '-e', 'NOWIPE=1'], ['restore', `${src.dest}/${f.file}`], { env });
                updateEnvFile(keep);
                onLine('  Back. The panel restarts on them at the end.');
                continue;
            }
            let include = plan.include ?? [];
            if (plan.appdata) include = [...include, ...(await appdataIncludes(src, plan.appdata))];
            const extra = [...vol(plan.volume, '/target'), ...bind(STACK_HOST, '/safety-root')];
            if (include.length) extra.push('-e', `INCLUDE=${include.join('\n')}`);
            onLine('  Keeping a copy of what is there now...');
            await helper(src, extra, ['safety', f.name, `/safety-root/${SAFETY_DIR}/${when}`]);
            onLine('  Putting it back...');
            await helper(src, [...extra, ...penv], ['restore', `${src.dest}/${f.file}`], { env });
            if (plan.volume === 'quickstart-home-nextcloud-data') nextcloudTouched = true;
            onLine('  Back.');
        }
        // Nextcloud's file locks and cache are about what was there before.
        if (nextcloudTouched && (await stateOf('quickstart-home-nextcloud-redis')).running) {
            await docker(['exec', 'quickstart-home-nextcloud-redis', 'redis-cli', 'FLUSHALL'], { timeoutMs: 60_000 }).catch(() => {});
        }
    } finally {
        await startAgain(stopped, onLine);
    }
    onLine(`Done. What was there before is in ${safetyHost}.`);
    return { restartPanel, safety: safetyHost };
}

/* The browser's IANA time zone, checked: 3 AM is worked out in it. */
function checkedZone(tz) {
    const zone = String(tz || '');
    try {
        if (!zone) throw new Error();
        Intl.DateTimeFormat('en-US', { timeZone: zone });
    } catch {
        throw new BackupError('This browser did not say which time zone it is in, so 3 AM could not be worked out.');
    }
    return zone;
}

/** Every night at 3 AM into an account's QSH Backup folder in Nextcloud. */
export async function setNightlyNextcloud({ enabled, user, tz }) {
    const zone = checkedZone(tz);
    if (enabled) {
        if (!passphraseSet()) throw new BackupError('Set a backup passphrase first.', 409);
        const users = await nextcloudUsers();
        if (!users.some((u) => u.id === user)) throw new BackupError('Pick one of the Nextcloud accounts (Nextcloud has to be running).');
    }
    const c = loadConfig(); // after the account check, as in setNightly
    c.nightlyNextcloud = { enabled: Boolean(enabled), user: enabled ? user : c.nightlyNextcloud.user, tz: zone };
    if (enabled) c.nextcloudUser = user;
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
 * 3 AM where the family is, once a night: the date it ran is kept, so the
 * hour coming round twice (the clocks going back) runs it once. A night the
 * machine was off is simply missed, rather than run at breakfast.
 */
export function startNightly(log, startJob) {
    unpauseStale(log).catch(() => {});
    // Each schedule keeps the date it last ran, so each runs once a night;
    // with both on, the two jobs queue one after the other.
    const due = (c, which, dateKey) => {
        const n = c[which];
        if (!n.enabled) return false;
        const { date, hour } = localNow(n.tz || 'UTC');
        if (hour !== 3 || c[dateKey] === date) return false;
        c[dateKey] = date;
        return true;
    };
    const tick = () => {
        try {
            const c = loadConfig();
            const drive = c.nightly.anchor && due(c, 'nightly', 'nightlyDate');
            const nc = c.nightlyNextcloud.user && due(c, 'nightlyNextcloud', 'nightlyNextcloudDate');
            if (!drive && !nc) return;
            saveConfig(c);
            if (drive) startJob({ kind: 'drive', anchor: c.nightly.anchor }, 'nightly');
            if (nc) startJob({ kind: 'nextcloud', user: c.nightlyNextcloud.user }, 'nightlyNextcloud');
        } catch (err) {
            log(`nightly backup : ${err.message}`);
        }
    };
    setInterval(tick, 60_000).unref();
}

export const _forTests = { localNow, MANIFEST, README };
