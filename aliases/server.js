import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    authConfigured,
    clearCookie,
    clientAddress,
    isAuthenticated,
    issueSession,
    loginRetryAfter,
    noteLoginAttempt,
    noteLoginSuccess,
    passwordUnusable,
    sessionCookie,
    verifyPassword,
} from './lib/auth.js';
import * as aliases from './lib/aliases.js';
import { CloudflareError } from './lib/cloudflare.js';
import { ensureDataDir } from './lib/store.js';

/*
 * Email Aliases: the family's own Hide My Email, on Cloudflare Email Routing.
 * Part of Quick Start Home, which builds it, sets its password and puts it on
 * a domain or the tailnet.
 *
 * Unlike Family Hub it never runs open: it holds a Cloudflare token, so until
 * the panel has set a password every request but the sign-in page is refused.
 */

const PORT = Number(process.env.PORT || 8080);
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');

const log = (...args) => console.log(new Date().toISOString(), ...args);
process.on('unhandledRejection', (err) => log('unhandled rejection', err));

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
};

function sendJson(res, status, body, headers = {}) {
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...headers,
    });
    res.end(JSON.stringify(body));
}
const fail = (res, status, message) => sendJson(res, status, { error: message });

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

async function readBody(req, limit = 64 * 1024) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) throw new HttpError(413, 'Request body too large.');
        chunks.push(chunk);
    }
    if (!chunks.length) return {};
    let body;
    try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        throw new HttpError(400, 'Request body is not valid JSON.');
    }
    if (!body || typeof body !== 'object') throw new HttpError(400, 'Request body is not a JSON object.');
    return body;
}

