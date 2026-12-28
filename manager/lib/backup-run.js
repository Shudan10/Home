/*
 * The part of a backup that runs in a throwaway container: it sees one
 * source at /src (read-only) and the backup folder at the path it is given,
 * and nothing else of the machine. Started by lib/backups.js, one source at a
 * time, as `node /app/lib/backup-run.js <command> ...`.
 *
 *   pack <name> <dest> <previous fingerprint>   one source, encrypted
 *   read <dest>                                 the folder's manifest
 *   finish <dest> <uid> <gid>                   manifest + README, from stdin
 *
 * Files are encrypted in the format the openssl command reads, so a backup
 * can be opened anywhere without this panel:
 *
 *   openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -md sha256 \
 *       -in passwords.tar.gz.enc -out passwords.tar.gz
 *
 * Nothing is ever deleted here except this program's own files in its own
 * folder: a file named in the last manifest that the new one no longer has.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ITERATIONS = 600_000;
export const MANIFEST = 'qsh-backup.json';
export const README = 'HOW TO RESTORE.txt';
/* The only names this ever writes, and so the only ones it would ever remove. */
export const OWN_FILE = /^[a-z0-9-]+\.tar\.gz\.enc$/;
const DRIVE_GONE = 90;

const fail = (message, code = 1) => {
    process.stderr.write(`${message}\n`);
    process.exit(code);
};

/* A drive's mount point that is now just a folder on the internal disk: the drive was unplugged. */
function guardDrive() {
    if (process.env.DEST_GUARD !== '1') return;
    try {
        if (fs.statSync('/dest-root').dev === fs.statSync('/host').dev) {
            fail('The backup drive is not plugged in any more, so nothing was written.', DRIVE_GONE);
        }
    } catch {
        fail('The backup drive could not be read, so nothing was written.', DRIVE_GONE);
    }
}

/* What a source holds, as a fingerprint: every file's path, size and time, or (for a dump) its bytes. */
function fingerprint(roots, excludes, byContent) {
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const skip = (rel) => excludes.some((e) => rel === e || rel.startsWith(`${e}/`));
    const walk = (rel) => {
        const full = path.join('/src', rel);
        let st;
        try {
            st = fs.lstatSync(full);
        } catch {
            return;
        }
        if (skip(rel)) return;
        if (st.isDirectory()) {
            for (const name of fs.readdirSync(full).sort()) walk(rel ? `${rel}/${name}` : name);
        } else {
            bytes += st.size;
            if (byContent && st.isFile()) {
                hash.update(`${rel}\0`);
                const fd = fs.openSync(full, 'r');
                const buf = Buffer.alloc(1 << 20);
                let n;
                while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
                fs.closeSync(fd);
            } else hash.update(`${rel}\0${st.size}\0${Math.floor(st.mtimeMs)}\n`);
        }
    };
    for (const r of roots) walk(r);
    return { fingerprint: hash.digest('hex'), bytes };
}

function key(passphrase, salt) {
    const d = crypto.pbkdf2Sync(passphrase, salt, ITERATIONS, 48, 'sha256');
    return { key: d.subarray(0, 32), iv: d.subarray(32, 48) };
}

/* A check that the passphrase is the one the folder was written with, without storing it. */
export function verifier(passphrase, salt) {
    return crypto.pbkdf2Sync(passphrase, Buffer.from(salt, 'hex'), 200_000, 32, 'sha256').toString('hex');
}

