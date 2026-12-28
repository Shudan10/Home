'use strict';

const $ = (id) => document.getElementById(id);

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

const state = {
    view: 'aliases',
    domain: null,
    aliases: [],
    inboxes: [],
    limit: 200,
    editing: null, // the alias open in the sheet, or null for a new one
    zones: [],
};

// ------------------------------------------------------------------- api --

async function api(path, { method = 'GET', body } = {}) {
    const res = await fetch(path, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
    });
    let data = {};
    try {
        data = await res.json();
    } catch {
        /* an empty body is fine */
    }
    if (res.status === 401) {
        showGate();
        throw new Error(data.error || 'Not signed in.');
    }
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
}

let toastTimer = null;
function toast(message) {
    const t = $('toast');
    t.textContent = message;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), 2600);
}

function askConfirm({ title, body = '', confirmLabel = 'OK', danger = false }) {
    const dlg = $('confirm');
    const yes = $('confirm-yes');
    const no = $('confirm-no');
    const x = $('confirm-x');
    $('confirm-title').textContent = title;
    $('confirm-body').textContent = body;
    yes.textContent = confirmLabel;
    yes.className = danger ? 'primary danger' : 'primary';
    return new Promise((resolve) => {
        let settled = false;
        const finish = (value) => {
            if (settled) return;
            settled = true;
            yes.removeEventListener('click', onYes);
            no.removeEventListener('click', onNo);
            x.removeEventListener('click', onNo);
            dlg.removeEventListener('close', onClose);
            if (dlg.open) dlg.close();
            resolve(value);
        };
        const onYes = () => finish(true);
        const onNo = () => finish(false);
        const onClose = () => finish(dlg.returnValue === 'ok');
        yes.addEventListener('click', onYes);
        no.addEventListener('click', onNo);
        x.addEventListener('click', onNo);
        dlg.addEventListener('close', onClose);
        dlg.returnValue = '';
        dlg.showModal();
    });
}

/*
 * The clipboard where the browser allows it, which is only over https or on
 * localhost; at a home http:// address it falls back to the old way.
 */
async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        const area = el('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.top = '0';
        area.style.left = '0';
        area.style.opacity = '0';
        // Inside the open sheet, if there is one: a modal dialog makes the
        // rest of the page inert, and text in an inert box cannot be selected,
        // so the copy came out empty while saying it had worked.
        const host = document.querySelector('dialog[open]') ?? document.body;
        host.append(area);
        area.focus();
        area.select();
        // iPhone and iPad select only through a range.
        area.setSelectionRange(0, text.length);
        let ok = false;
        try {
            ok = document.execCommand('copy');
        } catch {
            ok = false;
        }
        area.remove();
        return ok;
    }
}

// ------------------------------------------------------------- screens --

function show(which) {
    for (const id of ['gate', 'setup', 'app']) $(id).hidden = id !== which;
}

function showGate(text) {
    show('gate');
    if (text) $('gate-text').textContent = text;
    $('gate-password').focus();
}

async function signIn(e) {
    e.preventDefault();
    const err = $('gate-error');
    err.hidden = true;
    try {
        await api('/api/login', { method: 'POST', body: { password: $('gate-password').value } });
        $('gate-password').value = '';
        await start();
    } catch (ex) {
        err.textContent = ex.message;
        err.hidden = false;
    }
}

// ---------------------------------------------------------------- setup --

function showSetup(status, { token = !status.connected } = {}) {
    show('setup');
    $('setup-perms').replaceChildren(...status.permissions.map((p) => el('li', null, p)));
    $('setup-token').hidden = !token;
    $('setup-domain').hidden = token;
    if (!token) {
        state.zones = status.zones;
        $('setup-zone').replaceChildren(
            ...status.zones.map((z) => Object.assign(el('option', null, z.name), { value: z.id })),
        );
        showExample();
    }
}

function showExample() {
    const zone = state.zones.find((z) => z.id === $('setup-zone').value);
    const sub = $('setup-sub').value.trim().toLowerCase() || 'hide';
    $('setup-example').textContent = zone ? `Aliases will look like quiet.river42@${sub}.${zone.name}` : '';
}