/* A new stamp each start, so an update never pairs a new page with an old stylesheet. */
const ASSET_VERSION = Date.now().toString(36);
const stampAssets = (html) =>
    html.toString('utf8').replace(/(\b(?:src|href)="(?!https?:|\/\/)[^"?]+\.(?:css|js))"/g, `$1?v=${ASSET_VERSION}"`);

function serveStatic(req, res, urlPath) {
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const file = path.resolve(PUBLIC_DIR, rel);
    if (!file.startsWith(`${PUBLIC_DIR}${path.sep}`)) return fail(res, 403, 'Forbidden');
    fs.readFile(file, (err, data) => {
        if (err) {
            return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (err2, html) => {
                if (err2) return fail(res, 404, 'Not found');
                res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
                res.end(stampAssets(html));
            });
        }
        res.writeHead(200, {
            'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
            'Cache-Control': 'no-cache',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'same-origin',
        });
        res.end(path.extname(file) === '.html' ? stampAssets(data) : data);
    });
}

// --------------------------------------------------------------- routes --

const routes = [];
const route = (method, pattern, handler, { auth = true } = {}) => routes.push({ method, pattern, handler, auth });

route('GET', /^\/healthz$/, async (req, res) => sendJson(res, 200, { ok: true }), { auth: false });

route(
    'GET',
    /^\/api\/session$/,
    async (req, res) =>
        sendJson(res, 200, {
            passwordSet: authConfigured(),
            passwordUnusable: passwordUnusable(),
            authenticated: authConfigured() && isAuthenticated(req),
        }),
    { auth: false },
);

route(
    'POST',
    /^\/api\/login$/,
    async (req, res) => {
        const body = await readBody(req);
        if (!authConfigured()) throw new HttpError(503, 'Set a password for Email Aliases in Quick Start Home first.');
        const client = clientAddress(req);
        const wait = loginRetryAfter(client);
        if (wait > 0) {
            const minutes = Math.max(1, Math.ceil(wait / 60000));
            return sendJson(res, 429, { error: `Too many wrong passwords. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.` }, {
                'Retry-After': String(Math.ceil(wait / 1000)),
            });
        }
        const attempt = noteLoginAttempt(client);
        if (!(await verifyPassword(String(body.password ?? '')))) {
            log('failed login from', client);
            await new Promise((r) => setTimeout(r, 500));
            return fail(res, 401, 'That password did not work.');
        }
        noteLoginSuccess(client, attempt);
        const { token } = issueSession();
        const secure = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(token, { secure }) });
    },
    { auth: false },
);

route('POST', /^\/api\/logout$/, async (req, res) => sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearCookie() }), { auth: false });

route('GET', /^\/api\/status$/, async (req, res) => sendJson(res, 200, aliases.status()));

route('POST', /^\/api\/connect$/, async (req, res) => {
    const body = await readBody(req);
    sendJson(res, 200, await aliases.connect(body.token));
});

route('POST', /^\/api\/domain$/, async (req, res) => {
    const body = await readBody(req);
    sendJson(res, 200, await aliases.setDomain(body));
});

route('POST', /^\/api\/disconnect$/, async (req, res) => sendJson(res, 200, aliases.disconnect()));

route('GET', /^\/api\/overview$/, async (req, res) => sendJson(res, 200, await aliases.overview()));

route('GET', /^\/api\/suggest$/, async (req, res) => {
    const { aliases: list } = await aliases.overview();
    sendJson(res, 200, { address: aliases.suggest(new Set(list.map((a) => a.address))) });
});

route('POST', /^\/api\/aliases$/, async (req, res) => {
    const body = await readBody(req);
    const alias = await aliases.create(body);
    log('alias created', alias.address);
    sendJson(res, 201, { alias });
});

// A malformed escape (%E0) is a bad address, not a server fault.
const param = (m) => {
    try {
        return decodeURIComponent(m[1]);
    } catch {
        return '';
    }
};

route('PUT', /^\/api\/aliases\/([^/]+)$/, async (req, res, m) => {
    const body = await readBody(req);
    sendJson(res, 200, { alias: await aliases.update(param(m), body) });
});

route('DELETE', /^\/api\/aliases\/([^/]+)$/, async (req, res, m) => {
    await aliases.remove(param(m));
    log('alias deleted', param(m));
    sendJson(res, 200, { ok: true });
});

route('POST', /^\/api\/inboxes$/, async (req, res) => {
    const body = await readBody(req);
    await aliases.addInbox(body);
    sendJson(res, 201, { ok: true });
});

route('PUT', /^\/api\/inboxes\/([^/]+)$/, async (req, res, m) => {
    const body = await readBody(req);
    aliases.renameInbox(param(m), body.name);
    sendJson(res, 200, { ok: true });
});

route('DELETE', /^\/api\/inboxes\/([^/]+)$/, async (req, res, m) => {
    await aliases.removeInbox(param(m));
    sendJson(res, 200, { ok: true });
});

// --------------------------------------------------------------- server --

/* A browser page on another site cannot make changes here on somebody's behalf. */
function crossOrigin(req) {
    const origin = req.headers.origin;
    if (origin) {
        try {
            return new URL(origin).host !== req.headers.host;
        } catch {
            return true;
        }
    }
    return req.headers['sec-fetch-site'] === 'cross-site';
}

async function handle(req, res) {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    let url;
    try {
        url = new URL(req.url, 'http://localhost');
    } catch {
        return fail(res, 400, 'Bad request.');
    }
    const isApi = url.pathname.startsWith('/api/') || url.pathname === '/healthz';
    if (!isApi) return serveStatic(req, res, url.pathname);

    const match = routes.find((r) => r.method === req.method && r.pattern.test(url.pathname));
    if (!match) return fail(res, 404, 'Not found');
    if (match.auth) {
        if (!authConfigured()) return fail(res, 503, 'Set a password for Email Aliases in Quick Start Home first.');
        if (!isAuthenticated(req)) return fail(res, 401, 'Not signed in.');
    }
    if (['POST', 'PUT', 'DELETE'].includes(req.method) && crossOrigin(req)) return fail(res, 403, 'Cross-origin request refused.');

    try {
        await match.handler(req, res, match.pattern.exec(url.pathname), url);
    } catch (err) {
        if (err instanceof HttpError || err instanceof aliases.AliasError || err instanceof CloudflareError) {
            if (!res.headersSent) fail(res, err.status, err.message);
            return;
        }
        log('request failed', url.pathname, err);
        if (!res.headersSent) fail(res, 500, 'Something went wrong on the server.');
    }
}

const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
        log('request failed outside its handler', req.url, err);
        try {
            if (!res.headersSent) fail(res, 500, 'Something went wrong on the server.');
            else res.destroy();
        } catch {
            res.destroy();
        }
    });
});

ensureDataDir();
server.listen(PORT, '0.0.0.0', () => {
    log(`Email Aliases listening on :${PORT}`);
    if (!authConfigured()) log('no password set -- everything is refused until Quick Start Home sets one');
});
