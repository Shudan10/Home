import crypto from 'node:crypto';
import * as cf from './cloudflare.js';
import { dataPath, readJson, writeJson } from './store.js';
import { ADJECTIVES, NOUNS } from './words.js';

/*
 * Aliases: addresses on the family's own (sub)domain that forward to a real
 * inbox, kept by Cloudflare Email Routing -- one routing rule each. The rules
 * are the truth of where mail goes; this keeps beside them what Cloudflare
 * has nowhere for, a note, and remembers which rules are ours.
 *
 * Ours are named "Email Aliases: <label>". A rule without that name is
 * somebody else's -- made in Cloudflare's dashboard, or by another tool --
 * and is never shown, changed or deleted here.
 *
 * Switched off, an alias's rule stays but is disabled, and Cloudflare turns
 * its mail away; there is no catch-all, so neither does a made-up address.
 */

const CONFIG = dataPath('config.json');
const ALIASES = dataPath('aliases.json');
const INBOXES = dataPath('inboxes.json');

const PREFIX = 'Email Aliases: ';
const MAX_ALIASES = 200; // Cloudflare's limit of routing rules per domain

export class AliasError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

const loadConfig = () => readJson(CONFIG, {});
const saveConfig = (c) => writeJson(CONFIG, c);
const loadAliases = () => readJson(ALIASES, []);
const saveAliases = (a) => writeJson(ALIASES, a);
const loadInboxNames = () => readJson(INBOXES, {});
const saveInboxNames = (n) => writeJson(INBOXES, n);

/** Where things stand, for the page. Never the token. */
export function status() {
    const c = loadConfig();
    return {
        connected: Boolean(c.token),
        configured: Boolean(c.token && c.domain),
        domain: c.domain ?? null,
        zoneName: c.zoneName ?? null,
        zones: c.zones ?? [],
        permissions: cf.PERMISSIONS,
    };
}

function configured() {
    const c = loadConfig();
    if (!c.token || !c.domain) throw new AliasError('Email Aliases is not set up yet.', 409);
    return c;
}

// ----------------------------------------------------------------- setup --

export async function connect(token) {
    const t = String(token ?? '').trim();
    if (!/^[A-Za-z0-9_-]{20,}$/.test(t)) throw new AliasError('That does not look like a Cloudflare API token.');
    const zones = await cf.listZones(t);
    if (!zones.length) throw new AliasError('That token cannot see any domains. Give it Zone › Zone › Read for yours.');
    const c = loadConfig();
    saveConfig({ ...c, token: t, zones, domain: c.domain && zones.some((z) => z.id === c.zoneId) ? c.domain : null });
    return status();
}

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Email Routing on <sub>.<domain>: Cloudflare adds its MX and SPF records, so mail for it arrives there. */
export async function setDomain({ zoneId, subdomain }) {
    const c = loadConfig();
    if (!c.token) throw new AliasError('Connect a Cloudflare token first.', 409);
    const zone = (c.zones ?? []).find((z) => z.id === zoneId);
    if (!zone) throw new AliasError('Pick one of your domains.');
    const sub = String(subdomain ?? '').trim().toLowerCase();
    if (!LABEL.test(sub)) throw new AliasError('The subdomain is letters, numbers and dashes, like "hide".');
    const domain = `${sub}.${zone.name}`;
    // Moving to another (sub)domain would leave every alias on the old one
    // forwarding mail, but out of this app's reach: it only manages its own
    // domain's. So the old ones have to go first.
    if (c.domain && c.domain !== domain && c.zoneId) {
        const rules = await cf.listRules(c.token, c.zoneId).catch((err) => {
            // Not knowing is not "none": the old aliases would be left forwarding.
            if (couldNotLook(err)) throw new AliasError(`Could not check @${c.domain} for aliases first: ${err.message} Try again in a moment.`, 409);
            return [];
        });
        const left = rules.filter((r) => String(r.name ?? '').startsWith(PREFIX) && ruleAddress(r)?.endsWith(`@${c.domain}`));
        if (left.length) {
            throw new AliasError(`There ${left.length === 1 ? 'is 1 alias' : `are ${left.length} aliases`} on @${c.domain}. Delete ${left.length === 1 ? 'it' : 'them'} before moving to another domain.`, 409);
        }
    }
    try {
        await cf.enableRouting(c.token, zone.id, domain);
    } catch (err) {
        // Already on, for that name, is what we wanted.
        if (!/already/i.test(err.message)) throw err;
    }
    saveConfig({ ...c, zoneId: zone.id, zoneName: zone.name, accountId: zone.accountId, domain, configuredAt: new Date().toISOString() });
    return status();
}

/** Forgets the token and the domain. The aliases stay in Cloudflare and keep working. */
export function disconnect() {
    saveConfig({});
    return status();
}

// --------------------------------------------------------------- reading --

const toRule = (a) => ({
    name: `${PREFIX}${a.label}`.slice(0, 256),
    enabled: a.enabled,
    priority: a.priority ?? 0,
    matchers: [{ type: 'literal', field: 'to', value: a.address }],
    actions: [{ type: 'forward', value: [a.inbox] }],
});