async function connectToken(e) {
    e.preventDefault();
    const err = $('setup-token-error');
    err.hidden = true;
    try {
        const status = await api('/api/connect', { method: 'POST', body: { token: $('setup-token-input').value } });
        $('setup-token-input').value = '';
        showSetup(status, { token: false });
    } catch (ex) {
        err.textContent = ex.message;
        err.hidden = false;
    }
}

async function chooseDomain(e) {
    e.preventDefault();
    const err = $('setup-domain-error');
    err.hidden = true;
    $('setup-domain-go').disabled = true;
    try {
        await api('/api/domain', { method: 'POST', body: { zoneId: $('setup-zone').value, subdomain: $('setup-sub').value } });
        await start();
        // Nothing can be made until there is an inbox to forward to.
        if (!state.inboxes.length) setView('inboxes');
    } catch (ex) {
        err.textContent = ex.message;
        err.hidden = false;
    } finally {
        $('setup-domain-go').disabled = false;
    }
}

// ----------------------------------------------------------------- views --

const TITLES = { aliases: 'Aliases', inboxes: 'Inboxes', settings: 'Settings' };

function setView(view) {
    state.view = TITLES[view] ? view : 'aliases';
    for (const tab of document.querySelectorAll('.tab')) tab.classList.toggle('is-active', tab.dataset.view === state.view);
    for (const v of Object.keys(TITLES)) $(`view-${v}`).hidden = v !== state.view;
    $('view-title').textContent = TITLES[state.view];
    $('btn-new').hidden = state.view !== 'aliases';
    history.replaceState(null, '', state.view === 'aliases' ? location.pathname : `#${state.view}`);
    if (state.view === 'settings') renderSettings();
}

async function load() {
    const data = await api('/api/overview');
    state.domain = data.domain;
    state.aliases = data.aliases;
    state.inboxes = data.inboxes;
    state.limit = data.limit;
    renderAliases();
    renderInboxes();
}

const inboxName = (email) => {
    const i = state.inboxes.find((x) => x.email.toLowerCase() === String(email).toLowerCase());
    return i?.name || email;
};

function aliasRow(a) {
    const row = el('button', `alias-row${a.enabled ? '' : ' is-off'}`);
    row.type = 'button';
    row.dataset.address = a.address;
    const badge = el('span', 'alias-badge', (a.label.trim()[0] || '@').toUpperCase());
    const main = el('span', 'alias-main');
    main.append(el('span', 'alias-label', a.label), el('span', 'alias-sub', a.address));
    row.append(badge, main, el('span', 'alias-to', inboxName(a.inbox)), el('span', 'chevron', '›'));
    return row;
}

function renderAliases() {
    const q = $('search').value.trim().toLowerCase();
    const list = state.aliases.filter((a) => !q || `${a.label} ${a.address} ${a.note}`.toLowerCase().includes(q));
    const on = list.filter((a) => a.enabled);
    const off = list.filter((a) => !a.enabled);
    $('alias-count').textContent = state.aliases.length
        ? `${state.aliases.length} of ${state.limit} aliases on ${state.domain}`
        : '';
    const host = $('alias-lists');
    if (!state.aliases.length) {
        const empty = el('div', 'empty');
        empty.append(
            el('strong', null, 'No aliases yet'),
            document.createTextNode(
                state.inboxes.some((i) => i.verified)
                    ? 'Make one for the next site that asks for your email.'
                    : 'Add an inbox first, on the Inboxes tab, and verify it.',
            ),
        );
        return host.replaceChildren(empty);
    }
    if (!list.length) return host.replaceChildren(el('div', 'empty', 'Nothing matches.'));
    const group = (title, items) => {
        const card = el('article', 'panel-card list-card');
        card.append(el('h2', 'panel-label', `${title} · ${items.length}`), ...items.map(aliasRow));
        return card;
    };
    host.replaceChildren(...(on.length ? [group('Receiving mail', on)] : []), ...(off.length ? [group('Switched off', off)] : []));
}

// ----------------------------------------------------------- the sheet --

