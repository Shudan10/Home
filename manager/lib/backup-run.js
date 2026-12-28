/*
 * The part of a backup that runs in a throwaway container: it sees one
 * source at /src (read-only) -- or, for a database, its dump on stdin -- and
 * the backup folder at the path it is given, and nothing else of the
 * machine. Started by lib/backups.js, one part at a time, as
 * `node /app/lib/backup-run.js <command> ...`.
 *
 *   pack <name> <dest> <previous fingerprint>   one folder, encrypted
 *   pack-stdin <name> <dest> <previous fp>      stdin (a dump), encrypted
 *   read <dest>                                 the folder's manifest
 *   finish <dest> <uid> <gid>                   README and ownership
 *   check <file>                                one part, decrypted and read through
 *   safety <name> <folder>                      what /target holds now, kept before a restore
 *   restore <file>                              one part, unpacked into /target
 *   decrypt <file>                              one part, decrypted (and gunzipped) to stdout
 *
 * Parts are encrypted in the format the openssl command reads, so a backup
 * can be opened anywhere without this panel:
 *
 *   openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -md sha256 \
 *       -in passwords.tar.gz.enc -out passwords.tar.gz
 *
 * Nothing is ever deleted: not a part, not anything else. A part is replaced
 * only by a newer copy of itself, renamed over it once it is complete. Links
 * in the backup folder are never followed, so nothing outside it can be
 * written through one.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createGunzip, createGzip } from 'node:zlib';
import { fileURLToPath } from 'node:url';

export const ITERATIONS = 600_000;
export const MANIFEST = 'qsh-backup.json';
export const README = 'HOW TO RESTORE.txt';
const DRIVE_GONE = 90;
const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;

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

/*
 * The backup folder, made if need be -- but only as a real folder, under a
 * parent that is a real folder. A link at any step is refused rather than
 * followed. `REQUIRE_PARENT` is a folder that must already exist (a Nextcloud
 * account's own files folder, which only Nextcloud should make).
 */
function ensureDest(dest) {
    const required = process.env.REQUIRE_PARENT;
    if (required) {
        let st;
        try {
            st = fs.lstatSync(required);
        } catch {
            fail('That Nextcloud account has never signed in, so it has no files folder yet. Sign in to it once, then back up.');
        }
        if (!st.isDirectory()) fail('That Nextcloud account’s files folder is not a folder.');
    }
    try {
        const st = fs.lstatSync(dest);
        if (!st.isDirectory()) fail(`${path.basename(dest)} is not a plain folder (it may be a link), so nothing was written.`);
        return;
    } catch (err) {
        if (err.code !== 'ENOENT') throw err;
    }
    const parent = path.dirname(dest);
    if (!fs.lstatSync(parent).isDirectory()) fail('The folder the backup goes in is not a plain folder.');
    fs.mkdirSync(dest);
}

