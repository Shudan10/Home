import fs from 'node:fs';
import path from 'node:path';

/*
 * JSON files in a Docker volume, as in Family Hub: small enough to read and
 * write whole, and plain enough to fix with a text editor.
 */

const DATA_DIR = process.env.ALIASES_DATA || '/data';

export const dataPath = (name) => path.join(DATA_DIR, name);
export const ensureDataDir = () => fs.mkdirSync(DATA_DIR, { recursive: true });

/** A missing file is the fallback; a file that will not parse is an error, so nothing writes over it. */
export function readJson(file, fallback) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (err) {
        if (err.code === 'ENOENT') return structuredClone(fallback);
        throw err;
    }
    try {
        return JSON.parse(text);
    } catch {
        throw new Error(`${path.basename(file)} is not valid JSON.`);
    }
}

/** Written beside the target and renamed over it, so a crash cannot leave half a file. Owner-only: it holds the token. */
export function writeJson(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
        fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
}