function fillInboxSelect(current) {
    const select = $('alias-inbox');
    const verified = state.inboxes.filter((i) => i.verified || i.email === current);
    select.replaceChildren(
        ...verified.map((i) => Object.assign(el('option', null, i.name ? `${i.name} — ${i.email}` : i.email), { value: i.email })),
    );
    if (current) select.value = current;
    return verified.length;
}

async function openAlias(address) {
    const alias = address ? state.aliases.find((a) => a.address === address) : null;
    state.editing = alias;
    $('alias-error').hidden = true;
    $('alias-heading').textContent = alias ? alias.label : 'New alias';
    $('alias-label').value = alias?.label ?? '';
    $('alias-note').value = alias?.note ?? '';
    $('alias-enabled').checked = alias?.enabled ?? true;
    $('alias-enabled-row').hidden = !alias;
    $('alias-delete').hidden = !alias;
    $('alias-another').hidden = Boolean(alias);
    $('alias-save').textContent = alias ? 'Save' : 'Create';
    $('alias-hint').textContent = alias
        ? alias.enabled
            ? ''
            : 'Switched off: mail to it is turned away. Switch it back on any time.'
        : 'Forwarded mail arrives from the sender as normal. Your real address stays hidden from them.';
    const count = fillInboxSelect(alias?.inbox ?? state.inboxes.find((i) => i.verified)?.email);
    if (!alias && !count) {
        toast('Add and verify an inbox first.');
        return setView('inboxes');
    }
    $('alias-address').textContent = alias ? alias.address : '…';
    $('alias-sheet').showModal();
    if (!alias) {
        await suggestAddress();
        $('alias-label').focus();
    }
}

async function suggestAddress() {
    try {
        $('alias-address').textContent = (await api('/api/suggest')).address;
    } catch (ex) {
        $('alias-address').textContent = '';
        toast(ex.message);
    }
}

async function saveAlias(e) {
    e.preventDefault();
    const err = $('alias-error');
    const button = $('alias-save');
    // A second tap while the first is still on its way would ask for a second alias.
    if (button.disabled) return;
    button.disabled = true;
    try {
        await saveAliasNow(err);
    } finally {
        button.disabled = false;
    }
}

async function saveAliasNow(err) {
    err.hidden = true;
    const body = { label: $('alias-label').value, note: $('alias-note').value, inbox: $('alias-inbox').value };
    try {
        if (state.editing) {
            body.enabled = $('alias-enabled').checked;
            await api(`/api/aliases/${encodeURIComponent(state.editing.address)}`, { method: 'PUT', body });
            $('alias-sheet').close();
            toast('Saved');
        } else {
            const address = $('alias-address').textContent;
            const { alias } = await api('/api/aliases', { method: 'POST', body: { ...body, address } });
            $('alias-sheet').close();
            toast((await copyText(alias.address)) ? 'Created and copied' : 'Created');
        }
        await load();
    } catch (ex) {
        err.textContent = ex.message;
        err.hidden = false;
    }
}

async function deleteAlias() {
    const a = state.editing;
    if (!a) return;
    const sure = await askConfirm({
        title: `Delete ${a.address}?`,
        body: 'Mail to it is turned away from now on, and it cannot be brought back. Switching it off instead keeps it to turn on again.',
        confirmLabel: 'Delete',
        danger: true,
    });
    if (!sure) return;
    try {
        await api(`/api/aliases/${encodeURIComponent(a.address)}`, { method: 'DELETE' });
        $('alias-sheet').close();
        toast('Deleted');
        await load();
    } catch (ex) {
        toast(ex.message);
    }
}

// --------------------------------------------------------------- inboxes --

