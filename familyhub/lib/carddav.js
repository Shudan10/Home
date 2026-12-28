import {
    davUser,
    element,
    errorBody,
    esc,
    hash,
    href,
    ITEM_NAME,
    kids,
    multistatus,
    NS,
    parseXml,
    preconditions,
    quoted,
    readText,
    send,
    wanted,
} from './caldav.js';
import {
    bookForUser,
    books,
    contactFile,
    contactFromPhone,
    contactUid,
    loadContacts,
    MAX_PHOTO,
    normaliseContact,
    readPhoto,
    removePhoto,
    saveContacts,
    writePhoto,
} from './contacts.js';
import { loadMembers } from './family.js';

/*
 * The family's contacts as a CardDAV account: what an iPhone adds under
 * Settings → Contacts → Contacts Accounts → Add Account → Other → Add CardDAV
 * Account. Both ways, like the calendar account in lib/caldav.js, which this
 * shares its sign-in, its principal and its XML with.
 *
 *   /dav/addressbooks/<book>/            a book's home
 *   /dav/addressbooks/<book>/contacts/   the book itself, a vCard per contact
 *
 * <book> is "family" or a person's id. The phone is sent to one of them by
 * the user name it signed in with (bookForUser): the iPhone's Contacts app
 * shows one address book per account, so a person who wants the family's
 * and their own adds the account twice.
 *
 * Enough of CardDAV (RFC 6352) for the Apple apps: PROPFIND, and the
 * addressbook-multiget and addressbook-query reports, with PUT and DELETE.
 * A phone keeps up by the ctag and the ETags, as it does with the calendars.
 */

const ROOT = '/dav/addressbooks/';
const PRINCIPAL = '/dav/principal/';
/* A contact's photo makes it far bigger than an event can be. */
const MAX_CARD = MAX_PHOTO * 1.4 + 256 * 1024;

const bookHome = (key) => `${ROOT}${key}/`;
const bookPath = (key) => `${ROOT}${key}/contacts/`;
const itemName = (c) => c.href ?? `${c.id}.vcf`;

function snapshot() {
    const members = loadMembers();
    const contacts = loadContacts();
    const collections = books(members).map((book) => {
        const path = bookPath(book.key);
        const items = contacts
            .filter((c) => c.book === book.key)
            .map((c) => ({
                kind: 'item',
                path: `${path}${itemName(c)}`,
                thing: c,
                // From the card without its photo, and the photo's own hash:
                // so that knowing whether anything changed does not mean
                // reading every photo there is.
                etag: quoted(hash(`${contactFile(c)}|${c.photo?.hash ?? ''}`).slice(0, 24)),
            }));
        return {
            kind: 'addressbook',
            path,
            book,
            items,
            ctag: hash(`${book.name}|${items.map((i) => `${i.path}${i.etag}`).join('|')}`).slice(0, 24),
        };
    });
    return { members, contacts, collections };
}

/** The card a phone is given, photo and all. Made only when asked for. */
const cardText = (item) => contactFile(item.thing, readPhoto(item.thing));

function resolve(pathname, snap) {
    let p;
    try {
        p = decodeURIComponent(pathname);
    } catch {
        return null;
    }
    const dir = p.endsWith('/') ? p : `${p}/`;
    if (dir === ROOT) return { kind: 'root', path: ROOT };
    const home = snap.collections.find((c) => bookHome(c.book.key) === dir);
    if (home) return { kind: 'home', path: dir, book: home.book, collection: home };
    const coll = snap.collections.find((c) => c.path === dir);
    if (coll) return coll;
    const slash = p.lastIndexOf('/');
    const parent = snap.collections.find((c) => c.path === p.slice(0, slash + 1));
    if (!parent) return null;
    const found = parent.items.find((i) => i.path === p);
    return found ? { ...found, parent } : { kind: 'missing', path: p, parent, name: p.slice(slash + 1) };
}

const READ = ['read', 'read-current-user-privilege-set'];
const WRITE = [...READ, 'write', 'write-content', 'write-properties', 'bind', 'unbind'];
const privileges = (list) => list.map((p) => `<d:privilege><d:${p}/></d:privilege>`).join('');