const ruleAddress = (r) => r.matchers?.find((m) => m.type === 'literal' && m.field === 'to')?.value?.toLowerCase() ?? null;
const ruleInbox = (r) => r.actions?.find((x) => x.type === 'forward')?.value?.[0] ?? null;

/*
 * The aliases and inboxes as they are now in Cloudflare, with the notes from
 * here. A rule of ours that is not on the list here -- the list lost, or made
 * before it -- is taken in; one on the list whose rule has gone (deleted in
 * the dashboard) is dropped.
 */
export async function overview() {
    const c = configured();
    const [rules, addresses] = await Promise.all([cf.listRules(c.token, c.zoneId), cf.listAddresses(c.token, c.accountId)]);
    const ours = rules.filter((r) => String(r.name ?? '').startsWith(PREFIX) && ruleAddress(r)?.endsWith(`@${c.domain}`));
    const kept = loadAliases();
    const byAddress = new Map(kept.map((a) => [a.address, a]));
    const aliases = ours.map((r) => {
        const address = ruleAddress(r);
        const mine = byAddress.get(address) ?? {};
        return {
            address,
            ruleId: r.id ?? r.tag,
            label: String(r.name).slice(PREFIX.length) || mine.label || address,
            note: mine.note ?? '',
            inbox: ruleInbox(r),
            enabled: r.enabled !== false,
            priority: r.priority ?? 0,
            createdAt: mine.createdAt ?? null,
        };
    });
    /*
     * Aliases found in Cloudflare that are not on the list here are taken in.
     * Nothing is taken off the list here, though: a request that read the
     * rules a moment before another device created an alias would otherwise
     * drop the new one's note. Only remove() takes an alias off.
     */
    const missing = aliases.filter((a) => !byAddress.has(a.address));
    if (missing.length) {
        saveAliases([...loadAliases(), ...missing.map(({ address, label, note, createdAt }) => ({ address, label, note, createdAt }))]);
    }
    const names = loadInboxNames();
    const inboxes = addresses.map((a) => ({
        id: a.id ?? a.tag,
        email: a.email,
        verified: Boolean(a.verified),
        name: names[a.email.toLowerCase()] ?? '',
    }));
    aliases.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')) || a.label.localeCompare(b.label));
    return { domain: c.domain, aliases, inboxes, limit: MAX_ALIASES };
}

// --------------------------------------------------------------- aliases --

const pick = (list) => list[crypto.randomInt(list.length)];

/** A fresh address in the style of iCloud's: quiet.river42@hide.example.com. */
export function suggest(taken = new Set()) {
    const c = configured();
    for (let i = 0; i < 50; i++) {
        const address = `${pick(ADJECTIVES)}.${pick(NOUNS)}${crypto.randomInt(10, 100)}@${c.domain}`;
        if (!taken.has(address)) return address;
    }
    throw new AliasError('Could not think of a free address. Try again.', 500);
}

/* Letters, numbers, dashes and underscores, in words joined by single dots: quiet.river42. */
const LOCAL = /^(?=.{1,64}$)[a-z0-9]([a-z0-9_-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9_-]*[a-z0-9])?)*$/;

async function inboxFor(c, email) {
    const inboxes = await cf.listAddresses(c.token, c.accountId);
    const found = inboxes.find((a) => a.email.toLowerCase() === String(email ?? '').toLowerCase());
    if (!found) throw new AliasError('Pick one of the inboxes to forward to.');
    if (!found.verified) throw new AliasError(`${found.email} is not verified yet. Open the email Cloudflare sent to it and tap Verify.`);
    return found.email;
}

const cleanLabel = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
const cleanNote = (v) => String(v ?? '').replace(/\r\n?/g, '\n').trim().slice(0, 1000);

/*
 * One at a time: two taps on Create, or two phones at once, both passed the
 * "already exists" check before either rule was made.
 */
let creating = Promise.resolve();
export function create(input) {
    const run = creating.then(() => createOne(input));
    creating = run.catch(() => {});
    return run;
}

async function createOne({ address, label, note, inbox }) {
    const c = configured();
    const { aliases } = await overview();
    if (aliases.length >= MAX_ALIASES) throw new AliasError(`Cloudflare allows ${MAX_ALIASES} aliases on a domain, and they are all in use.`);
    const name = cleanLabel(label);
    if (!name) throw new AliasError('Give it a label, like the site it is for.');
    const addr = String(address || suggest(new Set(aliases.map((a) => a.address)))).trim().toLowerCase();
    const [local, host] = addr.split('@');
    if (host !== c.domain || !LOCAL.test(local ?? '')) throw new AliasError(`An alias is letters, numbers and dots before @${c.domain}.`);
    if (aliases.some((a) => a.address === addr)) throw new AliasError('That alias already exists.');
    const alias = { address: addr, label: name, note: cleanNote(note), inbox: await inboxFor(c, inbox), enabled: true, createdAt: new Date().toISOString() };
    const rule = await cf.createRule(c.token, c.zoneId, toRule(alias));
    saveAliases([...loadAliases().filter((a) => a.address !== addr), { address: addr, label: alias.label, note: alias.note, createdAt: alias.createdAt }]);
    return { ...alias, ruleId: rule?.id ?? rule?.tag ?? null };
}

