// 1.25.2 — from the first real-phone tour (Pixel 10a, 2026-11-28). ManGO:IT runs edge-to-edge,
// so (1) the strip behind the status bar must be painted when Settings scrolls (content showed
// through above the sticky header), and (2) the Nearby departures refresh is a drawn icon, not
// the ↻ text glyph that drew tiny in its 44px box (same issue Mango spotted in Command Center).
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../../css/styles.css', import.meta.url), 'utf8');

test('the Nearby departures refresh button draws an svg icon, not the ↻ glyph', () => {
  const btn = html.match(/<button id="board-refresh"[\s\S]*?<\/button>/);
  assert.ok(btn, 'board-refresh button exists');
  assert.ok(/<svg[\s\S]*<\/svg>/.test(btn[0]), 'has an svg');
  assert.ok(!btn[0].includes('↻'), 'no ↻ glyph');
  assert.ok(/aria-label="Refresh"/.test(btn[0]), 'keeps its name');
});

test('the sticky Settings header paints the strip behind the status bar', () => {
  const rule = css.match(/\.settings-page-head::before\s*\{([^}]*)\}/);
  assert.ok(rule, '.settings-page-head::before exists');
  assert.ok(/bottom:\s*100%/.test(rule[1]), 'sits directly above the header');
  assert.ok(/height:\s*env\(safe-area-inset-top/.test(rule[1]), 'as tall as the status bar inset');
  assert.ok(/background:\s*var\(--bg-primary/.test(rule[1]), 'in the page colour');
});
