'use strict';

/*
 * The themes, and the one function that puts one on the page.
 *
 * Loaded in <head>, ahead of everything else, so a saved theme is in place
 * before the first paint. Loaded later, a Christmas iPad would flash blue on
 * every launch before turning green -- which on a home-screen app is every
 * time it is opened.
 *
 * This table is the only description of a theme. The picker draws its preview
 * cards from it and the tests read it to check every combination is legible,
 * so a theme cannot look one way in its card and another once applied.
 */

const THEME_KEY = 'mealplan.theme';
/* Light, dark, or 'auto' to follow the device. Per device, like the theme. */
const APPEARANCE_KEY = 'familyhub.appearance';
const APPEARANCES = ['auto', 'light', 'dark'];

/*
 * A theme is an accent colour, not a whole palette: the page itself is the
 * device's own light or dark look, the way Apple's apps are, and a theme
 * tints it -- the buttons, the selected tab, today on the calendar, the
 * dinner names. Each accent comes as a pair, one for light and one for dark,
 * since a colour that reads on white is too deep on black.
 *
 * `on` is the text colour on a filled button, light and dark: white on most,
 * black on the pale dark-mode shades it would vanish against.
 *
 * `scheme` pins the look to light or dark instead of following the device;
 * only White and Black do. A holiday adds a motif beside the page title, a
 * large faint mark in the corner, and a wash of its colour over the page.
 */

const accent = (light, dark, on = ['#ffffff', '#ffffff']) => ({ accent: [light, dark], on });
const BLACK_TEXT = ['#ffffff', '#000000'];

const THEMES = [
    // ------------------------------------------------------------- colours --
    {
        id: 'blue',
        name: 'Blue',
        group: 'colour',
        note: 'Follows the device, light or dark',
        ...accent('#007aff', '#0a84ff'),
    },
    { id: 'black', name: 'Black', group: 'colour', scheme: 'dark', note: 'Dark on Automatic', ...accent('#3a3a3c', '#e5e5ea', BLACK_TEXT) },
    { id: 'white', name: 'White', group: 'colour', scheme: 'light', note: 'Light on Automatic', ...accent('#1c1c1e', '#e5e5ea', BLACK_TEXT) },
    { id: 'red', name: 'Red', group: 'colour', ...accent('#d70015', '#ff453a') },
    { id: 'green', name: 'Green', group: 'colour', ...accent('#248a3d', '#30d158', BLACK_TEXT) },
    { id: 'purple', name: 'Purple', group: 'colour', ...accent('#8944ab', '#bf5af2') },
    { id: 'orange', name: 'Orange', group: 'colour', ...accent('#c93400', '#ff9f0a', BLACK_TEXT) },
    { id: 'pink', name: 'Pink', group: 'colour', ...accent('#d30f45', '#ff375f') },
    { id: 'teal', name: 'Teal', group: 'colour', ...accent('#0071a4', '#40c8e0', BLACK_TEXT) },
    // ------------------------------------------------------------ holidays --
    // In calendar order.
    { id: 'newyear', name: "New Year's", group: 'holiday', motif: '🥂', mark: '🎆', ...accent('#a05a00', '#ffd60a', BLACK_TEXT) },
    { id: 'valentines', name: "Valentine's Day", group: 'holiday', motif: '💝', mark: '❤️', ...accent('#d30f45', '#ff375f') },
    { id: 'stpatricks', name: "St. Patrick's Day", group: 'holiday', motif: '☘️', mark: '🍀', ...accent('#248a3d', '#30d158', BLACK_TEXT) },
    { id: 'easter', name: 'Easter', group: 'holiday', motif: '🐣', mark: '🥚', ...accent('#8944ab', '#da8fff', BLACK_TEXT) },
    { id: 'fourth', name: 'Fourth of July', group: 'holiday', motif: '🇺🇸', mark: '🎆', ...accent('#d70015', '#ff453a') },
    { id: 'halloween', name: 'Halloween', group: 'holiday', motif: '🎃', mark: '🎃', ...accent('#c93400', '#ff9f0a', BLACK_TEXT) },
    { id: 'thanksgiving', name: 'Thanksgiving', group: 'holiday', motif: '🦃', mark: '🍂', ...accent('#a05a00', '#ffb340', BLACK_TEXT) },
    { id: 'hanukkah', name: 'Hanukkah', group: 'holiday', motif: '🕎', mark: '🕎', ...accent('#0040dd', '#409cff') },
    { id: 'christmas', name: 'Christmas', group: 'holiday', motif: '🎄', mark: '🎄', ...accent('#d70015', '#ff453a') },
];

const themeById = (id) => THEMES.find((theme) => theme.id === id) ?? THEMES[0];

/*
 * Saved in this browser, not on the server.
 *
 * Wrapped because private browsing and blocked site data make localStorage
 * throw rather than return nothing, and a theme that cannot be saved is no
 * reason for the app not to start.
 */
function readSavedTheme() {
    try {
        return localStorage.getItem(THEME_KEY) || 'blue';
    } catch {
        return 'blue';
    }
}

function readAppearance() {
    try {
        const a = localStorage.getItem(APPEARANCE_KEY);
        return APPEARANCES.includes(a) ? a : 'auto';
    } catch {
        return 'auto';
    }
}

function saveAppearance(a) {
    try {
        localStorage.setItem(APPEARANCE_KEY, a);
    } catch {
        /* still applied, just not remembered */
    }
}

/*
 * The look a theme ends up in: Light or Dark, if the device has been told
 * one in Settings; otherwise the theme's own (Black and White have one), and
 * otherwise whatever the device is in -- which is no data-scheme at all, and
 * the stylesheet's media query.
 */
const schemeFor = (theme) => {
    const a = readAppearance();
    return a === 'auto' ? theme.scheme ?? null : a;
};

function saveTheme(id) {
    try {
        localStorage.setItem(THEME_KEY, id);
    } catch {
        /* the theme still applies, it just will not survive a reload */
    }
}

/* The page's background in each look, for the status bar. */
const BAR = { light: '#f2f2f7', dark: '#000000' };

/** Puts a theme on the page: its accent pair, its look, and a holiday's marks. */
function applyTheme(id) {
    const theme = themeById(id);
    const root = document.documentElement;
    root.dataset.theme = theme.id;
    root.style.setProperty('--accent-l', theme.accent[0]);
    root.style.setProperty('--accent-d', theme.accent[1]);
    root.style.setProperty('--on-accent-l', theme.on[0]);
    root.style.setProperty('--on-accent-d', theme.on[1]);
    const scheme = schemeFor(theme);
    if (scheme) root.dataset.scheme = scheme;
    else delete root.dataset.scheme;
    if (theme.group === 'holiday') root.dataset.holiday = '';
    else delete root.dataset.holiday;
    root.style.removeProperty('--theme-mark');
    root.style.removeProperty('--theme-motif');
    // JSON.stringify yields a quoted string, which is what `content:` wants.
    if (theme.mark) root.style.setProperty('--theme-mark', JSON.stringify(theme.mark));
    if (theme.motif) root.style.setProperty('--theme-motif', JSON.stringify(theme.motif));
    // The status bar: the page's own background, light or dark.
    for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
        const look = scheme ?? (meta.media.includes('dark') ? 'dark' : 'light');
        meta.content = BAR[look];
    }
    return theme;
}

applyTheme(readSavedTheme());