async function find(address) {
    const c = configured();
    const { aliases } = await overview();
    const alias = aliases.find((a) => a.address === String(address ?? '').toLowerCase());
    if (!alias) throw new AliasError('That alias is not there any more.', 404);
    return { c, alias };
}

/** Its label, note, inbox, or whether it is on. Only what is given changes. */
export async function update(address, input) {
    const { c, alias } = await find(address);
    const next = { ...alias };
    if ('label' in input) {
        next.label = cleanLabel(input.label);
        if (!next.label) throw new AliasError('Give it a label, like the site it is for.');
    }
    if ('note' in input) next.note = cleanNote(input.note);
    if ('enabled' in input) next.enabled = Boolean(input.enabled);
    if ('inbox' in input && String(input.inbox).toLowerCase() !== String(alias.inbox).toLowerCase()) next.inbox = await inboxFor(c, input.inbox);
    const ruleChanged = next.label !== alias.label || next.enabled !== alias.enabled || next.inbox !== alias.inbox;
    if (ruleChanged) await cf.updateRule(c.token, c.zoneId, alias.ruleId, toRule(next));
    saveAliases(loadAliases().map((a) => (a.address === alias.address ? { ...a, label: next.label, note: next.note } : a)));
    return next;
}

/** Gone for good: mail to it is turned away from then on. */
export async function remove(address) {
    const { c, alias } = await find(address);
    await cf.deleteRule(c.token, c.zoneId, alias.ruleId);
    saveAliases(loadAliases().filter((a) => a.address !== alias.address));
}

// --------------------------------------------------------------- inboxes --

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/*
 * A Cloudflare error that says nothing about what is there: Cloudflare down or
 * unreachable (502), or the token not allowed to look. Anything else (the
 * domain not using Email Routing at all) does say: there are no rules.
 */
const couldNotLook = (err) => (err?.status ?? 502) >= 500 || /permission|reach|token/i.test(String(err?.message ?? ''));

/** A real inbox mail can go to. Cloudflare emails it a link to click before it can be used. */
export async function addInbox({ email, name }) {
    const c = configured();
    const e = String(email ?? '').trim();
    // The length first: the pattern is slow on a very long string.
    if (e.length > 90 || !EMAIL.test(e)) throw new AliasError('That is not an email address.');
    if (e.toLowerCase().endsWith(`@${c.domain}`)) throw new AliasError('An inbox has to be a real one, not an alias.');
    try {
        await cf.addAddress(c.token, c.accountId, e);
    } catch (err) {
        if (!/already|exist/i.test(err.message)) throw err;
    }
    renameInbox(e, name);
}

export function renameInbox(email, name) {
    const names = loadInboxNames();
    const key = String(email).toLowerCase();
    const n = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (n) names[key] = n;
    else delete names[key];
    saveInboxNames(names);
}

/*
 * No longer an inbox, in the whole Cloudflare account. Anything forwarding to
 * it would stop, so this refuses while any rule on the domain does -- the
 * aliases here, and any rule made elsewhere.
 */
export async function removeInbox(email) {
    const c = configured();
    const { inboxes } = await overview();
    const inbox = inboxes.find((i) => i.email.toLowerCase() === String(email).toLowerCase());
    if (!inbox) throw new AliasError('That inbox is not there any more.', 404);
    // Inboxes belong to the whole account, so every domain in it is asked --
    // its rules and its catch-all -- and every address a rule forwards to.
    const want = inbox.email.toLowerCase();
    const forwardsTo = (r) => (r?.actions ?? []).some((x) => x.type === 'forward' && (x.value ?? []).some((v) => String(v).toLowerCase() === want));
    const zones = (c.zones ?? []).filter((z) => !z.accountId || z.accountId === c.accountId);
    let using = 0;
    const unread = [];
    for (const zone of zones.length ? zones : [{ id: c.zoneId, name: c.zoneName }]) {
        try {
            const rules = await cf.listRules(c.token, zone.id);
            using += rules.filter(forwardsTo).length;
            const catchAll = await cf.catchAll(c.token, zone.id).catch((err) => {
                if (couldNotLook(err)) throw err;
                return null;
            });
            if (catchAll?.enabled !== false && forwardsTo(catchAll)) using += 1;
        } catch (err) {
            // A domain that does not use Email Routing has no rules to find;
            // one that could not be read at all (Cloudflare down for a moment
            // included) is a reason to stop, or mail to it would stop arriving.
            if (couldNotLook(err)) unread.push(zone.name);
        }
    }
    if (using) throw new AliasError(`${using} ${using === 1 ? 'rule forwards' : 'rules forward'} to it. Move or delete ${using === 1 ? 'it' : 'them'} first.`);
    if (unread.length) throw new AliasError(`Could not check whether ${unread.join(', ')} forward${unread.length === 1 ? 's' : ''} to it, so it was left in place.`, 409);
    await cf.deleteAddress(c.token, c.accountId, inbox.id);
    renameInbox(inbox.email, '');
}
