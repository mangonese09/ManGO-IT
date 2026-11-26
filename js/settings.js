// ── SETTINGS ── (v1.5.0 deep-dive redesign)
// Rows are whole-row taps showing the current value as muted text + chevron;
// tapping opens a styled radio sheet listing EVERY option with a description —
// discovery never mutates the setting (the old cycling pills changed it just
// to reveal the next state). Cache clearing is split from data erasure (S-1).
import { APP_VERSION } from './version.js';
import { getSettings, patchSettings, clearAllAppData, clearCachedData, getFavStops, getPlaces, getRecents, getSaved, exportBackup, importBackup, describeBackup, quarantineCount } from './store.js';
import { confirmModal, openSheet, closeSheet, el } from './ui.js';
import { api } from './api.js';
import { toast } from './toast.js';
import { onSyncChange, renderSignInButton, signOut } from './sync.js';
// The basemap preference lives in the store; the map module only needs to hear
// about a change once it has loaded (it reads the preference itself on start).
import { getPref as getMapPref, setPref as setMapPref } from './store.js';
const getMapStyle = () => getMapPref('mapStyle', 'auto');
function setMapStyle(v) {
  setMapPref('mapStyle', v);
  if (window.__mangoitMapLoaded) import('./mapview.js').then((m) => m.setMapStyle(v));
}

const sysDark = typeof window !== 'undefined' && window.matchMedia
  ? window.matchMedia('(prefers-color-scheme: dark)') : null;

export function initSettings() {
  applyTheme(getSettings().theme);
  // System theme follows the OS live — but only while System is selected
  sysDark?.addEventListener?.('change', () => {
    if (getSettings().theme === 'system') applyTheme('system');
  });

  wireChoiceRow('theme-row', {
    title: 'Theme',
    options: [
      { v: 'system', label: 'System', desc: 'Follow this device’s light/dark setting.' },
      { v: 'dark', label: 'Dark', desc: 'Always dark.' },
      { v: 'light', label: 'Light', desc: 'Always light.' },
    ],
    current: () => getSettings().theme,
    pick: (v) => { patchSettings({ theme: v }); applyTheme(v); },
  });

  wireChoiceRow('map-style-row', {
    title: 'Map style',
    options: [
      { v: 'auto', label: 'Auto', desc: 'Basemap follows the app theme.' },
      { v: 'dark', label: 'Dark', desc: 'Dark basemap in both themes.' },
      { v: 'light', label: 'Light', desc: 'Light basemap in both themes.' },
    ],
    current: () => getMapStyle(),
    pick: (v) => setMapStyle(v),
  });

  wireChoiceRow('span-row', {
    title: 'Search results',
    options: [
      { v: 'whole', label: 'Whole day', desc: 'Every remaining departure today, in day-part sections.' },
      { v: 'next', label: 'Next departures', desc: 'Just the first few options from now.' },
    ],
    current: () => getSettings().resultSpan === 'next' ? 'next' : 'whole',
    pick: (v) => patchSettings({ resultSpan: v }),
  });
  paintValues();

  // S-1: cache-only clear — saved stops/places/recents are untouched, so no
  // scare copy needed; a reload refetches fresh schedules.
  document.getElementById('clear-cache')?.addEventListener('click', async () => {
    const ok = await confirmModal('Clear cached schedules and map data? Your saved stops and places are kept.', { confirmText: 'Clear', danger: false });
    if (!ok) return;
    clearCachedData();
    if ('caches' in window) {
      const names = await caches.keys();
      await Promise.all(names.map((n) => caches.delete(n)));
    }
    location.reload();
  });

  // S-1: the deliberate, red, itemized one. The modal counts what dies.
  document.getElementById('erase-all')?.addEventListener('click', async () => {
    const bits = [];
    const add = (n, word) => { if (n) bits.push(`${n} ${word}${n > 1 ? 's' : ''}`); };
    add(getFavStops().length, 'saved stop');
    add(getPlaces().length, 'place');
    add(getRecents().length, 'recent search');
    add(getSaved().length, 'saved departure');
    const what = bits.length ? `Removes ${bits.join(', ')} — and all settings. ` : 'Removes all settings. ';
    const ok = await confirmModal(`Erase everything? ${what}This cannot be undone — “Back up my data” above saves a copy first.`, { confirmText: 'Erase' });
    if (!ok) return;
    // Erase means this phone forgets the account too. Bounded: a sign-out that
    // never settles (offline, hung SDK) must not block the erase.
    await Promise.race([signOut().catch(() => {}), new Promise((r) => setTimeout(r, 5000))]);
    clearAllAppData();
    if ('caches' in window) {
      const names = await caches.keys();
      await Promise.all(names.map((n) => caches.delete(n)));
    }
    location.reload();
  });

  // ── BACKUP / RESTORE (storage-durability §6) ──
  document.getElementById('backup-data')?.addEventListener('click', async () => {
    const json = JSON.stringify(exportBackup(), null, 1);
    const name = `mango-it-backup-${new Date().toISOString().slice(0, 10)}.json`;
    // Blob downloads are unreliable inside the Capacitor WebView — go straight
    // to the clipboard there; on the web, download with a clipboard fallback.
    const toClipboard = async () => {
      await navigator.clipboard.writeText(json);
      toast('Backup copied to clipboard — paste it somewhere safe', 'info', 3600);
    };
    try {
      if (window.Capacitor) { await toClipboard(); return; }
      const a = el('a', { href: URL.createObjectURL(new Blob([json], { type: 'application/json' })), download: name });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      toast(`Backup saved (${name})`, 'info', 3000);
    } catch {
      try { await toClipboard(); } catch { toast('Could not create a backup', 'warn'); }
    }
  });
  const fileInput = document.getElementById('restore-file');
  document.getElementById('restore-data')?.addEventListener('click', () => fileInput?.click());
  fileInput?.addEventListener('change', async () => {
    const f = fileInput.files && fileInput.files[0];
    fileInput.value = '';
    if (!f) return;
    let obj = null;
    try { obj = JSON.parse(await f.text()); } catch { toast('That file is not a ManGO:IT backup', 'warn'); return; }
    if (!obj || obj.app !== 'mangoit' || !obj.data) { toast('That file is not a ManGO:IT backup', 'warn'); return; }
    const ok = await confirmModal(`Restore this backup? ${describeBackup(obj)} — this replaces what’s on this device.`, { confirmText: 'Restore' });
    if (!ok) return;
    try { importBackup(obj); location.reload(); } catch { toast('Could not restore that backup', 'warn'); }
  });

  document.getElementById('check-updates')?.addEventListener('click', () => { if (upd.phase === 'ready') installUpdate(); else checkForUpdates(); });
  paintUpdateRow();
  document.getElementById('data-info')?.addEventListener('click', openDataSheet);
  wireAccount();
  document.getElementById('about-open')?.addEventListener('click', openAboutSheet);
}

