import crypto from 'node:crypto';
import fs from 'node:fs';
import { escapeText, fold } from './ical.js';
import { dataPath, isIsoDate, readJson, writeJson } from './store.js';

/*
 * The family's contacts: the doctor, the school, the grandparents.
 *
 * In address books: one for the family, and one for each person. Everybody
 * signed in sees all of them -- there is one family password -- so a person's
 * own book is for tidiness, not for secrets.
 *
 * The same contacts are in the iPhone's Contacts app, as a CardDAV account
 * (see lib/carddav.js), and are written and read as vCards here. Like events
 * and reminders, whatever a phone puts on a contact that the hub has no field
 * for is kept as it came and sent back with the rest.
 *
 * Photos are files of their own beside contacts.json, so that the list of
 * every contact stays small enough to read whole on each request.
 */

const FILE = dataPath('contacts.json');
const PHOTO_DIR = dataPath('contact-photos');

export const FAMILY_BOOK = 'family';
const MAX_CONTACTS = 2000;
const MAX_EACH = 20; // phones, emails, addresses on one contact
export const MAX_PHOTO = 2 * 1024 * 1024;

export const PHONE_LABELS = ['mobile', 'iPhone', 'home', 'work', 'main', 'home fax', 'work fax', 'pager', 'other'];
export const EMAIL_LABELS = ['home', 'work', 'other'];
export const ADDRESS_LABELS = ['home', 'work', 'other'];

export const loadContacts = () => readJson(FILE, []);
export const saveContacts = (list) => writeJson(FILE, list);

const newId = () => `c_${crypto.randomBytes(6).toString('hex')}`;

// ---------------------------------------------------------------- books --

/** The address books: the family's, then one for each person. */
export function books(members) {
    return [
        { key: FAMILY_BOOK, member: null, name: 'Family', colour: '#8E8E93' },
        ...members.map((m) => ({ key: m.id, member: m.id, name: m.name, colour: m.colour })),
    ];
}

/*
 * Which book a phone's user name opens.
 *
 * An iPhone's Contacts app shows one address book per account, so the user
 * name is how a phone picks one: a person's name opens their book, and
 * anything else -- "family" -- the family's. The password is the family's
 * either way.
 */
export function bookForUser(user, members) {
    const name = String(user ?? '').trim().toLowerCase();
    return members.find((m) => m.name.trim().toLowerCase() === name)?.id ?? FAMILY_BOOK;
}

/** Taken off the family list: their contacts become the family's, as their reminders become everybody's. */
export function unassignMember(memberId) {
    const contacts = loadContacts();
    let changed = false;
    for (const c of contacts) {
        if (c.book === memberId) {
            c.book = FAMILY_BOOK;
            changed = true;
        }
    }
    if (changed) saveContacts(contacts);
}

// ---------------------------------------------------------------- names --

/** What a contact is called on screen: their name, else their company, else how to reach them. */
export function displayName(c) {
    const name = [c.first, c.last].filter(Boolean).join(' ').trim();
    return name || c.org || c.phones?.[0]?.value || c.emails?.[0]?.value || 'No name';
}

// --------------------------------------------------------------- photos --

const photoFile = (id) => `${PHOTO_DIR}/${id}`;

/** What a photo is, from its first bytes: only JPEG and PNG are kept. */
function photoType(buf) {
    if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
    if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
    return null;
}

export function readPhoto(contact) {
    if (!contact.photo) return null;
    try {
        return fs.readFileSync(photoFile(contact.id));
    } catch {
        return null;
    }
}