async function pack(name, dest, previous) {
    if (!/^[a-z0-9-]+$/.test(name)) fail('Bad source name.');
    const passphrase = process.env.BACKUP_PASSPHRASE || '';
    if (passphrase.length < 12) fail('No backup passphrase.');
    guardDrive();
    const roots = process.env.INCLUDE ? process.env.INCLUDE.split('\n').filter(Boolean) : [''];
    const excludes = (process.env.EXCLUDE || '').split('\n').filter(Boolean);
    const { fingerprint: fp, bytes } = fingerprint(roots, excludes, process.env.FP === 'content');
    const file = `${name}.tar.gz.enc`;
    if (previous && previous === fp && fs.existsSync(path.join(dest, file))) {
        process.stdout.write(JSON.stringify({ name, file, fingerprint: fp, bytes, skipped: true }));
        return;
    }
    fs.mkdirSync(dest, { recursive: true });
    // Room for it, roughly: an archive is not bigger than what goes in.
    try {
        const s = fs.statfsSync(dest);
        if (s.bavail * s.bsize < bytes + 64 * 1024 * 1024) fail(`There is not enough room on the backup drive for ${name}.`);
    } catch {
        /* unknown: try anyway */
    }
    const partial = path.join(dest, `.${file}.partial`);
    const salt = crypto.randomBytes(8);
    const { key: k, iv } = key(passphrase, salt);
    const out = fs.createWriteStream(partial, { mode: 0o600 });
    out.write(Buffer.concat([Buffer.from('Salted__'), salt]));
    const args = ['czf', '-', '-C', '/src', ...excludes.flatMap((e) => ['--exclude', `./${e}`]), ...roots.map((r) => (r ? `./${r}` : '.'))];
    const tar = spawn('tar', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    tar.stderr.on('data', (d) => (err += d));
    const cipher = crypto.createCipheriv('aes-256-cbc', k, iv);
    tar.stdout.pipe(cipher).pipe(out);
    const tarCode = await new Promise((resolve) => tar.on('close', resolve));
    await new Promise((resolve, reject) => {
        out.on('finish', resolve);
        out.on('error', reject);
    });
    // tar 1 means "a file changed while it was read", which a live folder
    // does; the copy is still whole. Anything else is a failure.
    if (tarCode !== 0 && tarCode !== 1) {
        fs.rmSync(partial, { force: true });
        fail(`Could not pack ${name}: ${err.trim().split('\n').pop() || `tar exited ${tarCode}`}`);
    }
    const fd = fs.openSync(partial, 'r');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    guardDrive();
    fs.renameSync(partial, path.join(dest, file));
    const size = fs.statSync(path.join(dest, file)).size;
    process.stdout.write(JSON.stringify({ name, file, fingerprint: fp, bytes, size, skipped: false }));
}

function read(dest) {
    guardDrive();
    try {
        process.stdout.write(fs.readFileSync(path.join(dest, MANIFEST), 'utf8'));
    } catch {
        process.stdout.write('{}');
    }
}

async function finish(dest, uid, gid) {
    guardDrive();
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    const { manifest, readme } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    fs.mkdirSync(dest, { recursive: true });
    let old = {};
    try {
        old = JSON.parse(fs.readFileSync(path.join(dest, MANIFEST), 'utf8'));
    } catch {
        old = {};
    }
    const write = (name, text) => {
        const tmp = path.join(dest, `.${name}.partial`);
        fs.writeFileSync(tmp, text, { mode: 0o600 });
        fs.renameSync(tmp, path.join(dest, name));
    };
    write(README, readme);
    write(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
    // A source the last backup had and this one does not (an app removed
    // since): its file goes, as it is this program's own and named so.
    const keep = new Set(manifest.files.map((f) => f.file));
    for (const f of old.files ?? []) {
        if (OWN_FILE.test(f.file) && !keep.has(f.file)) fs.rmSync(path.join(dest, f.file), { force: true });
    }
    // Readable by the person whose drive (or Nextcloud) it is, not only root.
    const u = Number(uid);
    const g = Number(gid);
    if (Number.isInteger(u) && Number.isInteger(g)) {
        for (const name of [dest, ...fs.readdirSync(dest).map((n) => path.join(dest, n))]) {
            try {
                fs.chownSync(name, u, g);
            } catch {
                /* a drive that does not keep owners, like NTFS */
            }
        }
    }
}

// Only when run as the helper; lib/backups.js imports the names above.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const [cmd, ...rest] = process.argv.slice(2);
    try {
        if (cmd === 'pack') await pack(rest[0], rest[1], rest[2]);
        else if (cmd === 'read') read(rest[0]);
        else if (cmd === 'finish') await finish(rest[0], rest[1], rest[2]);
        else fail(`Unknown command ${cmd}`);
    } catch (err) {
        fail(err.message);
    }
}