// ── ACCOUNT (1.18.0) ── the shared account card: sign in to sync, or who is signed in
function wireAccount() {
  const out = document.getElementById('acct-out'), inn = document.getElementById('acct-in');
  const outBtn = document.getElementById('acct-signout');
  const gbtn = document.getElementById('acct-gbtn'), err = document.getElementById('acct-err');
  const showErr = (m) => { err.textContent = m || ''; err.hidden = !m; };
  // Google's button is drawn the first time Settings is on screen while signed out (it loads Google's script)
  let drawn = false;
  const draw = () => {
    if (drawn || out.hidden || document.getElementById('view-settings').hidden) return;
    drawn = true; showErr('');
    renderSignInButton(gbtn, { onError: showErr, onBusy: (b) => gbtn.classList.toggle('busy', b) })
      .catch((e) => { drawn = false; gbtn.replaceChildren(Object.assign(document.createElement('span'), { className: 'acct-gbtn-wait', textContent: (e && e.message) || 'Google sign-in didn’t load' })); });
  };
  new MutationObserver(draw).observe(document.getElementById('view-settings'), { attributes: true, attributeFilter: ['hidden'] });
  window.addEventListener('online', () => { if (!drawn) draw(); });
  outBtn.addEventListener('click', async () => {
    outBtn.disabled = true; outBtn.textContent = 'Signing out…';
    try { await signOut(); toast('Signed out · your saved items stay on this phone', 'info'); }
    catch { toast('Couldn’t sign out', 'warn'); }
    finally { outBtn.disabled = false; outBtn.textContent = 'Sign out'; }
  });
  onSyncChange((user, st) => {
    out.hidden = !!user; inn.hidden = !user;
    if (!user) { drawn = false; draw(); }
    const erase = document.getElementById('erase-sub');
    if (erase) erase.textContent = user ? 'On this phone. Your synced copy stays in your account.' : 'On this phone';
    if (!user) return;
    document.getElementById('acct-name').textContent = user.displayName || user.email || 'Signed in';
    document.getElementById('acct-email').textContent = user.email || '';
    const av = document.getElementById('acct-avatar');
    const initial = String(user.displayName || user.email || '?').trim().charAt(0).toUpperCase() || '?';
    av.textContent = initial;
    if (user.photoURL && /^https:\/\//.test(user.photoURL)) {
      const img = el('img', { src: user.photoURL, alt: '', referrerpolicy: 'no-referrer' });
      img.addEventListener('error', () => { av.textContent = initial; });
      av.replaceChildren(img);
    }
    const line = document.getElementById('acct-sync'), dot = document.getElementById('acct-dot');
    const counts = () => `${getPlaces().length} places, ${getFavStops().length} stops`;
    line.textContent = st.state === 'syncing' ? 'Syncing…'
      : st.state === 'error' ? (st.error === 'offline' ? 'Offline · changes sync when you’re back' : 'Couldn’t sync · will retry on your next change')
      : `Synced · ${counts()} follow you`;
    dot.dataset.state = st.state;
  });
}