/** Keeps `buf` as the contact's photo, or takes it away with null. Returns what goes in `photo`. */
export function writePhoto(id, buf) {
    if (!buf) {
        fs.rmSync(photoFile(id), { force: true });
        return null;
    }
    const type = photoType(buf);
    if (!type) throw new Error('A photo has to be a JPEG or PNG.');
    if (buf.length > MAX_PHOTO) throw new Error('That photo is too big.');
    fs.mkdirSync(PHOTO_DIR, { recursive: true });
    const tmp = `${photoFile(id)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, photoFile(id));
    return { type, hash: crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16) };
}

export const removePhoto = (id) => fs.rmSync(photoFile(id), { force: true });

// ------------------------------------------------------------ birthdays --

/* '1990-05-12', or '--05-12' when the year is not known. */
const BIRTHDAY = /^(?:(\d{4})-|--)(\d{2})-(\d{2})$/;

export function validBirthday(s) {
    const m = BIRTHDAY.exec(String(s ?? ''));
    if (!m) return false;
    // Checked against a leap year when there is no year, so 29 February is allowed.
    return isIsoDate(`${m[1] ?? '2000'}-${m[2]}-${m[3]}`);
}

/*
 * The family's birthdays between two dates, as the calendar's occurrences.
 *
 * A 29 February birthday is on the 28th in other years: a birthday is had
 * every year, unlike an event on the 29th, which waits for one.
 */
export function birthdays(contacts, members, from, to) {
    const out = [];
    const y0 = Number(from.slice(0, 4));
    const y1 = Number(to.slice(0, 4));
    for (const c of contacts) {
        if (c.kind === 'group' || !validBirthday(c.birthday)) continue;
        const [, born, mm, dd] = BIRTHDAY.exec(c.birthday);
        const member = members.find((m) => m.id === c.book)?.id;
        for (let y = y0; y <= y1; y++) {
            let date = `${y}-${mm}-${dd}`;
            if (!isIsoDate(date)) date = `${y}-${mm}-28`;
            if (date < from || date > to) continue;
            const age = born === undefined ? null : y - Number(born);
            if (age !== null && age < 0) continue;
            const name = displayName(c);
            out.push({
                id: `bday-${c.id}`,
                contact: c.id,
                birthday: true,
                title: `🎂 ${name}${age ? ` (${age})` : ''}`,
                date,
                occurrence: date,
                allDay: true,
                start: null,
                end: null,
                members: member ? [member] : [],
                location: '',
                repeat: 'yearly',
                every: 1,
                continues: false,
                lastDay: true,
            });
        }
    }
    return out;
}

// --------------------------------------------------------- from the hub --

const str = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').trim().slice(0, max);
const oneLine = (v, max) => str(v, max).replace(/\s*\n\s*/g, ' ');

/* A label as chosen in the hub, or one a phone sent that the hub has no name for. */
const label = (v, fallback) => oneLine(v, 40) || fallback;

/**
 * A contact as the hub's editor sends it, checked. `existing` keeps what the
 * editor does not show: the phone's names for it, and the details the hub has
 * no field for.
 */
export function normaliseContact(input, bookKeys, existing = null, count = 0) {
    const errors = [];
    const phones = (Array.isArray(input.phones) ? input.phones : [])
        .map((p) => ({ label: label(p?.label, 'mobile'), value: oneLine(p?.value, 60) }))
        .filter((p) => p.value)
        .slice(0, MAX_EACH);
    const emails = (Array.isArray(input.emails) ? input.emails : [])
        .map((e) => ({ label: label(e?.label, 'home'), value: oneLine(e?.value, 200) }))
        .filter((e) => e.value)
        .slice(0, MAX_EACH);
    const addresses = (Array.isArray(input.addresses) ? input.addresses : [])
        .map((a) => ({
            label: label(a?.label, 'home'),
            street: str(a?.street, 300),
            city: oneLine(a?.city, 100),
            region: oneLine(a?.region, 100),
            postcode: oneLine(a?.postcode, 30),
            country: oneLine(a?.country, 100),
        }))
        .filter((a) => a.street || a.city || a.region || a.postcode || a.country)
        .slice(0, MAX_EACH);

    const contact = {
        id: existing?.id ?? newId(),
        book: bookKeys.includes(input.book) ? input.book : existing?.book ?? FAMILY_BOOK,
        first: oneLine(input.first, 100),
        last: oneLine(input.last, 100),
        org: oneLine(input.org, 200),
        phones,
        emails,
        addresses,
        birthday: null,
        notes: str(input.notes, 5000),
        photo: existing?.photo ?? null,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
        updatedAt: new Date().toISOString(),
    };
    if (input.birthday) {
        if (validBirthday(input.birthday)) contact.birthday = String(input.birthday);
        else errors.push('That birthday is not a real date.');
    }
    if (existing?.uid) contact.uid = existing.uid;
    if (existing?.href) contact.href = existing.href;
    if (existing?.extra?.length) contact.extra = existing.extra;
    if (!contact.first && !contact.last && !contact.org && !phones.length && !emails.length) {
        errors.push('Give them a name, or a number or email at least.');
    }
    if (!existing && count >= MAX_CONTACTS) errors.push(`The address books top out at ${MAX_CONTACTS} contacts.`);
    return { contact, errors };
}

// ---------------------------------------------------------------- vCard --

/** One vCard content line: its group, name, parameters (every TYPE kept) and value. */
function parseLine(line) {
    let i = 0;
    while (i < line.length && line[i] !== ';' && line[i] !== ':') i++;
    const full = line.slice(0, i);
    const dot = full.indexOf('.');
    const group = dot > 0 ? full.slice(0, dot).toLowerCase() : null;
    const name = (dot > 0 ? full.slice(dot + 1) : full).toUpperCase();
    const params = {};
    while (line[i] === ';') {
        i++;
        let j = i;
        let inQuote = false;
        while (j < line.length && (inQuote || (line[j] !== ';' && line[j] !== ':'))) {
            if (line[j] === '"') inQuote = !inQuote;
            j++;
        }
        const part = line.slice(i, j);
        const eq = part.indexOf('=');
        // vCard 2.1 writes bare types: TEL;CELL:...
        const key = (eq < 0 ? 'TYPE' : part.slice(0, eq)).toUpperCase();
        const values = (eq < 0 ? part : part.slice(eq + 1)).split(',').map((v) => v.replace(/^"|"$/g, ''));
        params[key] = [...(params[key] ?? []), ...values];
        i = j;
    }
    return { group, name, params, value: line.slice(i + 1), raw: line };
}

/** The vCards in `text`, each as its list of content lines. */
export function parseCards(text) {
    const raw = String(text)
        .replace(/^\uFEFF/, '')
        .replace(/\r?\n[ \t]/g, '')
        .split(/\r?\n/);
    // vCard 2.1, which older Android phones and Outlook export, can break a
    // quoted-printable value over lines with a trailing "=".
    const lines = [];
    for (const line of raw) {
        const prev = lines.at(-1);
        if (prev !== undefined && /QUOTED-PRINTABLE/i.test(prev.slice(0, prev.indexOf(':'))) && prev.endsWith('=')) {
            lines[lines.length - 1] = prev.slice(0, -1) + line;
        } else if (line.trim()) lines.push(line);
    }
    const cards = [];
    let current = null;
    for (const line of lines) {
        const p = decodeQuotedPrintable(parseLine(line));
        if (p.name === 'BEGIN' && p.value.trim().toUpperCase() === 'VCARD') current = [];
        else if (p.name === 'END' && p.value.trim().toUpperCase() === 'VCARD') {
            if (current) cards.push(current);
            current = null;
        } else if (current) current.push(p);
    }
    return cards;
}

/* A quoted-printable value, decoded as UTF-8, and its line rewritten without the encoding. */
function decodeQuotedPrintable(p) {
    if (!(p.params.ENCODING ?? []).some((e) => /^quoted-printable$/i.test(e))) return p;
    const bytes = [];
    const v = p.value;
    for (let i = 0; i < v.length; i++) {
        if (v[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(v.slice(i + 1, i + 3))) {
            bytes.push(parseInt(v.slice(i + 1, i + 3), 16));
            i += 2;
        } else bytes.push(...Buffer.from(v[i]));
    }
    // Line breaks in a vCard 2.1 value are written =0D=0A. Decoded, they go
    // back in as vCard's own \n, so the line can never become two lines --
    // here, or in a card written out later with this line kept in it.
    const value = Buffer.from(bytes).toString('utf8').replace(/\r\n|\r|\n/g, '\\n');
    const params = { ...p.params };
    delete params.ENCODING;
    delete params.CHARSET;
    const head = `${p.group ? `${p.group}.` : ''}${p.name}${Object.entries(params)
        .map(([k, vals]) => vals.map((x) => `;${k}=${x}`).join(''))
        .join('')}`;
    return { ...p, params, value, raw: `${head}:${value}` };
}

/* Undoes vCard escaping: \n, \, \; and \\. */
const unescape = (s) => String(s ?? '').replace(/\\([nN,;\\])/g, (m, c) => (c === 'n' || c === 'N' ? '\n' : c));

/** A structured value (N, ADR, ORG) split at its unescaped semicolons. */
function parts(value) {
    const out = [''];
    for (let i = 0; i < value.length; i++) {
        if (value[i] === '\\' && i + 1 < value.length) {
            out[out.length - 1] += value[i] + value[i + 1];
            i++;
        } else if (value[i] === ';') out.push('');
        else out[out.length - 1] += value[i];
    }
    return out.map(unescape);
}

const types = (p) => new Set((p.params.TYPE ?? []).map((t) => t.toLowerCase()));

/* Apple's own labels are written _$!<Mobile>!$_; anything else is a label somebody typed. */
const appleLabel = (s) => {
    const m = /^_\$!<(.+)>!\$_$/.exec(s);
    if (!m) return s;
    const known = { mobile: 'mobile', home: 'home', work: 'work', main: 'main', other: 'other', homefax: 'home fax', workfax: 'work fax', pager: 'pager' };
    return known[m[1].toLowerCase()] ?? m[1];
};

function phoneLabel(p) {
    const t = types(p);
    if (t.has('iphone')) return 'iPhone';
    if (t.has('fax')) return t.has('home') ? 'home fax' : t.has('work') ? 'work fax' : 'other';
    for (const k of ['cell', 'main', 'pager', 'home', 'work', 'other']) if (t.has(k)) return k === 'cell' ? 'mobile' : k;
    return 'other';
}

const placeLabel = (p) => {
    const t = types(p);
    return t.has('home') ? 'home' : t.has('work') ? 'work' : 'other';
};

/* The properties the hub reads into fields, and writes itself. */
const MANAGED = new Set(['VERSION', 'PRODID', 'UID', 'N', 'FN', 'ORG', 'TEL', 'EMAIL', 'ADR', 'BDAY', 'NOTE', 'PHOTO', 'REV']);
const MAX_EXTRA_LINES = 60;
const MAX_EXTRA_LINE = 8000;

/** A plain YYYY-MM-DD or --MM-DD from a BDAY, or null. Apple says "no year" with the year 1604. */
function birthdayOf(p) {
    const v = p.value.trim();
    const m = /^(\d{4}|--)-?(\d{2})-?(\d{2})/.exec(v);
    if (!m) return null;
    const noYear = m[1] === '--' || p.params['X-APPLE-OMIT-YEAR'] || m[1] === '1604';
    const b = noYear ? `--${m[2]}-${m[3]}` : `${m[1]}-${m[2]}-${m[3]}`;
    return validBirthday(b) ? b : null;
}

/** A photo's bytes, inline as vCard 3 (ENCODING=b) or vCard 4 (a data: URI) writes it. Not a link to one. */
function photoOf(p) {
    let data = p.value.trim();
    const uri = /^data:image\/[a-z]+;base64,(.*)$/is.exec(data);
    if (uri) data = uri[1];
    else if (!(p.params.ENCODING ?? []).some((e) => /^b(ase64)?$/i.test(e))) return null;
    const buf = Buffer.from(data.replace(/\s+/g, ''), 'base64');
    return buf.length ? buf : null;
}

/**
 * A vCard from a phone as the hub's fields, plus what goes with them: its
 * UID, its photo, and the lines the hub has no field for.
 *
 * Contact groups -- which the Mac's Contacts app saves as vCards too -- are
 * kept whole and sent back as they came: `{ group: true, raw }`.
 */
export function contactFromPhone(text) {
    const cards = parseCards(text);
    if (cards.length !== 1) throw new Error('Send one contact at a time.');
    return contactFromCard(cards[0], text);
}

/** One parsed card as contactFromPhone describes. `text` is kept whole for a group. */
function contactFromCard(lines, text) {
    const get = (name) => lines.find((p) => p.name === name);
    const uid = get('UID')?.value.trim() || null;
    const kind = (get('X-ADDRESSBOOKSERVER-KIND') ?? get('KIND'))?.value.trim().toLowerCase();
    if (kind === 'group') return { uid, group: true, raw: String(text).slice(0, 256 * 1024) };

    // Labels a phone typed in are on an X-ABLabel line in the same group.
    const labels = new Map(lines.filter((p) => p.name === 'X-ABLABEL' && p.group).map((p) => [p.group, appleLabel(unescape(p.value))]));
    const labelled = (p, fallback) => (p.group && labels.has(p.group) ? labels.get(p.group) : fallback(p));
    const managedGroups = new Set(lines.filter((p) => MANAGED.has(p.name) && p.group).map((p) => p.group));

    const n = get('N') ? parts(get('N').value) : [];
    const fn = unescape(get('FN')?.value ?? '').trim();
    const org = get('ORG') ? parts(get('ORG').value).filter(Boolean).join(', ') : '';
    let first = (n[1] ?? '').trim();
    const last = (n[0] ?? '').trim();
    // A card with only a full name, which some apps write.
    if (!first && !last && fn && fn !== org) first = fn;

    const input = {
        first,
        last,
        org,
        phones: lines.filter((p) => p.name === 'TEL').map((p) => ({ label: labelled(p, phoneLabel), value: unescape(p.value).replace(/^tel:/i, '') })),
        emails: lines.filter((p) => p.name === 'EMAIL').map((p) => ({ label: labelled(p, placeLabel), value: unescape(p.value).replace(/^mailto:/i, '') })),
        addresses: lines
            .filter((p) => p.name === 'ADR')
            .map((p) => {
                const a = parts(p.value);
                const street = [a[0], a[1], a[2]].filter(Boolean).join('\n');
                return { label: labelled(p, placeLabel), street, city: a[3] ?? '', region: a[4] ?? '', postcode: a[5] ?? '', country: a[6] ?? '' };
            }),
        birthday: get('BDAY') ? birthdayOf(get('BDAY')) : null,
        notes: unescape(get('NOTE')?.value ?? ''),
    };
    const photoLine = get('PHOTO');
    const photo = photoLine ? photoOf(photoLine) : null;

    const extra = lines
        .filter((p) => !MANAGED.has(p.name) && !(p.group && managedGroups.has(p.group)) && p.raw.length <= MAX_EXTRA_LINE)
        // A photo given as a link is kept as one, since there are no bytes to keep.
        .concat(photoLine && !photo && photoLine.raw.length <= MAX_EXTRA_LINE ? [photoLine] : [])
        .slice(0, MAX_EXTRA_LINES)
        .map((p) => p.raw);
    return { uid, input, photo, extra };
}

// ------------------------------------------------------------- writing --

export const contactUid = (c) => c.uid ?? `${c.id}@family-hub`;

const PHONE_TYPES = {
    mobile: 'type=CELL;type=VOICE',
    iPhone: 'type=IPHONE;type=CELL;type=VOICE',
    home: 'type=HOME;type=VOICE',
    work: 'type=WORK;type=VOICE',
    main: 'type=MAIN',
    'home fax': 'type=HOME;type=FAX',
    'work fax': 'type=WORK;type=FAX',
    pager: 'type=PAGER',
};
const PLACE_TYPES = { home: 'type=HOME', work: 'type=WORK' };

const stamp = (iso) => new Date(iso ?? Date.now()).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

/**
 * A contact as the vCard a phone is given: vCard 3.0, which is what the
 * iPhone itself writes. `photo` is the photo's bytes, or null.
 */
export function contactFile(c, photo = null) {
    if (c.kind === 'group') return c.raw.endsWith('\n') ? c.raw : `${c.raw}\r\n`;
    const lines = ['BEGIN:VCARD', 'VERSION:3.0', 'PRODID:-//Family Hub//Contacts//EN', `UID:${contactUid(c)}`];
    lines.push(`N:${[c.last, c.first, '', '', ''].map(escapeText).join(';')}`);
    lines.push(`FN:${escapeText(displayName(c))}`);
    if (c.org) lines.push(`ORG:${escapeText(c.org)};`);
    // Labels a phone has no type for go in a group of their own, the way Apple
    // writes them. Named hub1, hub2... so they cannot meet a group kept in `extra`.
    let group = 0;
    const custom = (name, params, value, text) => {
        group += 1;
        lines.push(`hub${group}.${name}${params ? `;${params}` : ''}:${value}`, `hub${group}.X-ABLabel:${escapeText(text)}`);
    };
    c.phones.forEach((p, i) => {
        const pref = i === 0 ? ';type=pref' : '';
        if (PHONE_TYPES[p.label]) lines.push(`TEL;${PHONE_TYPES[p.label]}${pref}:${escapeText(p.value)}`);
        else custom('TEL', `type=VOICE${pref}`, escapeText(p.value), p.label === 'other' ? '_$!<Other>!$_' : p.label);
    });
    c.emails.forEach((e, i) => {
        const pref = i === 0 ? ';type=pref' : '';
        if (PLACE_TYPES[e.label]) lines.push(`EMAIL;type=INTERNET;${PLACE_TYPES[e.label]}${pref}:${escapeText(e.value)}`);
        else custom('EMAIL', `type=INTERNET${pref}`, escapeText(e.value), e.label === 'other' ? '_$!<Other>!$_' : e.label);
    });
    c.addresses.forEach((a, i) => {
        const pref = i === 0 ? ';type=pref' : '';
        const value = ['', '', a.street, a.city, a.region, a.postcode, a.country].map(escapeText).join(';');
        if (PLACE_TYPES[a.label]) lines.push(`ADR;${PLACE_TYPES[a.label]}${pref}:${value}`);
        else custom('ADR', pref.slice(1), value, a.label === 'other' ? '_$!<Other>!$_' : a.label);
    });
    if (c.birthday) {
        lines.push(c.birthday.startsWith('--') ? `BDAY;X-APPLE-OMIT-YEAR=1604:1604${c.birthday.slice(1)}` : `BDAY;VALUE=date:${c.birthday}`);
    }
    if (c.notes) lines.push(`NOTE:${escapeText(c.notes)}`);
    if (photo) lines.push(`PHOTO;ENCODING=b;TYPE=${c.photo?.type === 'png' ? 'PNG' : 'JPEG'}:${photo.toString('base64')}`);
    lines.push(`REV:${stamp(c.updatedAt ?? c.createdAt)}`);
    for (const raw of c.extra ?? []) lines.push(raw);
    lines.push('END:VCARD');
    return `${lines.map(fold).join('\r\n')}\r\n`;
}

// ------------------------------------------------------- import, export --

/** Every contact in `list` as one .vcf file, photos and all: what the iPhone, iCloud and Google take in. */
export function exportCards(list) {
    return list.filter((c) => c.kind !== 'group').map((c) => contactFile(c, readPhoto(c))).join('');
}

const digits = (s) => String(s ?? '').replace(/\D/g, '');

/* The same person already in the book: by the card's UID, or the same name with the same first number or email. */
function alreadyThere(contact, uid, book, contacts) {
    const name = displayName(contact).toLowerCase();
    const phone = digits(contact.phones[0]?.value);
    const email = contact.emails[0]?.value.toLowerCase() ?? '';
    return contacts.some((c) => {
        if (c.book !== book || c.kind === 'group') return false;
        if (uid && contactUid(c) === uid) return true;
        if (displayName(c).toLowerCase() !== name) return false;
        const theirs = digits(c.phones[0]?.value);
        const theirEmail = c.emails[0]?.value.toLowerCase() ?? '';
        return (phone && phone === theirs) || (email && email === theirEmail) || (!phone && !email && !theirs && !theirEmail);
    });
}

/**
 * Contacts from a .vcf file, added to `book`. Ones already there are left as
 * they are, and contact groups are not brought in. Returns the new list and
 * how it went: { contacts, added, skipped, failed }.
 */
export function importCards(text, book, contacts) {
    const out = [...contacts];
    let added = 0;
    let skipped = 0;
    let failed = 0;
    for (const lines of parseCards(text)) {
        let parsed;
        try {
            parsed = contactFromCard(lines, '');
        } catch {
            failed++;
            continue;
        }
        if (parsed.group) continue;
        const { contact, errors } = normaliseContact({ ...parsed.input, book }, [book], null, out.length);
        if (errors.length) {
            failed++;
            continue;
        }
        if (alreadyThere(contact, parsed.uid, book, out)) {
            skipped++;
            continue;
        }
        if (parsed.extra.length) contact.extra = parsed.extra;
        // Its own UID, so the phone's copy and this one are not taken for the same card.
        if (parsed.uid && !out.some((c) => contactUid(c) === parsed.uid)) contact.uid = parsed.uid;
        if (parsed.photo) {
            try {
                contact.photo = writePhoto(contact.id, parsed.photo);
            } catch {
                // A photo the hub cannot keep is no reason to lose the contact.
            }
        }
        out.push(contact);
        added++;
    }
    return { contacts: out, added, skipped, failed };
}