function renderInboxes() {
    const host = $('inbox-list');
    if (!state.inboxes.length) return host.replaceChildren(el('p', 'hint', 'None yet. Add the first one below.'));
    host.replaceChildren(
        ...state.inboxes.map((i) => {
            const row = el('div', 'inbox-row');
            const main = el('div', 'inbox-main');
            const name = el('input', 'inbox-name');
            name.value = i.name;
            name.placeholder = 'Whose';
            name.setAttribute('aria-label', `Whose inbox ${i.email} is`);
            name.dataset.email = i.email;
            main.append(name, el('span', 'inbox-email', i.email));
            const status = el('span', `inbox-status ${i.verified ? 'is-ok' : 'is-wait'}`, i.verified ? 'Verified' : 'Check its email for the link');
            const used = state.aliases.filter((a) => String(a.inbox).toLowerCase() === i.email.toLowerCase()).length;
            const remove = el('button', 'ghost danger mini', 'Remove');
            remove.type = 'button';
            remove.dataset.remove = i.email;
            remove.disabled = used > 0;
            remove.title = used ? `${used} alias${used === 1 ? '' : 'es'} forward here` : 'Remove this inbox';
            row.append(main, status, remove);
            return row;
        }),
    );
}

async function addInbox(e) {
    e.preventDefault();
    const err = $('inbox-error');
    err.hidden = true;
    try {
        await api('/api/inboxes', { method: 'POST', body: { email: $('inbox-email').value, name: $('inbox-name').value } });
        toast(`Cloudflare has emailed ${$('inbox-email').value} a link to verify it`);
        $('inbox-email').value = '';
        $('inbox-name').value = '';
        await load();
    } catch (ex) {
        err.textContent = ex.message;
        err.hidden = false;
    }
}

async function onInboxClick(e) {
    const btn = e.target.closest('[data-remove]');
    if (!btn) return;
    const sure = await askConfirm({
        title: `Remove ${btn.dataset.remove}?`,
        body: 'It is taken off your Cloudflare account, so nothing can forward to it until it is added and verified again.',
        confirmLabel: 'Remove',
        danger: true,
    });
    if (!sure) return;
    try {
        await api(`/api/inboxes/${encodeURIComponent(btn.dataset.remove)}`, { method: 'DELETE' });
        toast('Removed');
        await load();
    } catch (ex) {
        toast(ex.message);
    }
}

async function renameInbox(e) {
    const input = e.target.closest('.inbox-name');
    if (!input) return;
    try {
        await api(`/api/inboxes/${encodeURIComponent(input.dataset.email)}`, { method: 'PUT', body: { name: input.value } });
        const i = state.inboxes.find((x) => x.email === input.dataset.email);
        if (i) i.name = input.value.trim();
        renderAliases();
        toast('Saved');
    } catch (ex) {
        toast(ex.message);
    }
}

// -------------------------------------------------------------- settings --

function renderSettings() {
    $('settings-domain').textContent = state.domain ? `@${state.domain}` : '';
    renderThemes();
}

function themeCard(theme, active) {
    const card = el('button', `theme-card${active ? ' is-active' : ''}`);
    card.type = 'button';
    card.dataset.theme = theme.id;
    card.setAttribute('aria-pressed', String(active));
    const scheme = schemeFor(theme);
    const preview = el('span', `theme-preview${scheme ? ` tp-${scheme}` : ''}`);
    preview.style.setProperty('--pv-accent-l', theme.accent[0]);
    preview.style.setProperty('--pv-accent-d', theme.accent[1]);
    preview.style.setProperty('--pv-on-l', theme.on[0]);
    preview.style.setProperty('--pv-on-d', theme.on[1]);
    const panel = el('span', 'tp-panel');
    panel.append(el('span', 'tp-day', 'Amazon'), el('span', 'tp-meal', 'quiet.river42'));
    preview.append(panel, el('span', 'tp-button', 'New alias'));
    if (theme.mark) preview.append(el('span', 'tp-mark', theme.mark));
    const label = el('span', 'theme-label');
    label.append(el('span', 'theme-name', theme.motif ? `${theme.motif} ${theme.name}` : theme.name));
    if (theme.note) label.append(el('span', 'theme-note', theme.note));
    card.append(preview, label);
    return card;
}

