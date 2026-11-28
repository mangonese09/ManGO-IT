// 1.26.0 — Mango (2026-11-28): convert the ✕ / ★ / ☆ text symbols to drawn icons, like ↻ in 1.25.2.
// And the map: open on the whole island (it opened in the sea for a phone last seen in Chicago),
// and never zoom past the level where the basemap still has detail.
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync, readdirSync } from 'node:fs';

const dir = new URL('../../js/', import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith('.js'));
const src = Object.fromEntries(files.map((f) => [f, readFileSync(new URL(f, dir), 'utf8')]));
const code = (s) => s.split('\n').filter((l) => !/^\s*\/\//.test(l)).map((l) => l.replace(/\s\/\/.*$/, '')).join('\n');

test('no ✕ / ★ / ☆ text glyphs are used as icons in the app code', () => {
  for (const [f, s] of Object.entries(src)) {
    const hits = code(s).match(/['"`][^'"`\n]*[✕★☆][^'"`\n]*['"`]/g) || [];
    assert.deepStrictEqual(hits, [], f + ' still draws a glyph icon');
  }
});

test('el() can draw a named svg icon (x, star, star-o)', () => {
  const ui = src['ui.js'];
  assert.match(ui, /export function setIcon\(/);
  assert.match(ui, /k === 'icon'/);
  for (const n of ['x', 'star', 'star-o']) assert.ok(ui.includes(`'${n}'`), 'icon ' + n);
});

test('the map opens on the whole island and caps its zoom', () => {
  const m = code(src['mapview.js']);
  const init = m.slice(m.indexOf('async function initMap('), m.indexOf("map.on('moveend'", m.indexOf('async function initMap(')));
  assert.ok(/map\.fitBounds\(SICILY_BOUNDS/.test(init), 'frames the island');
  assert.ok(!/map\.setView\(\[pos\.lat, pos\.lon\], NEAR_ZOOM\)/.test(init), 'does not jump to the last position on first open');
  assert.match(init, /maxZoom: MAX_ZOOM/);
  assert.match(m, /const MAX_ZOOM = 18;/);
  assert.ok(!/maxZoom: 19/.test(m), 'tile layers follow MAX_ZOOM');
});

test('the locate button outside Sicily says so and keeps the island view', () => {
  const m = code(src['mapview.js']);
  const loc = m.slice(m.indexOf("btn.setAttribute('aria-label', 'Center on my location')"), m.indexOf('map.addControl(new Locate())'));
  const guard = loc.indexOf('.contains([pos.lat, pos.lon])'), jump = loc.indexOf('map.setView([pos.lat, pos.lon]');
  assert.ok(guard > -1 && guard < jump, 'checks the coverage area before moving');
  assert.match(loc, /toast\('You.re not in Sicily[^']*'/);
  assert.match(loc, /flyToBounds\(SICILY_BOUNDS|fitBounds\(SICILY_BOUNDS/);
});

test('index.html buttons draw icons, not ✕ / ★ / ☆ (literal or entity)', () => {
  const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
  const btns = html.match(/<button[^>]*>[^<]*<\/button>/g) || [];
  const bad = btns.filter((b) => /[✕★☆×]|&#10005;|&#x2715;|&#9733;|&#9734;|&times;/i.test(b));
  assert.deepStrictEqual(bad, []);
});