// ── CHOICE SHEETS (S-2/S-3/S-7) ──
const VALUE_LABEL = {
  system: 'System', dark: 'Dark', light: 'Light', auto: 'Auto',
  whole: 'Whole day', next: 'Next departures',
};
const ROW_VALUE_EL = { 'theme-row': 'theme-value', 'map-style-row': 'map-style-value', 'span-row': 'span-value' };
const rowConfigs = new Map();

function paintValues() {
  for (const [rowId, cfg] of rowConfigs) {
    const elv = document.getElementById(ROW_VALUE_EL[rowId]);
    if (elv) elv.textContent = VALUE_LABEL[cfg.current()] || '';
  }
}

function wireChoiceRow(rowId, cfg) {
  // Null-tolerant (v1.5.1): a torn half-updated cache can pair this module
  // with a different generation of index.html — a missing row must degrade
  // to "that row does nothing" while the SW replaces the shell, never throw.
  const row = document.getElementById(rowId);
  if (!row) return;
  rowConfigs.set(rowId, cfg);
  row.addEventListener('click', () => {
    const body = el('div', { class: 'choice-sheet', role: 'radiogroup' });
    for (const o of cfg.options) {
      body.appendChild(el('button', {
        class: `choice-row${cfg.current() === o.v ? ' is-active' : ''}`,
        role: 'radio', 'aria-checked': String(cfg.current() === o.v),
        onclick: () => {
          cfg.pick(o.v);
          paintValues();
          closeSheet();
        },
      }, [
        el('span', { class: 'choice-main' }, [
          el('span', { text: o.label }),
          o.desc ? el('span', { class: 'muted choice-desc', text: o.desc }) : null,
        ]),
        el('span', { class: 'choice-check', 'aria-hidden': 'true', text: '✓' }),
      ]));
    }
    openSheet(body, { title: cfg.title });
  });
}

// ── THEME ──
function resolvedTheme(pref) {
  if (pref === 'light' || pref === 'dark') return pref;
  return sysDark && !sysDark.matches ? 'light' : 'dark'; // system (dark-first app)
}
function applyTheme(pref) {
  document.documentElement.dataset.theme = resolvedTheme(pref);
  // the status bar follows the page: it stayed near-black over the light theme
  const bar = document.querySelector('meta[name="theme-color"]');
  if (bar) bar.setAttribute('content', resolvedTheme(pref) === 'light' ? '#fafaf7' : '#0d1117');
  // an "Auto" basemap follows the applied theme — retile if the map exists
  setMapStyle(getMapStyle());
}