function renderThemes() {
    const appearance = readAppearance();
    for (const b of document.querySelectorAll('#appearance [data-appearance]')) {
        b.classList.toggle('is-active', b.dataset.appearance === appearance);
        b.setAttribute('aria-checked', String(b.dataset.appearance === appearance));
    }
    const current = themeById(readSavedTheme());
    $('appearance-hint').textContent =
        appearance === 'auto'
            ? current.scheme
                ? `The ${current.name} theme is ${current.scheme} on Automatic.`
                : 'Light or dark with the device, the way its own apps are.'
            : `Always ${appearance} on this device.`;
    for (const group of ['colour', 'holiday']) {
        $(`theme-grid-${group}`).replaceChildren(
            ...THEMES.filter((t) => t.group === group).map((t) => themeCard(t, t.id === current.id)),
        );
    }
}

// ----------------------------------------------------------------- start --

async function start() {
    let session;
    try {
        session = await fetch('/api/session').then((r) => r.json());
    } catch {
        return showGate('Email Aliases cannot be reached right now.');
    }
    if (!session.passwordSet) {
        show('gate');
        $('gate-text').textContent = 'Set a password for Email Aliases in Quick Start Home first, then sign in here with it.';
        $('gate-form').querySelectorAll('input, button').forEach((n) => (n.disabled = true));
        return;
    }
    if (session.passwordUnusable) return showGate('The stored password cannot be read. Set it again in Quick Start Home.');
    if (!session.authenticated) return showGate();
    const status = await api('/api/status');
    if (!status.configured) return showSetup(status);
    show('app');
    const hash = location.hash.slice(1);
    setView(TITLES[hash] ? hash : 'aliases');
    try {
        await load();
    } catch (ex) {
        toast(ex.message);
    }
}

$('gate-form').addEventListener('submit', signIn);
$('setup-token').addEventListener('submit', connectToken);
$('setup-domain').addEventListener('submit', chooseDomain);
$('setup-zone').addEventListener('change', showExample);
$('setup-sub').addEventListener('input', showExample);
$('setup-back').addEventListener('click', async () => showSetup(await api('/api/status'), { token: true }));

for (const tab of document.querySelectorAll('.tab')) tab.addEventListener('click', () => setView(tab.dataset.view));
$('btn-new').addEventListener('click', () => openAlias(null));
$('search').addEventListener('input', renderAliases);
$('alias-lists').addEventListener('click', (e) => {
    const row = e.target.closest('[data-address]');
    if (row) openAlias(row.dataset.address);
});
$('alias-form').addEventListener('submit', saveAlias);
$('alias-close').addEventListener('click', () => $('alias-sheet').close());
$('alias-another').addEventListener('click', suggestAddress);
$('alias-copy').addEventListener('click', async () => toast((await copyText($('alias-address').textContent)) ? 'Copied' : 'Could not copy'));
$('alias-delete').addEventListener('click', deleteAlias);

$('inbox-form').addEventListener('submit', addInbox);
$('inbox-list').addEventListener('click', onInboxClick);
$('inbox-list').addEventListener('change', renameInbox);

$('btn-change-token').addEventListener('click', async () => showSetup(await api('/api/status'), { token: true }));
$('btn-disconnect').addEventListener('click', async () => {
    const sure = await askConfirm({
        title: 'Disconnect from Cloudflare?',
        body: 'This app forgets its token and domain. Your aliases stay in Cloudflare and keep forwarding; connect again to manage them.',
        confirmLabel: 'Disconnect',
        danger: true,
    });
    if (!sure) return;
    await api('/api/disconnect', { method: 'POST' });
    start();
});
$('btn-logout').addEventListener('click', async () => {
    await fetch('/api/logout', { method: 'POST' });
    showGate();
});
for (const b of document.querySelectorAll('#appearance [data-appearance]')) {
    b.addEventListener('click', () => {
        saveAppearance(b.dataset.appearance);
        applyTheme(readSavedTheme());
        renderThemes();
    });
}
for (const group of ['colour', 'holiday']) {
    $(`theme-grid-${group}`).addEventListener('click', (e) => {
        const card = e.target.closest('.theme-card');
        if (!card) return;
        saveTheme(applyTheme(card.dataset.theme).id);
        renderThemes();
    });
}

// Back from the background, the list is read again: an alias made on another phone shows up.
document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !$('app').hidden && !document.querySelector('dialog[open]')) load().catch(() => {});
});

start();

if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}