function propValue(res, ns, name, opts = {}) {
    const isBook = res.kind === 'addressbook';
    if (ns === NS.DAV) {
        switch (name) {
            case 'resourcetype':
                if (isBook) return '<d:collection/><card:addressbook/>';
                return res.kind === 'item' ? '' : '<d:collection/>';
            case 'displayname':
                if (isBook) return esc(res.book.member ? `${res.book.name}'s contacts` : 'Family contacts');
                if (res.kind === 'home') return esc(res.book.name);
                return res.kind === 'root' ? 'Family Hub contacts' : undefined;
            case 'current-user-principal':
            case 'principal-URL':
                return href(PRINCIPAL);
            case 'owner':
                return isBook ? href(PRINCIPAL) : undefined;
            case 'current-user-privilege-set':
                return privileges(isBook || res.kind === 'item' ? WRITE : READ);
            case 'supported-report-set':
                if (!isBook && res.kind !== 'home') return undefined;
                return ['addressbook-multiget', 'addressbook-query']
                    .map((r) => `<d:supported-report><d:report><card:${r}/></d:report></d:supported-report>`)
                    .join('');
            case 'getetag':
                if (res.kind === 'item') return esc(res.etag);
                return isBook ? esc(quoted(res.ctag)) : undefined;
            case 'getcontenttype':
                return res.kind === 'item' ? 'text/vcard; charset=utf-8' : undefined;
            case 'getlastmodified':
                if (res.kind !== 'item') return undefined;
                return new Date(res.thing.updatedAt ?? res.thing.createdAt ?? 0).toUTCString();
            default:
                return undefined;
        }
    }
    if (ns === NS.CARD) {
        switch (name) {
            case 'addressbook-home-set':
                return href(bookHome(bookForUser(opts.user, opts.members)));
            case 'addressbook-description':
                return isBook ? esc(res.book.member ? `${res.book.name}'s own contacts` : "The family's contacts") : undefined;
            case 'supported-address-data':
                return isBook ? '<card:address-data-type content-type="text/vcard" version="3.0"/>' : undefined;
            case 'max-resource-size':
                return isBook ? String(Math.floor(MAX_CARD)) : undefined;
            case 'address-data':
                return res.kind === 'item' && opts.data ? esc(cardText(res)) : undefined;
            default:
                return undefined;
        }
    }
    if (ns === NS.CS && name === 'getctag') return isBook ? esc(res.ctag) : undefined;
    return undefined;
}

const ALLPROP = ['resourcetype', 'displayname', 'getetag', 'getcontenttype', 'getlastmodified'].map((name) => ({ ns: NS.DAV, name }));

function response(res, props, opts) {
    const found = [];
    const missing = [];
    for (const { ns, name } of props ?? ALLPROP) {
        const v = propValue(res, ns, name, opts);
        if (v === undefined) missing.push(element(ns, name));
        else found.push(element(ns, name, v));
    }
    const stat = (list, status) =>
        list.length ? `<d:propstat><d:prop>${list.join('')}</d:prop><d:status>HTTP/1.1 ${status}</d:status></d:propstat>` : '';
    return `<d:response>${href(res.path)}${stat(found, '200 OK')}${props ? stat(missing, '404 Not Found') : ''}</d:response>`;
}

function children(res, snap) {
    if (res.kind === 'root') return snap.collections.map((c) => ({ kind: 'home', path: bookHome(c.book.key), book: c.book, collection: c }));
    if (res.kind === 'home') return [res.collection];
    if (res.kind === 'addressbook') return res.items;
    return [];
}

function propfind(req, res, url, snap, body) {
    const target = resolve(url.pathname, snap);
    if (!target || target.kind === 'missing') return send(res, 404);
    const depth = String(req.headers.depth ?? 'infinity').trim();
    const ask = wanted(body);
    const opts = { user: davUser(req), members: snap.members };
    const out = [response(target, ask, opts)];
    if (depth !== '0') for (const child of children(target, snap)) out.push(response(child, ask, opts));
    send(res, 207, multistatus(out));
}

function report(req, res, url, snap, body) {
    const target = resolve(url.pathname, snap);
    if (!target || target.kind === 'missing') return send(res, 404);
    const ask = wanted(body) ?? [{ ns: NS.DAV, name: 'getetag' }];
    const opts = { data: true };
    if (body?.ns === NS.CARD && body.name === 'addressbook-multiget') {
        const out = kids(body, NS.DAV, 'href').map((h) => {
            const path = h.text.trim().replace(/^https?:\/\/[^/]+/i, '');
            const item = resolve(path, snap);
            if (!item || item.kind !== 'item') return `<d:response>${href(path)}<d:status>HTTP/1.1 404 Not Found</d:status></d:response>`;
            return response({ ...item, path }, ask, opts);
        });
        return send(res, 207, multistatus(out));
    }
    if (body?.ns === NS.CARD && body.name === 'addressbook-query') {
        // Every contact, whatever the filter, as the calendars do.
        const items = target.kind === 'addressbook' ? target.items : target.kind === 'item' ? [target] : [];
        return send(res, 207, multistatus(items.map((i) => response(i, ask, opts))));
    }
    send(res, 403, errorBody('d:supported-report', 'That report is not supported here.'));
}

function getItem(req, res, url, snap) {
    const target = resolve(url.pathname, snap);
    if (!target || target.kind !== 'item') return send(res, 404);
    send(res, 200, req.method === 'HEAD' ? '' : cardText(target), { 'Content-Type': 'text/vcard; charset=utf-8', ETag: target.etag });
}

class Refusal extends Error {
    constructor(message, condition = 'card:valid-address-data') {
        super(message);
        this.condition = condition;
    }
}