/* A new file of our own: never through a link, never over something already there. */
function openOwn(file) {
    fs.rmSync(file, { force: true }); // a .partial left by a run that died
    return fs.openSync(file, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
}

function writeOwn(dest, name, text) {
    const tmp = path.join(dest, `.${name}.partial`);
    const fd = openOwn(tmp);
    try {
        fs.writeFileSync(fd, text);
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    fs.renameSync(tmp, path.join(dest, name));
}

/*
 * What a source holds, as a fingerprint: every file's path, size, mode,
 * inode and change time. The change time is the kernel's own, so a copy that
 * keeps the old modification time (touch -r, rsync -t, a restore) still
 * counts as a change.
 */
function fingerprint(roots, excludes) {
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
        hash.update(`${rel}\0${st.mode}\0${st.size}\0${Math.floor(st.mtimeMs)}\0${Math.floor(st.ctimeMs)}\0${st.ino}\n`);
        if (st.isDirectory()) {
            for (const name of fs.readdirSync(full).sort()) walk(rel ? `${rel}/${name}` : name);
        } else {
            bytes += st.size;
        }
    };
    for (const r of roots) walk(r);
    return { fingerprint: hash.digest('hex'), bytes };
}

function keyFor(passphrase, salt) {
    const d = crypto.pbkdf2Sync(passphrase, salt, ITERATIONS, 48, 'sha256');
    return { key: d.subarray(0, 32), iv: d.subarray(32, 48) };
}

/* A check that a part was written with this passphrase, without storing it. As slow as the files' own. */
export function verifier(passphrase, salt) {
    return crypto.pbkdf2Sync(passphrase, Buffer.from(salt, 'hex'), ITERATIONS, 32, 'sha256').toString('hex');
}

function readManifest(dest) {
    try {
        const m = JSON.parse(fs.readFileSync(path.join(dest, MANIFEST), 'utf8'));
        return m && typeof m === 'object' && Array.isArray(m.files) ? m : { files: [] };
    } catch {
        // Missing, or damaged by hand: started again. Nothing is deleted
        // either way, so the parts already there are only ever replaced.
        return { files: [] };
    }
}

/* The manifest, with this part's entry put in -- written after every part, so it is always true of the folder. */
function noteInManifest(dest, entry) {
    const m = readManifest(dest);
    m.version = 2;
    m.files = [...m.files.filter((f) => f.name !== entry.name), entry].sort((a, b) => a.name.localeCompare(b.name));
    m.updatedAt = new Date().toISOString();
    writeOwn(dest, MANIFEST, `${JSON.stringify(m, null, 2)}\n`);
}

/*
 * Encrypts `input` into <dest>/<file>, through a .partial renamed into place
 * once complete. With `previous` given and `hashContent`, a stream that comes
 * out the same as last time is thrown away and the old part kept.
 */
async function encryptInto(dest, name, file, input, { passphrase, hashContent = false, previous = null, done }) {
    const partial = path.join(dest, `.${file}.partial`);
    const fd = openOwn(partial);
    const out = fs.createWriteStream(null, { fd });
    // Listened for from the start: the file can close (or fail, a full drive)
    // before the source has said it is done, and a late listener misses it.
    const closed = new Promise((resolve, reject) => {
        out.on('close', resolve);
        out.on('error', reject);
    });
    const salt = crypto.randomBytes(8);
    const { key, iv } = keyFor(passphrase, salt);
    out.write(Buffer.concat([Buffer.from('Salted__'), salt]));
    const content = crypto.createHash('sha256');
    if (hashContent) input.on('data', (d) => content.update(d));
    const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
    input.pipe(cipher).pipe(out);
    const status = await done();
    await closed;
    if (status) {
        fs.rmSync(partial, { force: true });
        fail(status);
    }
    const fp = hashContent ? content.digest('hex') : null;
    if (hashContent && previous && fp === previous && fs.existsSync(path.join(dest, file))) {
        fs.rmSync(partial, { force: true });
        return { fingerprint: fp, skipped: true };
    }
    const check = fs.openSync(partial, 'r');
    fs.fsyncSync(check);
    fs.closeSync(check);
    guardDrive();
    fs.renameSync(partial, path.join(dest, file));
    return { fingerprint: fp, skipped: false, size: fs.statSync(path.join(dest, file)).size };
}

function entryFor(name, file, fingerprintValue, size, passphrase) {
    const vsalt = crypto.randomBytes(16).toString('hex');
    return {
        name,
        label: process.env.LABEL || name,
        file,
        fingerprint: fingerprintValue,
        size,
        savedAt: new Date().toISOString(),
        vsalt,
        verifier: verifier(passphrase, vsalt),
    };
}

const passphraseOrFail = () => {
    const p = process.env.BACKUP_PASSPHRASE || '';
    if (p.length < 12) fail('No backup passphrase.');
    return p;
};

async function pack(name, dest, previous) {
    if (!/^[a-z0-9-]+$/.test(name)) fail('Bad part name.');
    const passphrase = passphraseOrFail();
    guardDrive();
    ensureDest(dest);
    // Only the folders that are there: tar fails the whole part on one that is
    // not (Nextcloud makes an account's avatar and theming folders only once
    // they are used), and a part missing a folder it never had is complete.
    const wanted = process.env.INCLUDE ? process.env.INCLUDE.split('\n').filter(Boolean) : [''];
    const roots = wanted.filter((r) => !r || fs.existsSync(path.join('/src', r)));
    if (!roots.length) fail(`There is nothing to back up for ${name} yet.`);
    const excludes = (process.env.EXCLUDE || '').split('\n').filter(Boolean);
    const { fingerprint: fp, bytes } = fingerprint(roots, excludes);
    const file = `${name}.tar.gz.enc`;
    if (previous && previous === fp && fs.existsSync(path.join(dest, file))) {
        process.stdout.write(JSON.stringify({ name, file, skipped: true }));
        return;
    }
    try {
        const s = fs.statfsSync(dest);
        if (s.bavail * s.bsize < bytes + 64 * 1024 * 1024) fail(`There is not enough room on the backup drive for ${name}.`);
    } catch {
        /* unknown: try anyway */
    }
    const args = ['czf', '-', '-C', '/src', ...excludes.flatMap((e) => ['--exclude', `./${e}`]), ...roots.map((r) => (r ? `./${r}` : '.'))];
    const tar = spawn('tar', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    tar.stderr.on('data', (d) => (err += d));
    const result = await encryptInto(dest, name, file, tar.stdout, {
        passphrase,
        // Any error from tar fails the part: BusyBox's tar has no "a file
        // changed while it was read" code to tell apart from a real one, and
        // a part with a file missing is not one to keep.
        done: () => new Promise((resolve) => tar.on('close', (code) => resolve(code === 0 ? null : `Could not read ${name}: ${err.trim().split('\n').pop() || `tar exited ${code}`}`))),
    });
    const entry = entryFor(name, file, fp, result.size, passphrase);
    noteInManifest(dest, entry);
    process.stdout.write(JSON.stringify({ name, file, skipped: false, size: result.size }));
}

/*
 * A database dump on stdin, gzipped and encrypted, never written out in the
 * clear. Gzip without a name or time in its header is the same bytes for the
 * same dump, so a dump unchanged since last time leaves the old part alone.
 */
async function packStdin(name, dest, previous) {
    if (!/^[a-z0-9-]+$/.test(name)) fail('Bad part name.');
    const passphrase = passphraseOrFail();
    guardDrive();
    ensureDest(dest);
    const file = `${name}.sql.gz.enc`;
    const gzip = createGzip({ level: 6 });
    let seen = 0;
    let tail = '';
    process.stdin.on('data', (d) => {
        seen += d.length;
        tail = (tail + d.toString('latin1')).slice(-512);
    });
    process.stdin.pipe(gzip);
    const result = await encryptInto(dest, name, file, gzip, {
        passphrase,
        hashContent: true,
        previous,
        // A dump cut off part way (the database restarted, the panel was
        // restarted mid-run) ends without mariadb-dump's last line, and is
        // never put in place of the last whole one.
        done: () =>
            new Promise((resolve) =>
                gzip.on('end', () =>
                    resolve(!seen ? 'The database dump was empty, so the last one was kept.' : DUMP_END.test(tail) ? null : 'The database dump did not finish, so the last one was kept.'),
                ),
            ),
    });
    if (!result.skipped) noteInManifest(dest, entryFor(name, file, result.fingerprint, result.size, passphrase));
    process.stdout.write(JSON.stringify({ name, file, skipped: result.skipped, size: result.size }));
}

function read(dest) {
    guardDrive();
    process.stdout.write(JSON.stringify(readManifest(dest)));
}

async function finish(dest, uid, gid) {
    guardDrive();
    ensureDest(dest);
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    const { readme } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    writeOwn(dest, README, readme);
    // Readable by the person whose drive (or Nextcloud) it is, not only root.
    // lchown: a link put in the folder is changed itself, never what it points at.
    const u = Number(uid);
    const g = Number(gid);
    if (Number.isInteger(u) && Number.isInteger(g)) {
        for (const name of [dest, ...fs.readdirSync(dest).map((n) => path.join(dest, n))]) {
            try {
                fs.lchownSync(name, u, g);
            } catch {
                /* a drive that does not keep owners, like NTFS */
            }
        }
    }
}

// ------------------------------------------------------------- restoring --

/* A part's decrypted stream: the header is read for its salt, the rest goes through the cipher. */
function decryptStream(file) {
    const passphrase = passphraseOrFail();
    const fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(16);
    fs.readSync(fd, head, 0, 16, 0);
    fs.closeSync(fd);
    if (head.subarray(0, 8).toString('latin1') !== 'Salted__') fail(`${path.basename(file)} is not a backup part.`);
    const { key, iv } = keyFor(passphrase, head.subarray(8, 16));
    const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
    return fs.createReadStream(file, { start: 16 }).pipe(decipher);
}

const isSql = (file) => file.endsWith('.sql.gz.enc');
// mariadb-dump's last line: a dump without it was cut off.
const DUMP_END = /-- Dump completed/;

/* Read all the way through before anything is replaced: a damaged part, or the wrong passphrase, fails here. */
async function check(file) {
    const plain = decryptStream(file);
    if (isSql(file)) {
        const gz = plain.pipe(createGunzip());
        let n = 0;
        let tail = '';
        gz.on('data', (d) => {
            n += d.length;
            tail = (tail + d.toString('latin1')).slice(-512);
        });
        await new Promise((resolve, reject) => {
            gz.on('end', () => (DUMP_END.test(tail) ? resolve() : reject(new Error('That database dump is incomplete: it was cut off when it was made, so it is not put back.'))));
            gz.on('error', () => reject(new Error('That part could not be read: it is damaged, or the passphrase is not the one it was made with.')));
            plain.on('error', () => reject(new Error('That part could not be read: the passphrase is not the one it was made with.')));
        });
        process.stdout.write(JSON.stringify({ ok: true, bytes: n }));
        return;
    }
    const tar = spawn('tar', ['tzf', '-'], { stdio: ['pipe', 'ignore', 'pipe'] });
    plain.on('error', () => tar.stdin.destroy());
    plain.pipe(tar.stdin);
    const code = await new Promise((resolve) => tar.on('close', resolve));
    if (code !== 0) fail('That part could not be read: it is damaged, or the passphrase is not the one it was made with.');
    process.stdout.write(JSON.stringify({ ok: true }));
}

const roots = () => (process.env.INCLUDE ? process.env.INCLUDE.split('\n').filter(Boolean) : ['']);
const safeRel = (r) => !r.split('/').includes('..') && !r.startsWith('/');

/* What /target holds now, as <folder>/<name>.tar.gz, before it is replaced. */
async function safety(name, folder) {
    if (!/^[a-z0-9-]+$/.test(name)) fail('Bad part name.');
    // Only for the person it belongs to: these hold the app's data, and the
    // panel's .env with every secret in it, unencrypted.
    process.umask(0o077);
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const present = roots().filter((r) => safeRel(r) && fs.existsSync(path.join('/target', r)));
    if (!present.length) {
        process.stdout.write(JSON.stringify({ ok: true, empty: true }));
        return;
    }
    const out = path.join(folder, `${name}.tar.gz`);
    const tar = spawn('tar', ['czf', out, '-C', '/target', ...present.map((r) => (r ? `./${r}` : '.'))], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    tar.stderr.on('data', (d) => (err += d));
    const code = await new Promise((resolve) => tar.on('close', resolve));
    if (code !== 0) fail(`Could not keep a copy of what is there now: ${err.trim().split('\n').pop() || `tar exited ${code}`}. Nothing was replaced.`);
    process.stdout.write(JSON.stringify({ ok: true, file: out }));
}

/*
 * One part unpacked into /target. Only what the part covers is cleared
 * first -- the whole volume for an app's own, or just its folders (config,
 * custom_apps...) for one that holds a piece of a volume -- and only after
 * check and safety have both succeeded.
 */
async function restore(file) {
    const rs = roots();
    if (!rs.every(safeRel)) fail('Bad folder in the part.');
    // NOWIPE: unpacked over what is there (the panel's settings, where newer
    // files the backup does not name are kept).
    for (const r of process.env.NOWIPE === '1' ? [] : rs) {
        const p = path.join('/target', r);
        if (!r) {
            for (const name of fs.readdirSync('/target')) fs.rmSync(path.join('/target', name), { recursive: true, force: true });
        } else {
            fs.rmSync(p, { recursive: true, force: true });
        }
    }
    const tar = spawn('tar', ['xzf', '-', '-C', '/target'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    tar.stderr.on('data', (d) => (err += d));
    const plain = decryptStream(file);
    plain.on('error', () => tar.stdin.destroy());
    plain.pipe(tar.stdin);
    const code = await new Promise((resolve) => tar.on('close', resolve));
    if (code !== 0) fail(`Unpacking failed: ${err.trim().split('\n').pop() || `tar exited ${code}`}. The copy kept before the restore has what was there.`);
    process.stdout.write(JSON.stringify({ ok: true }));
}

/* A part to stdout, plain: a database dump on its way back in. */
async function decrypt(file) {
    const plain = decryptStream(file);
    const out = isSql(file) ? plain.pipe(createGunzip()) : plain;
    out.pipe(process.stdout);
    await new Promise((resolve, reject) => {
        out.on('end', resolve);
        out.on('error', reject);
        plain.on('error', reject);
    });
}

// Only when run as the helper; lib/backups.js imports the names above.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const [cmd, ...rest] = process.argv.slice(2);
    try {
        if (cmd === 'pack') await pack(rest[0], rest[1], rest[2]);
        else if (cmd === 'pack-stdin') await packStdin(rest[0], rest[1], rest[2]);
        else if (cmd === 'read') read(rest[0]);
        else if (cmd === 'finish') await finish(rest[0], rest[1], rest[2]);
        else if (cmd === 'check') await check(rest[0]);
        else if (cmd === 'safety') await safety(rest[0], rest[1]);
        else if (cmd === 'restore') await restore(rest[0]);
        else if (cmd === 'decrypt') await decrypt(rest[0]);
        else fail(`Unknown command ${cmd}`);
    } catch (err) {
        fail(err.message);
    }
}