// ── DATA & SCHEDULES SHEET ──
// Meaningful provenance, not per-device "last fetched" clocks (which read as
// "broken/stale" for the bundled coach feed). Each source says what it is,
// how fresh it is, and when it's used.
function fmtHorizon(iso) {
  if (!iso) return null;
  const d = new Date(`${iso}T12:00:00Z`);
  return isNaN(d) ? null : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

function dataRow(title, value, desc, ok = false) {
  return el('div', { class: 'data-src' }, [
    el('div', { class: 'data-src-head' }, [
      el('span', { class: 'data-src-title', text: title }),
      el('span', { class: `data-src-value${ok ? ' data-src-ok' : ''}`, text: value }),
    ]),
    el('p', { class: 'muted data-src-desc', text: desc }),
  ]);
}

async function openDataSheet() {
  const body = el('div', { class: 'data-sheet' });
  // provisional render, then fill the coach horizon once /api/health answers
  const coachSlot = dataRow('Coach schedules', 'bundled & auto-refreshed',
    'Bundled in the app and refreshed automatically — weekly (SAIS Autolinee) and monthly (SAIS Trasporti) — from operator and Regione Siciliana timetables.');
  body.appendChild(coachSlot);
  body.appendChild(dataRow('Live trains', 'ViaggiaTreno (RFI)',
    'Real-time status, fetched live when you open a train station’s board.'));
  body.appendChild(dataRow('Routing', 'Transitous (MOTIS)',
    'Plans your A→B itineraries across trains, coaches and city transit.'));
  body.appendChild(dataRow('Fares', 'checked Jul 2026',
    'Urban flats (AMAT, AMTS, FCE, TUA) and SAIS Trasporti city-pair prices are exact; rail and most coaches are priced at booking — never estimated.'));
  // storage-durability §3/§5: honest storage status + the quiet recovery line
  const qn = quarantineCount();
  const yourData = dataRow('Your data', '…',
    `Saved stops, places and settings live on this device only — back up from Settings.${qn ? ` ${qn} recovered data snapshot${qn > 1 ? 's' : ''} held.` : ''}`);
  body.appendChild(yourData);
  navigator.storage?.persisted?.().then((p) => {
    const val = yourData.querySelector('.data-src-value');
    val.textContent = p ? 'protected' : 'best-effort';
    if (p) val.classList.add('data-src-ok');
  }).catch(() => { yourData.querySelector('.data-src-value').textContent = 'on device'; });
  openSheet(body, { title: 'Data & schedules' });

  try {
    const { data } = await api.health();
    const horizon = fmtHorizon(data?.feedHorizon?.date);
    if (horizon) {
      const val = coachSlot.querySelector('.data-src-value');
      val.textContent = `verified through ${horizon}`;
      val.classList.add('data-src-ok');
    }
  } catch { /* leave the provisional line — the feed is bundled regardless */ }
}

// ── ABOUT SHEET ── (S-6: one attribution per line + the trust line)
function link(href, text) {
  return el('a', { href, target: '_blank', rel: 'noopener', text });
}
function openAboutSheet() {
  const body = el('div', { class: 'about-sheet' }, [
    el('div', { class: 'about-head' }, [
      el('img', { class: 'about-logo', src: '/icons/logo.png', alt: '' }),
      el('div', {}, [
        el('div', { class: 'about-name', text: 'ManGO:IT' }),
        el('div', { class: 'muted about-tag', text: `Sicily, one view · v${APP_VERSION}` }),
      ]),
    ]),
    el('p', { class: 'muted strike-note' }, [
      el('span', { text: '⚠️ Strikes (' }), el('em', { text: 'scioperi' }),
      el('span', { text: ') are common in Italian transit and never appear in schedule data. If everything looks suspiciously quiet, check local news.' }),
    ]),
    el('p', { class: 'about-privacy', text: 'Everything stays on this device unless you sign in to sync your saved items. No tracking.' }),
    el('ul', { class: 'muted about-links' }, [
      el('li', {}, [el('span', { text: 'Routing by ' }), link('https://transitous.org', 'Transitous'), el('span', { text: ' · ' }), link('https://transitous.org/sources/', 'data sources')]),
      el('li', {}, [el('span', { text: 'Map data © ' }), link('https://www.openstreetmap.org/copyright', 'OpenStreetMap contributors')]),
      el('li', {}, [el('span', { text: 'Coach schedules from Regione Siciliana and operator timetables' })]),
      el('li', {}, [el('span', { text: 'Live trains via ViaggiaTreno' })]),
      el('li', {}, [link('https://github.com/mangonese09/ManGO-IT', 'Source code on GitHub')]),
    ]),
  ]);
  openSheet(body, { title: 'About' });
}

// ── UPDATES ── the shared standard (user 2026-11-25), identical in all seven apps: a quiet check
// ~3 s after launch and on return (at most every 30 min); a newer version is offered once per
// session in a toast; opening Settings checks; nothing ever reloads on its own.
const upd = { phase: 'idle', version: null, at: 0 };
function verNewer(a, b) {
  const pa = String(a).split('.'), pb = String(b).split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (parseInt(pa[i], 10) || 0) - (parseInt(pb[i], 10) || 0); if (d) return d > 0; }
  return false;
}
function paintUpdateRow() {
  const btn = document.getElementById('check-updates'), sub = document.getElementById('update-sub'), ver = document.getElementById('current-version');
  if (ver) ver.textContent = APP_VERSION;
  if (!btn || !sub) return;
  const ready = upd.phase === 'ready' || upd.phase === 'updating';
  sub.textContent = { checking: 'Checking…', latest: 'You’re on the latest version', offline: 'You’re offline',
    error: 'Couldn’t check. Try again.', ready: `Version ${upd.version} is ready`, updating: `Version ${upd.version} is ready` }[upd.phase] || '';
  sub.classList.toggle('upd-ready', ready);
  btn.classList.toggle('upd-ready', ready);
  btn.textContent = upd.phase === 'updating' ? 'Updating…' : ready ? 'Update' : upd.phase === 'checking' ? 'Checking…' : 'Check for updates';
  btn.disabled = upd.phase === 'checking' || upd.phase === 'updating';
}
function setUpd(phase, version) { upd.phase = phase; if (version !== undefined) upd.version = version; paintUpdateRow(); }
async function checkForUpdates() {
  if (upd.phase === 'checking' || upd.phase === 'updating') return;
  upd.at = Date.now();
  if (navigator.onLine === false) { setUpd('offline'); return; }
  setUpd('checking');
  try {
    const res = await fetch(`/version.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error('http ' + res.status);
    const j = await res.json();
    const v = j && j.version ? String(j.version) : null;
    if (v && verNewer(v, APP_VERSION)) { setUpd('ready', v); offerUpdate(); } else setUpd('latest', null);
  } catch { setUpd(navigator.onLine === false ? 'offline' : 'error'); }
}
// never over an open sheet, or on Settings (whose row already says it)
const updBusy = () => document.body.classList.contains('sheet-open') || location.hash === '#settings' || document.visibilityState !== 'visible';
function offerUpdate() {
  const v = upd.version;
  if (upd.phase !== 'ready' || !v) return;
  try { if (sessionStorage.getItem('mangoit.updOffered') === v) return; } catch { /* storage blocked */ }
  if (updBusy()) { setTimeout(offerUpdate, 60000); return; }
  try { sessionStorage.setItem('mangoit.updOffered', v); } catch { /* storage blocked */ }
  toast(`ManGO:IT ${v} is ready`, 'info', 10000, { action: { label: 'Update', fn: installUpdate } });
}
// the new worker takes over and the page reloads; if that has not happened in 6 s, drop every
// worker and cache and load fresh
async function installUpdate() {
  if (upd.phase === 'updating') return;
  if (navigator.onLine === false) { toast('You’re offline. Connect, then try again.', 'warn'); return; }
  setUpd('updating');
  let done = false;
  const soft = () => { if (done) return; done = true; location.reload(); };
  const hard = async () => {
    if (done) return; done = true;
    try { const regs = await navigator.serviceWorker.getRegistrations(); await Promise.all(regs.map((r) => r.unregister())); } catch { /* none */ }
    try { const ks = await caches.keys(); await Promise.all(ks.map((k) => caches.delete(k))); } catch { /* none */ }
    location.replace('/?_=' + Date.now());
  };
  if (!('serviceWorker' in navigator)) { soft(); return; }
  navigator.serviceWorker.addEventListener('controllerchange', soft);
  setTimeout(hard, 6000);
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) { hard(); return; }
    await reg.update().catch(() => {});
    const w = reg.waiting || reg.installing; if (w) w.postMessage({ type: 'SKIP_WAITING' });
  } catch { hard(); }
}
export function startUpdateChecks() {
  setTimeout(checkForUpdates, 3000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && Date.now() - upd.at > 30 * 60e3) checkForUpdates(); });
}
// Settings opened: paint the row, and check when the last check is over a minute old
export function onSettingsShown() {
  paintUpdateRow();
  if (upd.phase !== 'ready' && Date.now() - upd.at > 60000) checkForUpdates();
}