/* `text` is the card, read before `snap` was taken: see handleCardDav. */
function put(req, res, url, snap, text) {
    const target = resolve(url.pathname, snap);
    if (!target || (target.kind !== 'item' && target.kind !== 'missing')) {
        return send(res, 403, errorBody('d:need-privileges', 'Only contacts can be saved here.'));
    }
    if (target.kind === 'missing' && !ITEM_NAME.test(target.name)) {
        return send(res, 403, errorBody('card:valid-address-data', 'Not a name for a contact.'));
    }
    const current = target.kind === 'item' ? target.thing : null;
    if (!preconditions(req, current ? target : null)) return send(res, 412);

    let parsed;
    try {
        parsed = contactFromPhone(text);
    } catch (err) {
        throw new Refusal(err.message);
    }
    const book = target.parent.book.key;
    const contacts = snap.contacts;
    if (!current && parsed.uid && contacts.some((c) => c.book === book && contactUid(c) === parsed.uid)) {
        throw new Refusal('That contact is already in this address book under another name.', 'card:no-uid-conflict');
    }

    let contact;
    if (parsed.group) {
        contact = { ...(current ?? {}), id: current?.id ?? `c_${hash(`${Date.now()}${Math.random()}`).slice(0, 12)}`, book, kind: 'group', raw: parsed.raw };
        contact.updatedAt = new Date().toISOString();
        contact.createdAt ??= contact.updatedAt;
    } else {
        const made = normaliseContact({ ...parsed.input, book }, [book], current, contacts.length);
        if (made.errors.length) throw new Refusal(made.errors[0]);
        contact = made.contact;
        if (parsed.extra.length) contact.extra = parsed.extra;
        else delete contact.extra;
        // A card always comes whole, so one with no photo is one whose photo was taken off.
        try {
            contact.photo = writePhoto(contact.id, parsed.photo);
        } catch (err) {
            throw new Refusal(err.message);
        }
    }
    if (!current) {
        contact.uid = parsed.uid ?? contactUid(contact);
        contact.href = target.name;
    }
    saveContacts(current ? contacts.map((c) => (c === current ? contact : c)) : [...contacts, contact]);
    // No ETag back, as with events: what is kept is the hub's version of the card.
    send(res, current ? 204 : 201);
}

function remove(req, res, url, snap) {
    const target = resolve(url.pathname, snap);
    if (!target || target.kind === 'missing') return send(res, 404);
    if (target.kind !== 'item') return send(res, 403, errorBody('d:need-privileges', 'Address books are the family, and are changed in Family Hub.'));
    if (!preconditions(req, target)) return send(res, 412);
    saveContacts(snap.contacts.filter((c) => c !== target.thing));
    removePhoto(target.thing.id);
    send(res, 204);
}

/* A phone naming or colouring an address book: answered as done, and not kept. */
function proppatch(res, url, snap, body) {
    const target = resolve(url.pathname, snap);
    if (!target || target.kind === 'missing') return send(res, 404);
    const names = [...kids(body, NS.DAV, 'set'), ...kids(body, NS.DAV, 'remove')]
        .flatMap((s) => kids(s, NS.DAV, 'prop'))
        .flatMap((p) => p.children.map((c) => element(c.ns, c.name)));
    send(
        res,
        207,
        multistatus([
            `<d:response>${href(target.path)}<d:propstat><d:prop>${names.join('')}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`,
        ]),
    );
}

/** Answers one request under /dav/addressbooks. Signed in the way lib/caldav.js is. */
export async function handleCardDav(req, res, url, { authorised, log }) {
    if (req.method === 'OPTIONS') return send(res, 200);
    const auth = await authorised();
    if (auth !== true) {
        if (auth === 'throttled') return send(res, 429, '', { 'Retry-After': '900' });
        return send(res, 401, '', { 'WWW-Authenticate': 'Basic realm="Family Hub", charset="UTF-8"' });
    }
    try {
        // The card first, then the store, as in lib/caldav.js: a photo can take
        // a while to arrive, and a snapshot from before it would be written
        // back over anything saved meanwhile.
        const putText = req.method === 'PUT' ? await readText(req, MAX_CARD) : null;
        const snap = snapshot();
        switch (req.method) {
            case 'PROPFIND':
                return propfind(req, res, url, snap, parseXml(await readText(req)));
            case 'REPORT':
                return report(req, res, url, snap, parseXml(await readText(req)));
            case 'PROPPATCH':
                return proppatch(res, url, snap, parseXml(await readText(req)));
            case 'GET':
            case 'HEAD':
                return getItem(req, res, url, snap);
            case 'PUT':
                return put(req, res, url, snap, putText);
            case 'DELETE':
                return remove(req, res, url, snap);
            case 'MKCOL':
            case 'MOVE':
                return send(res, 403, errorBody('d:need-privileges', 'Address books are the family: add someone in Family Hub to give them one.'));
            default:
                return send(res, 405);
        }
    } catch (err) {
        if (err instanceof Refusal) {
            log('contacts account refused', req.method, url.pathname, err.message);
            return send(res, 403, errorBody(err.condition, err.message));
        }
        if (err.status === 413) return send(res, 413);
        throw err;
    }
}
