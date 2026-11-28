// ── MAP TAB (M6) ──
// Real interactive map: self-hosted Leaflet, Carto basemaps (light/dark to
// match the app theme), stops loaded for the visible area from /api/stops,
// every marker opening the same "Today — <stop>" schedule sheet as Saved.
// Leaflet (147 KB) loads lazily on first tab open so Home paint stays fast.
// If it can't load (first visit offline), the old nearest-stops list renders.

import { api } from './api.js';
import { el, setIcon, modeIcon, openSheet, closeSheet, LENS_SVG, placeIcon, placeIconKey } from './ui.js';
import { getLastPos } from './board.js';
import { romeTime } from './time.js';
import { displayName, cleanRouteName } from './names.js';
import { openStopSchedule, openHubBoard } from './saved.js';
import { isFavStop, addFavStop, removeFavStop, getFavStops, getPlacesSorted, getRecents } from './store.js';
import { toast } from './toast.js';
import { classifySuggestion, suggestStar, placeStar, rankSuggestions, recentDestinations } from './search.js';
import { getPref, setPref } from './store.js';

// ── SAFE TEXT + MOTION ──
// Stop names come from upstream feeds: Leaflet assigns a STRING tooltip with
// innerHTML, so tooltips get an element whose text is set as text.
function tipEl(name) { return el('span', { lang: 'it', text: displayName(name) }); }
const escHtml = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// Reduced motion: Leaflet's flyTo/flyToBounds fall back to setView when animate is false.
const motionOK = () => !window.matchMedia('(prefers-reduced-motion: reduce)').matches;


// Favourite key — same scheme as Home/Saved: transit stops key by id, coach
// stops (no stable id) by rounded coords.
// Works on both a marker meta and a raw server stop (transit stops key by their
// stopId — which is `id` in the map-stops response; coach stops by coords).
function favKey(o) {
  const sid = o.stopId || (o.kind === 'transit' ? o.id : null);
  return sid || `${(+o.lat).toFixed(5)},${(+o.lon).toFixed(5)}`;
}

// No-fix fallback: frame the WHOLE island (fitBounds, not a fixed center/zoom —
// the old [37.55,14.27] z8 clipped Messina and left half the frame open sea).
const SICILY_BOUNDS = [[36.62, 12.35], [38.35, 15.75]];
const NEAR_ZOOM = 16;

// M-1: never strand the user on a blank world — pan/zoom clamp to the coverage
// area (Sicily + Pelagie/Pantelleria + the strait and southern Calabria).
// Itinerary traces may legitimately leave it (VT rail reaches the mainland):
// showItineraryOnMap lifts the clamp, clearHighlight restores it.
const CLAMP_BOUNDS = [[35.2, 11.6], [39.0, 16.4]];
const MIN_ZOOM = 7;
// 1.26.0 (Mango, 2026-11-28): one level further in, the basemap had no detail left —
// a blank grey canvas with a few pins. The map stops at the last level that still draws streets.
const MAX_ZOOM = 18;
let clampLifted = false;
function liftClamp() {
  if (!map || clampLifted) return;
  clampLifted = true;
  map.setMaxBounds(null);
  map.setMinZoom(3);
}
function restoreClamp() {
  if (!map || !clampLifted) return false;
  clampLifted = false;
  // A cleared mainland trace flies home first. Restoring min-zoom/max-bounds
  // while the camera is still out there stacks three fights: setMinZoom snaps
  // the zoom, fitBounds from a far-away centre teleports instead of animating,
  // and setMaxBounds immediately pans-inside and cancels whatever animation is
  // running. Fly home smoothly and put the fences back only once it lands.
  if (!window.L.latLngBounds(CLAMP_BOUNDS).contains(map.getCenter())) {
    map.once('moveend', () => {
      if (!map || clampLifted) return; // a new trace re-lifted it mid-flight
      map.setMinZoom(MIN_ZOOM);
      map.setMaxBounds(CLAMP_BOUNDS);
    });
    map.flyToBounds(SICILY_BOUNDS, { animate: motionOK(), padding: [12, 12], duration: 1.1 });
    return true; // homing flight launched — moveend refreshes the pins
  }
  map.setMinZoom(MIN_ZOOM);
  map.setMaxBounds(CLAMP_BOUNDS);
  return false;
}

let map = null;
let tileLayer = null;
let tileLabelsLayer = null;
let tileTheme = null;
let youMarker = null;
let leafletPromise = null;
let hintEl = null;
let hintDismissed = false; // first successful stop tap retires the hint for good
let nearestEl = null;      // "Nearest stop: …" chip when the viewport has no pins
const markers = new Map(); // stopId -> L.Marker

// #2 Pin-family filters. 'rail' = trains/metro/tram, 'city' = urban buses,
// 'coach' = our long-distance coaches, 'hub' = the curated hub pins. All on by
// default, persisted. Migrate the legacy single 'road' key (buses+coaches)
// onto both city+coach so an upgrade never silently hides pins.
const MAP_FILTER_KEYS = ['rail', 'city', 'coach', 'hub'];
let mapFilter = { rail: true, city: true, coach: true, hub: true };
try {
  const saved = getPref('mapModes', {});
  if ('road' in saved && !('city' in saved)) { saved.city = saved.road; saved.coach = saved.road; }
  for (const k of MAP_FILTER_KEYS) if (k in saved) mapFilter[k] = !!saved[k];
} catch { /* default */ }
// Which toggle family a stop belongs to.
function stopBucket(s) {
  if (s.kind === 'hub') return 'hub';
  if (s.kind === 'coach') return 'coach';
  return (s.modes || []).some((m) => /RAIL|METRO|SUBWAY|TRAM|LONG_DISTANCE/.test(m)) ? 'rail' : 'city';
}
function stopShown(s) { return mapFilter[stopBucket(s)]; }

// #3 De-overlap: stops sharing a ~40m cell (e.g. RAFFADALI + RAFFADALI Via
// Nazionale) fan out onto a small circle so each stays visible and tappable.
// Only the DISPLAY position moves; meta keeps the true coords for schedules.
function declutter(stops) {
  const cell = new Map();
  for (const s of stops) {
    const k = `${Math.round(s.lat * 2800)},${Math.round(s.lon * 2800)}`;
    (cell.get(k) || cell.set(k, []).get(k)).push(s);
  }
  const pos = new Map();
  for (const group of cell.values()) {
    if (group.length === 1) { pos.set(group[0].id, [group[0].lat, group[0].lon]); continue; }
    const R = 0.0002; // ~22m
    group.forEach((s, i) => {
      const a = (2 * Math.PI * i) / group.length;
      pos.set(s.id, [s.lat + R * Math.cos(a), s.lon + R * Math.sin(a) / Math.cos(s.lat * Math.PI / 180)]);
    });
  }
  return pos;
}

// Map style: 'auto' follows the app theme; 'dark'/'light' pin the basemap
// regardless of theme (Settings → Map style). Persisted.
let mapStyle = 'auto';
mapStyle = getPref('mapStyle', 'auto');
export function setMapStyle(v) {
  mapStyle = v;
  setPref('mapStyle', v);
  if (map) ensureTiles();
}
export function getMapStyle() { return mapStyle; }
window.__mangoitMapLoaded = true; // settings forwards basemap changes once this module is in
function currentTheme() {
  if (mapStyle === 'dark' || mapStyle === 'light') return mapStyle;
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

// Carto raster basemaps pair with OSM data; attribution per their policy.
// v0.45.6: *_nolabels base + *_only_labels tiles from z13 up. Below z13 the
// app draws its OWN place labels (city-labels.js) — denser, zoom-stable, and
// never hidden under a stop pin; from z13 the Carto label tiles take over
// (street names etc. that we can't draw ourselves).
// CARTO ended keyless raster access on 2026-09-25. A request with no key (or a
// rejected one) still answers 200 — every tile is the same "API KEY REQUIRED"
// watermark image — so no error path fires; probeBasemap() below detects it.
// The key is a free Basemaps key restricted to this site's hosts in the CARTO
// dashboard (a tile key is public by nature: the browser sends it per tile).
const CARTO_KEY = 'cb1_5ayw_1_e46cd720f0d8e602ff737ab8';
const KEY_Q = CARTO_KEY ? `?key=${CARTO_KEY}` : '';
const TILE_URL = {
  dark: 'https://{s}.basemaps.cartocdn.com/dark_nolabels/{z}/{x}/{y}{r}.png' + KEY_Q,
  // Voyager, not light_all/Positron: Positron is a deliberately ultra-pale
  // data-overlay canvas (no visible roads/borders at rest); Voyager is a real
  // navigation basemap with road colors and boundaries.
  light: 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager_nolabels/{z}/{x}/{y}{r}.png' + KEY_Q,
};
const TILE_LABELS_URL = {
  dark: 'https://{s}.basemaps.cartocdn.com/dark_only_labels/{z}/{x}/{y}{r}.png' + KEY_Q,
  light: 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager_only_labels/{z}/{x}/{y}{r}.png' + KEY_Q,
};
const TILE_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/attributions">CARTO</a>';

// ── BASEMAP HEALTH ──
// Two land tiles ~100 km apart (Palermo, Catania) are never byte-identical
// unless the provider swapped both for one placeholder image. A network
// failure is NOT a verdict (offline tiles may still come from cache), so only
// a positive match turns the background off.
let basemapOk = null; // null = not probed yet
let basemapProbe = null;
let basemapNote = null;
export function sameBytes(a, b) {
  if (!a || !b || a.byteLength !== b.byteLength || !a.byteLength) return false;
  const x = new Uint8Array(a); const y = new Uint8Array(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}
function probeBasemap() {
  if (basemapProbe) return basemapProbe;
  const url = (x, y) => TILE_URL.dark.replace('{s}', 'a').replace('{z}', 8).replace('{x}', x).replace('{y}', y).replace('{r}', '');
  const get = (u) => fetch(u, { signal: AbortSignal.timeout(4000) }).then((r) => r.arrayBuffer());
  basemapProbe = Promise.all([get(url(137, 98)), get(url(138, 99))])
    .then(([a, b]) => !sameBytes(a, b))
    .catch(() => true);
  return basemapProbe;
}
function showBasemapNote(cv) {
  if (basemapNote || !cv) return;
  basemapNote = el('div', { class: 'map-hint map-bg-note', role: 'status', text: 'Map background unavailable. Stops and lines still work.' });
  cv.appendChild(basemapNote);
}

function loadLeaflet() {
  if (window.L) return Promise.resolve();
  leafletPromise ||= new Promise((resolve, reject) => {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = '/vendor/leaflet/leaflet.css';
    document.head.appendChild(css);
    const s = document.createElement('script');
    s.src = '/vendor/leaflet/leaflet.js';
    s.onload = () => resolve();
    s.onerror = () => { leafletPromise = null; reject(new Error('leaflet load failed')); };
    document.head.appendChild(s);
  });
  return leafletPromise;
}

// One coords shape for dot + halo + heading (M-4): heading arrives null on
// most desktops — normalized to NaN so isFinite gates the wedge.
function slimFix(p) {
  return { lat: p.coords.latitude, lon: p.coords.longitude,
    acc: p.coords.accuracy, heading: p.coords.heading == null ? NaN : p.coords.heading };
}
function locateHere() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('no geolocation'));
    navigator.geolocation.getCurrentPosition(
      (p) => resolve(slimFix(p)),
      reject, { timeout: 10000, maximumAge: 60000 },
    );
  });
}

// M-4: follow the fix while the Map tab is open (Google/Apple/Transit keep the
// you-dot moving). Starts only when permission is ALREADY granted — never
// prompts; stops when the tab is left or the app is backgrounded.
let youWatchId = null;
function startYouWatch() {
  if (youWatchId != null || !navigator.geolocation || !navigator.permissions) return;
  navigator.permissions.query({ name: 'geolocation' }).then((st) => {
    if (st.state !== 'granted' || youWatchId != null) return;
    youWatchId = navigator.geolocation.watchPosition(
      (p) => showYou(slimFix(p)),
      () => {}, { maximumAge: 5000, timeout: 20000 },
    );
  }).catch(() => { /* permissions API unavailable — no follow */ });
}
function stopYouWatch() {
  if (youWatchId != null) { navigator.geolocation.clearWatch(youWatchId); youWatchId = null; }
}

function modeImgSrc(mode) {
  if (/RAIL|LONG_DISTANCE|METRO|SUBWAY|TRAM/.test(mode || '')) return '/icons/modes/train.png';
  return '/icons/modes/bus.png';
}

const DISC_ZOOM = 15; // F-4: below this, stops render as dots, not 30px discs

function stopIcon(mode, kind, merged = 0, small = false) {
  // F-4 (2026-08-10 walkthrough): at city-wide zooms a carpet of illustrated
  // discs buried the map — Google/Apple render minor stops as small dots and
  // reserve full markers for hubs/favourites. Same family colours, same taps.
  if (small) {
    const cls = `stop-dot${kind === 'coach' ? ' dot-coach' : ''}${merged > 1 ? ' dot-merged' : ''}`;
    const badge = merged > 1 ? `<span class="pin-count">${merged}</span>` : '';
    return window.L.divIcon({
      className: cls,
      html: `<span class="dot"></span>${badge}`,
      iconSize: [22, 22], iconAnchor: [11, 11],
    });
  }
  const src = kind === 'coach' ? '/icons/modes/bus.png' : modeImgSrc(mode);
  // Merged depot pins (several stops folded into one, opening the stop picker)
  // get a distinct teal disc + a COUNT badge, so "this is several stops" is
  // legible before tapping (a bare disc read as one stop).
  const cls = `stop-pin${kind === 'coach' ? ' pin-coach' : ''}${merged > 1 ? ' pin-merged' : ''}`;
  const badge = merged > 1 ? `<span class="pin-count">${merged}</span>` : '';
  return window.L.divIcon({
    className: cls,
    html: `<img src="${src}" alt="">${badge}`,
    iconSize: [30, 30], iconAnchor: [15, 15],
  });
}

// A curated transit hub (airport / main station) — one distinct pin that opens
// the unified multi-mode departures board. Glyph marks airport vs rail.
// `labelled` adds a persistent name pill under the disc (mobile has no hover,
// so an unlabelled 🚉 disc doesn't say WHICH station it is). A grouped entry
// (several hubs sharing a pin at island zoom) shows a count badge instead.
function hubEntryIcon(entry, labelled) {
  if (entry.hubs.length > 1) {
    return window.L.divIcon({
      className: 'hub-pin',
      html: `<span class="hub-glyph"><img src="/icons/modes/train.png" alt="" width="24" height="24"><span class="hub-count">${entry.hubs.length}</span></span>`,
      iconSize: [40, 40], iconAnchor: [20, 20],
    });
  }
  const h = entry.hubs[0];
  const air = h.subkind === 'airport';
  // the plane artwork is a wide side view — at the train glyph's 24px it reads
  // undersized in the 40px disc, so it gets a larger slot (css .hub-air)
  const src = air ? '/icons/plane-mango.png' : '/icons/modes/train.png';
  const size = air ? 32 : 24;
  const label = labelled ? `<span class="hub-name" lang="it">${escHtml(displayName(h.name))}</span>` : '';
  return window.L.divIcon({
    className: 'hub-pin',
    html: `<span class="hub-glyph"><img src="${src}" alt="" width="${size}" height="${size}"${air ? ' class="hub-air"' : ''}></span>${label}`,
    iconSize: [40, 40], iconAnchor: [20, 20],
  });
}

// Favourited stops get a distinct GOLD STAR pin (bigger, star-shaped backdrop)
// so they stand out and stay visible even when everything else clusters.
function favIcon(mode, kind) {
  const src = kind === 'coach' ? '/icons/modes/bus.png' : modeImgSrc(mode);
  return window.L.divIcon({
    className: 'stop-pin fav-pin',
    html: `<span class="fav-star"></span><img src="${src}" alt="">`,
    iconSize: [38, 38], iconAnchor: [19, 19],
  });
}

// Cluster shown zoomed out — a soft, translucent heat blob sized by how many
// stops sit in that grid cell (log scale). Transparent edges let the basemap +
// city labels read through; overlapping blobs blend like a heatmap.
function clusterIcon(count, kind) {
  // Pure heat blob — size (log scale) already encodes density; the count
  // numbers on top were visual noise (user call, v0.36.1). Scaled DOWN as the
  // map zooms out: at the island view full-size blobs merged into one solid
  // orange blanket that hid both the density signal and the coastline.
  const zf = map ? Math.max(0.42, Math.min(1, (map.getZoom() - 5) / 6)) : 1;
  const d = Math.round(Math.min(74, 30 + Math.log2(count) * 8) * zf);
  return window.L.divIcon({
    className: `cluster-blob cluster-${kind}`,
    html: '',
    iconSize: [d, d], iconAnchor: [d / 2, d / 2],
  });
}

// M-4: dot + accuracy halo + heading wedge (halo only when it means something
// — a <25m fix would draw smaller than the dot itself).
let youHalo = null;
function showYou(pos) {
  if (!map || !pos) return;
  const L = window.L;
  const ll = [pos.lat, pos.lon];
  if (youMarker) youMarker.setLatLng(ll);
  else {
    youMarker = L.marker(ll, {
      icon: L.divIcon({ className: 'you-wrap', html: '<span class="you-heading"></span><span class="you-dot"></span>', iconSize: [18, 18], iconAnchor: [9, 9] }),
      keyboard: false, interactive: false, zIndexOffset: 1400,
    }).addTo(map);
  }
  const acc = isFinite(pos.acc) ? Math.min(pos.acc, 2000) : null;
  if (acc != null && acc > 25) {
    if (youHalo) { youHalo.setLatLng(ll); youHalo.setRadius(acc); }
    else {
      youHalo = L.circle(ll, { radius: acc, color: '#3f8cff', weight: 1, opacity: 0.35,
        fillColor: '#3f8cff', fillOpacity: 0.12, interactive: false }).addTo(map);
    }
  } else if (youHalo) { youHalo.remove(); youHalo = null; }
  const hEl = youMarker.getElement() && youMarker.getElement().querySelector('.you-heading');
  if (hEl) {
    if (isFinite(pos.heading)) { hEl.style.display = 'block'; hEl.style.transform = `rotate(${Math.round(pos.heading)}deg)`; }
    else hEl.style.display = 'none';
  }
}

// Below this zoom the map aggregates stops into counted clusters; at/above it,
// individual pins. Favourites are always shown individually, either way.
const CLUSTER_ZOOM = 12;
const clusterMarkers = new Map(); // cell id -> L.Marker
const favMarkers = new Map();     // fav key -> L.Marker

// Favourite pins render from the saved store (not the viewport feed), so they
// stay visible everywhere — including zoomed out, beside the clusters.
// Pins were keyboard:false, so nothing on the map could be reached without a
// pointer. Leaflet gives a keyboard marker tabindex + role=button but no name
// for a divIcon, and setIcon() rebuilds the element — so the name is re-set.
function nameMarker(m, label) {
  const set = () => { const n = m.getElement(); if (n) n.setAttribute('aria-label', label); };
  const setIcon = m.setIcon.bind(m);
  m.setIcon = (icon) => { setIcon(icon); set(); return m; };
  set();
  return m;
}

function renderFavorites() {
  if (!map) return;
  const favs = getFavStops();
  const keep = new Set();
  for (const f of favs) {
    if (!isFinite(f.lat) || !isFinite(f.lon)) continue;
    if (f.kind === 'hub') continue; // hubs render on the always-on hub layer, not as fav stars
    keep.add(f.key);
    if (favMarkers.has(f.key)) continue;
    const kind = f.stopId ? 'transit' : 'coach';
    const meta = { id: f.key, kind, ci: null, name: f.name, stopId: f.stopId || null, lat: f.lat, lon: f.lon };
    const m = window.L.marker([f.lat, f.lon], { icon: favIcon(f.iconMode, kind), zIndexOffset: 1000 }).addTo(map);
    nameMarker(m, `${displayName(f.name)}, saved stop`);
    m.bindTooltip(tipEl(f.name), { direction: 'top', offset: [0, -18] });
    m.on('click', () => openStopRoutes(meta));
    favMarkers.set(f.key, m);
  }
  for (const [k, m] of favMarkers) if (!keep.has(k)) { m.remove(); favMarkers.delete(k); }
}
function clearIndividual() { for (const m of markers.values()) m.remove(); markers.clear(); }
function clearClusters() { for (const m of clusterMarkers.values()) m.remove(); clusterMarkers.clear(); }

// Hubs are their OWN layer: always drawn on top (above stops, clusters and
// favourites), never clustered or folded into the heat map, and shown at every
// zoom level. Reconciled by hubId so pans/zooms keep the markers; the Hubs
// filter chip removes them wholesale.
const hubMarkers = new Map(); // entry key -> L.Marker
let cityLabelsMod = null; // set once city-labels.js loads (labels dodge hub pins)
const HUB_GROUP_ZOOM = 9;   // below this, co-located hub pairs share one pin
const HUB_LABEL_ZOOM = 11;  // at/above this, hub pins carry their name pill
function renderHubs(hubs) {
  if (!map) return;
  if (!mapFilter.hub) {
    for (const m of hubMarkers.values()) m.remove(); hubMarkers.clear();
    cityLabelsMod?.refreshLabels(); // obstacles gone — labels re-centre
    return;
  }
  const z = map.getZoom();
  const labelled = z >= HUB_LABEL_ZOOM;
  // Island zoom: nearby hubs (Catania station + airport ~6km; at z7 even the
  // Palermo pair) stack into an unreadable pile — group any hubs that would
  // sit within ~44 on-screen px into a single pin that opens a picker. The
  // threshold is measured in PIXELS at the current zoom, so it groups exactly
  // what would actually overlap. City zoom keeps every hub as its own pin.
  let entries;
  if (z < HUB_GROUP_ZOOM) {
    const sz = map.getSize();
    const nearPx = map.distance(
      map.containerPointToLatLng([sz.x / 2, sz.y / 2]),
      map.containerPointToLatLng([sz.x / 2 + 44, sz.y / 2]),
    );
    const groups = [];
    for (const h of hubs) {
      const g = groups.find((G) => G.some((x) => map.distance([x.lat, x.lon], [h.lat, h.lon]) < nearPx));
      if (g) g.push(h); else groups.push([h]);
    }
    entries = groups.map((g) => (g.length === 1
      ? { key: g[0].hubId, hubs: g, lat: g[0].lat, lon: g[0].lon }
      : { key: 'grp:' + g.map((x) => x.hubId).sort().join('+'), hubs: g,
          lat: g.reduce((s, x) => s + x.lat, 0) / g.length, lon: g.reduce((s, x) => s + x.lon, 0) / g.length }));
  } else {
    entries = hubs.map((h) => ({ key: h.hubId, hubs: [h], lat: h.lat, lon: h.lon }));
  }
  const keep = new Set();
  for (const e of entries) {
    keep.add(e.key);
    const iconKey = `${e.key}|${labelled}`;
    const existing = hubMarkers.get(e.key);
    if (existing) {
      if (existing.iconKey !== iconKey) { existing.setIcon(hubEntryIcon(e, labelled)); existing.iconKey = iconKey; }
      continue;
    }
    const m = window.L.marker([e.lat, e.lon], { icon: hubEntryIcon(e, labelled), zIndexOffset: 1200 }).addTo(map);
    nameMarker(m, e.hubs.length === 1 ? `${displayName(e.hubs[0].name)}, departures` : `${e.hubs.length} transit hubs`);
    m.iconKey = iconKey;
    if (e.hubs.length === 1) {
      const h = e.hubs[0];
      const hubMeta = { hubId: h.hubId, subkind: h.subkind, name: h.name, lat: h.lat, lon: h.lon };
      m.bindTooltip(tipEl(h.name), { direction: 'top', offset: [0, -18] });
      m.on('click', () => openHubBoard(hubMeta));
    } else {
      m.on('click', () => openHubPicker(e.hubs));
    }
    hubMarkers.set(e.key, m);
  }
  for (const [id, m] of hubMarkers) if (!keep.has(id)) { m.remove(); hubMarkers.delete(id); }
  // hubs land async (after moveend already drew the labels) — re-place them
  cityLabelsMod?.refreshLabels();
}

// Grouped island-zoom hub pin → pick which hub's board to open.
function openHubPicker(hubs) {
  const body = el('div', { class: 'stop-picker' });
  for (const h of hubs) {
    body.appendChild(el('button', {
      class: 'stop-picker-row',
      onclick: () => openHubBoard({ hubId: h.hubId, subkind: h.subkind, name: h.name, lat: h.lat, lon: h.lon }),
    }, [
      el('span', { class: 'sp-icon' }, [el('img', {
        src: h.subkind === 'airport' ? '/icons/plane-mango.png' : '/icons/modes/train.png',
        alt: '', width: '18', height: '18', class: 'mode-img mode-img-sm',
      })]),
      el('span', { class: 'sp-name', lang: 'it', text: displayName(h.name) }),
      el('span', { class: 'dep-chevron', text: '›' }),
    ]));
  }
  openSheet(body, { title: 'Transit hubs here' });
}

let loadSeq = 0;
async function loadVisibleStops() {
  if (!map || highlightActive) return; // don't churn markers under an active highlight
  renderFavorites();                   // always, at every zoom
  const seq = ++loadSeq;
  const c = map.getCenter();
  const corner = map.getBounds().getNorthEast();
  const clustered = map.getZoom() < CLUSTER_ZOOM;
  // Clustered mode covers the whole viewport (up to the island); individual mode
  // stays a tight radius so it samples the centre and stays fast.
  const reach = Math.round(map.distance(c, corner));
  const r = clustered ? Math.min(200000, Math.max(4000, reach)) : Math.min(8000, Math.max(500, reach));
  // Grid cell ≈ a fixed on-screen distance so cluster density feels the same at
  // every zoom (groups split as you zoom in). Measured from 64px at the centre.
  const sz = map.getSize();
  const px = map.distance(map.containerPointToLatLng([sz.x / 2, sz.y / 2]), map.containerPointToLatLng([sz.x / 2 + 54, sz.y / 2]));
  const cellM = clustered ? Math.max(50, Math.round(px / 50) * 50) : 0; // snap to 50m so a pan doesn't churn the grid/cache
  try {
    const { data } = await api.mapStops(c.lat, c.lng, r, clustered, cellM);
    if (seq !== loadSeq || !map || highlightActive) return;
    lastView = { clustered, hubs: data.hubs || [], clusters: data.clusters || [], stops: data.stops || [], c, r };
    renderHubs(lastView.hubs);             // always, both zoom modes, on top
    if (clustered) { renderClusters(lastView.clusters); return; }
    renderIndividual(lastView.stops, c, r);
  } catch { /* pan on — stale markers beat an error state */ }
}
// last successful payload — filter toggles re-render from this in place
let lastView = null;

const favKeys = () => new Set(getFavStops().map((f) => f.key));

function renderIndividual(all, c, r) {
  clearClusters();
  const fk = favKeys();
  const stops = all.filter(stopShown).filter((s) => !fk.has(favKey(s))); // favourites show via favMarkers
  const pos = declutter(stops);
  const keep = new Set();
  const small = map.getZoom() < DISC_ZOOM; // F-4: dots below disc zoom
  for (const s of stops) {
    keep.add(s.id);
    const ll = pos.get(s.id) || [s.lat, s.lon];
    if (markers.has(s.id)) {
      const m0 = markers.get(s.id);
      m0.setLatLng(ll);
      // crossing the dot/disc threshold restamps the icon in place
      if (m0.small !== small && m0.iconArgs) { m0.setIcon(stopIcon(...m0.iconArgs, small)); m0.small = small; }
      continue;
    }
    const meta = { id: s.id, kind: s.kind, ci: s.kind === 'coach' ? Number(s.id.slice(1)) : null, name: s.name, stopId: s.kind === 'transit' ? s.id : null, lat: s.lat, lon: s.lon, members: s.members || null };
    const m = window.L.marker(ll, { icon: stopIcon((s.modes || [])[0], s.kind, s.merged || 0, small) }).addTo(map);
    nameMarker(m, `${displayName(s.name)}, stop`);
    m.iconArgs = [(s.modes || [])[0], s.kind, s.merged || 0];
    m.small = small;
    m.meta = meta;
    m.bucket = stopBucket(s); // filter toggles prune by family without a refetch
    m.bindTooltip(tipEl(s.name), { direction: 'top', offset: [0, -14] });
    m.on('click', () => openStopRoutes(meta));
    markers.set(s.id, m);
  }
  const limit = r * 2.5;
  for (const [id, m] of markers) {
    if (keep.has(id)) continue;
    if (map.distance(c, m.getLatLng()) > limit) { m.remove(); markers.delete(id); continue; }
    // kept-but-not-refetched markers must still cross the dot/disc threshold,
    // or a pan at dot zoom drags stale street-zoom discs along the edge
    if (m.small !== small && m.iconArgs) { m.setIcon(stopIcon(...m.iconArgs, small)); m.small = small; }
  }
  updateNearestChip(all);
}

// At street zoom the viewport is a couple hundred metres wide — it often holds
// no pins at all, which read as "the map is empty/broken". When nothing is in
// view, point at the closest loaded stop instead; tapping the chip flies there.
function updateNearestChip(all) {
  if (nearestEl) { nearestEl.remove(); nearestEl = null; }
  if (!map) return;
  const b = map.getBounds();
  const anyVisible = [...markers.values(), ...favMarkers.values(), ...hubMarkers.values()]
    .some((m) => b.contains(m.getLatLng()));
  const shown = (all || []).filter(stopShown);
  if (anyVisible || !shown.length) { if (hintEl) hintEl.style.display = ''; return; }
  const ctr = b.getCenter();
  const near = shown
    .map((s) => ({ s, d: map.distance(ctr, [s.lat, s.lon]) }))
    .sort((a, x) => a.d - x.d)[0];
  const dist = near.d >= 950 ? `${(near.d / 1000).toFixed(1)} km` : `${Math.round(near.d / 10) * 10} m`;
  nearestEl = el('button', {
    class: 'map-hint map-nearest',
    onclick: () => { focusStop(near.s.lat, near.s.lon); },
  }, [el('span', { text: `Nearest stop: ${displayName(near.s.name)} · ${dist} ` }), el('span', { class: 'map-nearest-go', text: '→' })]);
  document.getElementById('map-canvas').appendChild(nearestEl);
  if (hintEl) hintEl.style.display = 'none'; // one pill at a time
}

function renderClusters(clusters) {
  clearIndividual();
  if (nearestEl) { nearestEl.remove(); nearestEl = null; if (hintEl) hintEl.style.display = ''; }
  const fk = favKeys();
  // Reconcile by stable id: singletons key on the stop id, clusters on their
  // absolute-grid id — so pans keep markers but a zoom (new grid) swaps them,
  // instead of piling stale bubbles up.
  // A blob's number = stops in the ENABLED families only (server sends per-
  // family rail/city/coach counts), so every filter chip reshapes the heat map.
  // Falls back to the total for pre-split cached payloads.
  const visCount = (cl) => (cl.rail == null ? cl.count
    : (mapFilter.rail ? cl.rail : 0) + (mapFilter.city ? cl.city : 0) + (mapFilter.coach ? cl.coach : 0));
  const visKind = (cl) => (cl.rail == null ? cl.kind
    : ((mapFilter.coach ? cl.coach : 0) >= (mapFilter.rail ? cl.rail : 0) + (mapFilter.city ? cl.city : 0) ? 'coach' : 'transit'));
  const want = new Map();
  for (const cl of clusters) {
    if (cl.single) {
      if (!stopShown(cl)) continue;                                  // family filter (modes-aware)
      if (fk.has(favKey(cl))) continue;                              // shown as a fav star
    } else if (!visCount(cl)) continue;                              // nothing visible in this cell
    want.set(cl.id, cl);
  }
  for (const [id, m] of clusterMarkers) if (!want.has(id)) { m.remove(); clusterMarkers.delete(id); }
  for (const [id, cl] of want) {
    const vis = cl.single ? 1 : visCount(cl);
    const existing = clusterMarkers.get(id);
    if (existing) {
      // filter toggles change the visible total — restamp the bubble in place
      if (!cl.single && existing.visCount !== vis) { existing.setIcon(clusterIcon(vis, visKind(cl))); existing.visCount = vis; }
      continue;
    }
    let m;
    if (cl.single) {
      // a lone stop draws as its own icon (not a "1" bubble) and opens its routes
      const meta = { id: cl.id, kind: cl.kind, ci: cl.kind === 'coach' ? Number(cl.id.slice(1)) : null, name: cl.name, stopId: cl.kind === 'transit' ? cl.id : null, lat: cl.lat, lon: cl.lon };
      m = window.L.marker([cl.lat, cl.lon], { icon: stopIcon((cl.modes || [])[0], cl.kind) }).addTo(map);
      nameMarker(m, `${displayName(cl.name)}, stop`);
      m.bindTooltip(tipEl(cl.name), { direction: 'top', offset: [0, -14] });
      m.on('click', () => openStopRoutes(meta));
    } else {
      m = window.L.marker([cl.lat, cl.lon], { icon: clusterIcon(vis, visKind(cl)) }).addTo(map);
      nameMarker(m, `${vis} stops, zoom in`);
      m.visCount = vis;
      m.on('click', () => map.flyTo([cl.lat, cl.lon], Math.min(map.getZoom() + 3, 16), { animate: motionOK(), duration: 0.8 }));
    }
    clusterMarkers.set(id, m);
  }
}

// Toggling a filter is an IN-PLACE show/hide over the already-loaded payload:
// remove only the markers of families switched off, re-add re-enabled ones from
// lastView (the renderers reconcile by id). No clear-everything, no refetch —
// the old clear+reload flashed the whole map blank for a network round-trip.
function applyFilter() {
  if (!lastView) { loadVisibleStops(); return; }
  for (const [id, m] of markers) {
    if (m.bucket && !mapFilter[m.bucket]) { m.remove(); markers.delete(id); }
  }
  renderHubs(lastView.hubs);
  if (lastView.clustered) renderClusters(lastView.clusters);
  else renderIndividual(lastView.stops, lastView.c, lastView.r);
}

// ── CLICK-TO-HIGHLIGHT ROUTES ──
const ROUTE_COLORS = { COACH: '#f0a500', BUS: '#46c878', RAIL: '#4a90e2', REGIONAL_RAIL: '#4a90e2',
  HIGHSPEED_RAIL: '#4a90e2', LONG_DISTANCE: '#4a90e2', TRAM: '#e267c8', METRO: '#e2a04a', SUBWAY: '#e2a04a', FERRY: '#2ac0c0' };
function routeColor(mode, i) { return ROUTE_COLORS[mode] || ['#f0a500', '#46c878', '#4a90e2', '#e267c8', '#e2a04a'][i % 5]; }
function modeLabel(mode) {
  if (/RAIL|LONG_DISTANCE/.test(mode || '')) return 'train';
  if (mode === 'COACH') return 'coach';
  if (/TRAM/.test(mode || '')) return 'tram';
  if (/METRO|SUBWAY/.test(mode || '')) return 'metro';
  if (/FERRY/.test(mode || '')) return 'ferry';
  return 'bus';
}

let highlightLayer = null;
let highlightActive = false;
let infoBar = null;
let suppressClearOnce = false; // tapping a line opens its sheet without dropping the trace

function clearHighlight() {
  if (suppressClearOnce) { suppressClearOnce = false; return; }
  highlightActive = false;
  const flyingHome = restoreClamp();
  updateHint();
  const hadLayer = !!highlightLayer; // a trace was actually cleared
  if (highlightLayer) { highlightLayer.remove(); highlightLayer = null; }
  const cv = document.getElementById('map-canvas');
  if (cv) cv.classList.remove('has-highlight');
  for (const m of markers.values()) {
    const e = m.getElement();
    if (e) e.classList.remove('lit', 'origin');
  }
  if (infoBar) { infoBar.remove(); infoBar = null; }
  // a cross-tab trace (Show on map) lands on a viewport that never loaded
  // pins (loads pause under a highlight) — refill it once the trace clears.
  // Not while flying home from the mainland: churning markers mid-animation
  // drops frames, and the landing's moveend reloads the right viewport anyway.
  if (hadLayer && !flyingHome) loadVisibleStops();
}

// Tapping a stop:
//  • COACH stop (our feed, the differentiator) → a window listing its routes,
//    each traceable on the map (one at a time), flying there smoothly.
//  • TRAIN station / city transit stop → straight to its departures. Tracing a
//    rail line on a map has little value (it obviously follows the rails), and
//    dumping every line/departure is "too intense" — the schedule is what you
//    actually want at a station.
// Tapping a stop eases the map in and lifts the stop toward the upper third, so
// you see WHERE it is (above where the info sheet will cover the bottom) before
// the sheet appears. Zooms in to at least street level; never zooms out.
function focusStop(lat, lon) {
  if (!map || !isFinite(lat) || !isFinite(lon)) return;
  const z = Math.max(map.getZoom(), 15);
  const size = map.getSize();
  const center = map.unproject(map.project([lat, lon], z).add([0, size.y * 0.18]), z);
  map.flyTo(center, z, { animate: motionOK(), duration: 0.5 });
}

async function openStopRoutes(meta) {
  hintDismissed = true;
  if (hintEl) hintEl.classList.add('gone');
  focusStop(meta.lat, meta.lon);
  await new Promise((r) => setTimeout(r, 320)); // let the zoom read before the info sheet
  if (meta.kind === 'transit') {
    // A merged depot pin (several boarding islands within 200m): let the user
    // pick the exact stop first, then show that stop's departures.
    if (meta.members && meta.members.length > 1) { openStopPicker(meta); return; }
    openStopSchedule(meta); return; // schedule-first for a single station stop
  }
  // viewport coach → ci; saved coach (no index) → coords.
  const q = meta.ci != null ? { ci: meta.ci } : { lat: meta.lat, lon: meta.lon };
  let data;
  try {
    ({ data } = await api.stopRoutes(q));
  } catch { openStopSchedule(meta); return; }
  const routes = (data && data.routes) || [];
  if (!routes.length) { openStopSchedule(meta); return; }
  openRoutesSheet(meta, routes);
}

// Merged-depot picker: the map draws one pin for a cluster of boarding islands
// (Palermo Centrale = ~12 stops). Tapping it lists the real stops with their
// specific names; picking one opens that exact stop's departures board.
function openStopPicker(meta) {
  const body = el('div', { class: 'stop-picker' });
  body.appendChild(el('p', { class: 'muted stop-picker-note', text:
    'Several stops here — pick one for its departures.' }));
  for (const s of meta.members) {
    const d = (isFinite(s.lat) && isFinite(s.lon)) ? Math.round(map.distance([meta.lat, meta.lon], [s.lat, s.lon])) : 0;
    body.appendChild(el('button', {
      class: 'stop-picker-row',
      // Stack the departures ON TOP of the picker (don't closeSheet first — its
      // history.back() fires a popstate that would close the board we just
      // opened). Closing the board then returns to this stop list.
      onclick: () => openStopSchedule({ id: s.id, kind: 'transit', stopId: s.id, name: s.name, lat: s.lat, lon: s.lon }),
    }, [
      el('span', { class: 'sp-icon' }, [modeIcon((s.modes || [])[0] || 'BUS', 'mode-img mode-img-sm')]),
      el('span', { class: 'sp-name', lang: 'it', text: displayName(s.name) }),
      d > 30 ? el('span', { class: 'muted sp-dist', text: `${d} m` }) : null,
      el('span', { class: 'dep-chevron', text: '›' }),
    ]));
  }
  openSheet(body, { title: `${displayName(meta.name)} · ${meta.members.length} stops` });
}

function openRoutesSheet(meta, routes) {
  const key = favKey(meta);
  const body = el('div', { class: 'iti-detail routes-sheet' });
  const favBtn = el('button', { class: `chip-btn${isFavStop(key) ? ' on' : ''}` });
  const paintFav = () => { const on = isFavStop(key); favBtn.classList.toggle('on', on); setIcon(favBtn, on ? 'star' : 'star-o', on ? 'Saved' : 'Save'); };
  paintFav();
  favBtn.addEventListener('click', () => { toggleFav(meta, null); paintFav(); });
  body.appendChild(el('div', { class: 'routes-actions' }, [
    el('button', { class: 'chip-btn', text: 'Schedule', onclick: () => openStopSchedule(meta) }),
    favBtn,
  ]));
  body.appendChild(el('p', { class: 'muted routes-hint', text: 'Tap a route to trace it on the map.' }));
  routes.forEach((rt, i) => {
    const color = routeColor(rt.mode, i);
    body.appendChild(el('button', {
      class: 'dep-row dep-row-btn route-pick-row',
      onclick: () => { closeSheet(); traceRoute(meta, routes, i); },
    }, [
      el('span', { class: 'line-swatch', style: `background:${color}` }),
      el('div', { class: 'dep-main' }, [
        el('span', { class: 'dep-route', text: cleanRouteName(rt.name) || modeLabel(rt.mode) }),
        el('span', { class: 'muted dep-headsign', text: `${rt.operator ? displayName(rt.operator) + ' · ' : ''}${rt.stops.length} stops` }),
      ]),
      el('span', { class: 'dep-chevron', text: '›' }),
    ]));
  });
  openSheet(body, { title: displayName(meta.name) });
}

// Trace ONE chosen route: draw its (road-snapped) line + stop dots, fly the map
// to it smoothly, and show an info-bar scoped to that route.
function traceRoute(meta, routes, idx) {
  const L = window.L;
  clearHighlight();
  const rt = routes[idx];
  const color = routeColor(rt.mode, idx);
  highlightActive = true;
  updateHint();
  highlightLayer = L.layerGroup().addTo(map);
  const line = (rt.path && rt.path.length >= 2) ? rt.path : rt.stops.map((s) => [s.lat, s.lon]);
  // Visible line first (non-interactive), fat transparent casing ON TOP as the
  // tap target — taps land on the casing (→ stop list), not the map background.
  L.polyline(line, { color, weight: 4, opacity: 0.9, lineJoin: 'round', lineCap: 'round', interactive: false }).addTo(highlightLayer);
  const hit = L.polyline(line, { color, weight: 20, opacity: 0, lineCap: 'round', interactive: true }).addTo(highlightLayer);
  hit.on('click', () => { keepTrace(); openLineSheet(rt, color); });
  // A dot at every OTHER stop on the route (deduped), tappable for its schedule.
  const originK = `${(+meta.lat).toFixed(4)},${(+meta.lon).toFixed(4)}`;
  const dotSeen = new Set();
  for (const s of rt.stops) {
    if (!isFinite(s.lat) || !isFinite(s.lon)) continue;
    const k = `${s.lat.toFixed(4)},${s.lon.toFixed(4)}`;
    if (k === originK || dotSeen.has(k)) continue;
    dotSeen.add(k);
    const dot = L.marker([s.lat, s.lon], {
      icon: L.divIcon({ className: 'route-dot', html: '<span></span>', iconSize: [11, 11], iconAnchor: [6, 6] }),
      keyboard: false, zIndexOffset: -200,
    }).addTo(highlightLayer);
    dot.bindTooltip(tipEl(s.name), { direction: 'top', offset: [0, -8] });
    dot.on('click', () => { keepTrace(); openStopSchedule({ name: s.name, lat: s.lat, lon: s.lon, stopId: s.stopId || null }); });
  }
  document.getElementById('map-canvas').classList.add('has-highlight');
  for (const [id, m] of markers) {
    const e = m.getElement();
    if (!e) continue;
    if (id === meta.id) { e.classList.add('lit', 'origin'); continue; }
    const ll = m.getLatLng();
    if (rt.stops.some((s) => map.distance(ll, [s.lat, s.lon]) < 45)) e.classList.add('lit');
  }
  // Smooth animated zoom to the route's extent (flyTo, not a hard fitBounds).
  const b = L.latLngBounds(rt.stops.map((s) => [s.lat, s.lon]));
  if (b.isValid()) {
    // a mainland-reaching train run must escape the coverage clamp like an
    // itinerary trace — else maxBounds yanks the camera back as it lands
    if (!L.latLngBounds(CLAMP_BOUNDS).contains(b)) liftClamp();
    map.flyToBounds(b.pad(0.14), { animate: motionOK(), maxZoom: 13, duration: 0.9 });
  }
  showRouteInfoBar(meta, routes, idx, color);
}

// A dot/line tap opens a sheet; the map-bg click that Leaflet fires next must
// NOT drop the trace. One-shot suppress that resets after this event tick.
function keepTrace() { suppressClearOnce = true; setTimeout(() => { suppressClearOnce = false; }, 0); }

// Switch to the Map tab and wait for the (lazy-loaded) leaflet instance.
async function mapTabReady() {
  document.getElementById('nav-map')?.click();
  for (let i = 0; i < 60 && !map; i++) await new Promise((r) => setTimeout(r, 100));
  return !!map;
}

// F-7: "Show on map" from the trip sheet — the whole itinerary drawn at once:
// each transit leg's real network geometry (fetched per-leg via /api/trip-shape
// only when asked — plan responses stay slim), trimmed to the boarded segment,
// joined by dashed walk links, with tappable-tooltip dots at board/alight points.
function nearestIdx(path, pt) {
  let bi = 0, bd = Infinity;
  for (let i = 0; i < path.length; i++) {
    const d = (path[i][0] - pt.lat) ** 2 + (path[i][1] - pt.lon) ** 2;
    if (d < bd) { bd = d; bi = i; }
  }
  return bi;
}
function trimPath(path, a, b) {
  if (!a || !b || !isFinite(a.lat) || !isFinite(b.lat)) return path;
  let i = nearestIdx(path, a), j = nearestIdx(path, b);
  if (i > j) [i, j] = [j, i];
  const seg = path.slice(i, j + 1);
  return seg.length >= 2 ? seg : path;
}
export async function showItineraryOnMap(it, onBack) {
  if (!(await mapTabReady())) { toast('Map unavailable right now', 'warn'); return; }
  const L = window.L;
  clearHighlight();
  highlightActive = true;
  updateHint();
  highlightLayer = L.layerGroup().addTo(map);
  const bounds = [];
  let colorIdx = 0;
  for (const leg of it.legs || []) {
    const { from, to } = leg;
    if (leg.mode === 'WALK') {
      if (from && to && isFinite(from.lat) && isFinite(to.lat)) {
        L.polyline([[from.lat, from.lon], [to.lat, to.lon]], {
          color: '#9aa4b0', weight: 3, opacity: 0.8, dashArray: '4 7', interactive: false,
        }).addTo(highlightLayer);
        bounds.push([from.lat, from.lon], [to.lat, to.lon]);
      }
      continue;
    }
    // slim-plan stops give an instant straight line; the real geometry
    // replaces it when the trip shape answers (best-effort)
    const pts = [from, ...(leg.intermediateStops || []), to].filter((p) => p && isFinite(p.lat) && isFinite(p.lon));
    const color = routeColor(leg.mode, colorIdx++);
    let line = pts.map((p) => [p.lat, p.lon]);
    if (leg.tripId) {
      try {
        const { data: shape } = await api.tripShape(leg.tripId);
        if (shape && shape.path && shape.path.length >= 2) line = trimPath(shape.path, from, to);
      } catch { /* stop-to-stop fallback already in `line` */ }
    }
    if (line.length >= 2) {
      L.polyline(line, { color, weight: 4, opacity: 0.9, lineJoin: 'round', lineCap: 'round', interactive: false }).addTo(highlightLayer);
      bounds.push(...line);
    }
    for (const p of [from, to]) {
      if (!p || !isFinite(p.lat) || !isFinite(p.lon)) continue;
      const dot = L.marker([p.lat, p.lon], {
        icon: L.divIcon({ className: 'route-dot', html: '<span></span>', iconSize: [11, 11], iconAnchor: [6, 6] }),
        keyboard: false,
      }).addTo(highlightLayer);
      if (p.name) dot.bindTooltip(tipEl(p.name), { direction: 'top', offset: [0, -8] });
    }
  }
  document.getElementById('map-canvas').classList.add('has-highlight');
  const b = L.latLngBounds(bounds);
  if (b.isValid()) {
    // a mainland-reaching trace must escape the coverage clamp
    if (!L.latLngBounds(CLAMP_BOUNDS).contains(b)) liftClamp();
    map.flyToBounds(b.pad(0.12), { animate: motionOK(), duration: 0.9 });
  }
  showItineraryInfoBar(it, onBack);
}

// M-5: the itinerary trace used to draw with NO chrome — no summary, no ✕, no
// way back to the trip but the undiscoverable background tap. Same info-bar
// pattern as a coach route trace.
function showItineraryInfoBar(it, onBack) {
  const holder = document.getElementById('map-canvas');
  if (infoBar) infoBar.remove();
  const legs = it.legs || [];
  // MOTIS names coordinate endpoints "START"/"END" — walk inward past the
  // junk to the nearest real stop/place name on each side
  const junk = /^(start|end|origin|destination)$/i;
  const named = (list, side) => {
    for (const l of list) {
      const n = l && l[side] && l[side].name;
      if (n && !junk.test(n)) return n;
    }
    return null;
  };
  const fromName = displayName(named(legs, 'from') || 'Start');
  const toName = displayName(named([...legs].reverse(), 'to') || 'Destination');
  const times = it.startTime && it.endTime ? `${romeTime(it.startTime)} → ${romeTime(it.endTime)}` : 'Your trip';
  infoBar = el('div', { class: 'map-info-bar' }, [
    el('div', { class: 'mib-main' }, [
      el('div', { class: 'mib-name' }, [el('span', { class: 'lg-text', text: `${fromName} → ${toName}` })]),
      el('div', { class: 'mib-sub', text: times }),
    ]),
    onBack ? el('button', { class: 'mib-btn', text: 'Trip', onclick: () => { clearHighlight(); onBack(); } }) : null,
    el('button', { class: 'mib-x', 'aria-label': 'Clear', icon: 'x', onclick: clearHighlight }),
  ]);
  window.L.DomEvent.disableClickPropagation(infoBar);
  holder.appendChild(infoBar);
}

// v1.6.0: fly to ONE point of interest (a ticket seller near a boarding
// stop) with a labelled temporary marker — same highlight lifecycle as a
// route trace, so a map tap clears it.
export async function showPointOnMap(pt) {
  if (!(await mapTabReady())) { toast('Map unavailable right now', 'warn'); return; }
  const L = window.L;
  clearHighlight();
  highlightActive = true;
  updateHint();
  highlightLayer = L.layerGroup().addTo(map);
  const m = L.marker([pt.lat, pt.lon], {
    icon: L.divIcon({
      className: 'poi-pin',
      html: '<img src="/icons/place-pin.png" alt="" width="34" height="47">',
      iconSize: [34, 47], iconAnchor: [17, 47],
    }),
    keyboard: false, zIndexOffset: 1300,
  }).addTo(highlightLayer);
  if (pt.name) m.bindTooltip(tipEl(pt.name), { permanent: true, direction: 'top', offset: [0, -50] }).openTooltip();
  document.getElementById('map-canvas').classList.add('has-highlight');
  map.flyTo([pt.lat, pt.lon], Math.max(map.getZoom(), 16), { animate: motionOK(), duration: 0.9 });
}

// Trace an already-normalized trip shape (from /api/trip-shape or
// /api/rail-shape): real network geometry + stop dots — trains and city
// buses get the same treatment as coaches.
export async function showTripShapeOnMap(rt, origin = {}) {
  if (!(await mapTabReady())) { toast('Map unavailable right now', 'warn'); return; }
  const s0 = (rt.stops || [])[0] || {};
  traceRoute({
    id: null, name: origin.name || s0.name || '', kind: 'transit',
    lat: origin.lat != null ? origin.lat : s0.lat, lon: origin.lon != null ? origin.lon : s0.lon,
  }, [rt], 0);
}

// "Choose on map" (Google Maps pattern): a fixed centre pin, pan the map under
// it, live reverse-geocoded address in the confirm bar. Resolves with
// { lat, lon, label } on confirm, null on cancel. During pick mode the stop
// pins go inert so a stray tap doesn't open a departures sheet.
let pickCleanup = null;
export async function pickPointOnMap({ onEscape } = {}) {
  if (!(await mapTabReady())) { toast('Map unavailable right now', 'warn'); return null; }
  if (pickCleanup) pickCleanup(); // a stale pick session — drop it
  // Street-level precision is the whole point — from the island overview the
  // pin hangs over open sea and reads as a glitch. Zoom in first (to the
  // user's position when known).
  if (map.getZoom() < 12) {
    const pos = getLastPos();
    map.setView(pos ? [pos.lat, pos.lon] : map.getCenter(), 15);
  }
  const canvas = document.getElementById('map-canvas');
  canvas.classList.add('picking');
  // 70×96 native — keep the aspect or the pin renders squashed
  const pin = el('div', { class: 'pick-pin' }, [el('img', { src: '/icons/place-pin.png', alt: '', width: '34', height: '47' })]);
  const dot = el('div', { class: 'pick-dot' });
  const addr = el('div', { class: 'pick-addr', text: 'Move the map to place the pin' });
  const useBtn = el('button', { class: 'btn btn-primary pick-use', text: 'Use this spot' });
  const cancelBtn = el('button', { class: 'sheet-close', 'aria-label': 'Cancel pick', icon: 'x' });
  const bar = el('div', { class: 'pick-bar' }, [
    el('div', { class: 'pick-text' }, [el('div', { class: 'pick-title', text: 'Choose on map' }), addr]),
    useBtn, cancelBtn,
  ]);
  canvas.appendChild(dot);
  canvas.appendChild(pin);
  canvas.appendChild(bar);
  // A pin is named by its street, else by the town it is near — never by raw
  // coordinates, which nobody can read back. A pin with no town at all is in
  // open water: say so and hold "Use this spot" until it is back on land.
  const PIN_FALLBACK = 'Dropped pin';
  let lastLabel = null;
  let revSeq = 0;
  const refresh = async () => {
    const c = map.getCenter();
    const seq = ++revSeq;
    let off = false;
    try {
      const { data } = await api.revGeocode(c.lat, c.lng);
      if (seq !== revSeq) return; // the map moved on — a late answer is not this spot's
      lastLabel = data && data.name ? `${displayName(data.name)}${data.town ? `, ${displayName(data.town)}` : ''}`
        : data && data.near ? `Near ${displayName(data.near)}` : null;
      off = !!(data && data.off);
    } catch { if (seq !== revSeq) return; lastLabel = null; }
    useBtn.disabled = off;
    addr.textContent = off ? 'That’s open water. Move the pin onto land.' : (lastLabel || PIN_FALLBACK);
  };
  let debounce = null;
  // lift the pin while the map pans (Google's cue that the MAP moves, not the
  // pin); it settles back onto the ground dot on release
  const onMoveStart = () => canvas.classList.add('pick-lift');
  const onMove = () => {
    canvas.classList.remove('pick-lift');
    clearTimeout(debounce); addr.textContent = '…'; debounce = setTimeout(refresh, 350);
  };
  map.on('movestart', onMoveStart);
  map.on('moveend', onMove);
  refresh();
  return new Promise((resolve) => {
    const done = (val) => { if (!pickCleanup) return; pickCleanup(); resolve(val); };
    // Leaving the tab = cancelling — without this the pin + bar lingered on
    // the map canvas forever after a nav switch ("floating icon").
    const navEls = [...document.querySelectorAll('.nav-btn')];
    const onNav = () => done(null);
    navEls.forEach((b) => b.addEventListener('click', onNav));
    pickCleanup = () => {
      map.off('movestart', onMoveStart); map.off('moveend', onMove); clearTimeout(debounce);
      navEls.forEach((b) => b.removeEventListener('click', onNav));
      pin.remove(); dot.remove(); bar.remove();
      canvas.classList.remove('picking', 'pick-lift');
      pickCleanup = null;
    };
    useBtn.onclick = () => {
      const c = map.getCenter();
      done({ lat: c.lat, lon: c.lng, label: lastLabel || PIN_FALLBACK });
    };
    cancelBtn.onclick = () => done(null);
    // Keyboard: focus starts on the primary action; Escape cancels and hands
    // back to the caller (the search field), the app-wide overlay rule.
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault(); e.stopPropagation();
      done(null);
      if (onEscape) onEscape();
    };
    document.addEventListener('keydown', onKey, true);
    const cleanupBase = pickCleanup;
    pickCleanup = () => {
      document.removeEventListener('keydown', onKey, true);
      cleanupBase();
      // the ✕ keeps the user on the Map tab: park focus on its nav button
      const tab = document.querySelector('.nav-btn.active');
      if (tab && document.activeElement && !document.activeElement.offsetParent) tab.focus({ preventScroll: true });
    };
    useBtn.focus({ preventScroll: true });
  });
}

// Entry point for OTHER surfaces (hub-board coach route sheet): jump to the
// Map tab and trace this coach route — same road-snapped line + stop dots as
// tapping the stop's pin. boardMeta: { ci?, lat, lon, routeName, stopName }.
export async function showCoachRouteOnMap(boardMeta) {
  if (!(await mapTabReady())) { toast('Map unavailable right now', 'warn'); return; }
  try {
    const q = boardMeta.ci != null ? { ci: boardMeta.ci } : { lat: boardMeta.lat, lon: boardMeta.lon };
    const { data } = await api.stopRoutes(q);
    const routes = (data && data.routes) || [];
    if (!routes.length) { toast('No route map available for this run', 'warn'); return; }
    const want = cleanRouteName(boardMeta.routeName || '').toLowerCase();
    let idx = routes.findIndex((rt) => cleanRouteName(rt.name || '').toLowerCase() === want);
    if (idx < 0) idx = routes.findIndex((rt) => {
      const n = cleanRouteName(rt.name || '').toLowerCase();
      return n.includes(want) || want.includes(n);
    });
    if (idx < 0) idx = 0;
    traceRoute({ id: null, name: boardMeta.stopName || '', lat: boardMeta.lat, lon: boardMeta.lon, kind: 'coach', ci: boardMeta.ci ?? null }, routes, idx);
  } catch {
    toast('Could not load the route map', 'warn');
  }
}

function showRouteInfoBar(meta, routes, idx, color) {
  const holder = document.getElementById('map-canvas');
  if (infoBar) infoBar.remove();
  const rt = routes[idx];
  const key = favKey(meta);
  const favBtn = el('button', {
    class: `mib-fav${isFavStop(key) ? ' on' : ''}`, 'aria-label': 'Save this stop', icon: 'star',
    onclick: () => toggleFav(meta, favBtn),
  });
  infoBar = el('div', { class: 'map-info-bar' }, [
    el('div', { class: 'mib-main' }, [
      el('div', { class: 'mib-name' }, [
        el('span', { class: 'mib-swatch', style: `background:${color}` }),
        el('span', { class: 'lg-text', text: cleanRouteName(rt.name) || modeLabel(rt.mode) }),
      ]),
      el('div', { class: 'mib-sub', text: `${displayName(meta.name)} · ${rt.stops.length} stops` }),
    ]),
    routes.length > 1 ? el('button', { class: 'mib-x mib-back', 'aria-label': 'Back to routes', text: '‹', onclick: () => openRoutesSheet(meta, routes) }) : null,
    el('button', { class: 'mib-btn', text: 'Stops', onclick: () => openLineSheet(rt, color) }),
    favBtn,
    el('button', { class: 'mib-x', 'aria-label': 'Clear', icon: 'x', onclick: clearHighlight }),
  ]);
  // Without this, a tap on any info-bar button also reaches the Leaflet map as a
  // background click → clearHighlight yanks the bar out from under the tap.
  window.L.DomEvent.disableClickPropagation(infoBar);
  holder.appendChild(infoBar);
}

// #E Favourite / unfavourite a stop straight from the map. The star pin lives in
// the always-on favourites layer, so sync that + the info-bar star + Saved tab.
function toggleFav(meta, btn) {
  const key = favKey(meta);
  const nowFav = !isFavStop(key);
  if (nowFav) {
    // F-8: store the shared classifier's kind (was a literal 'stop', which the
    // saved card then displayed verbatim)
    addFavStop({ key, name: meta.name,
      kind: classifySuggestion({ type: meta.kind === 'coach' ? 'COACH_STOP' : 'STOP', modes: meta.modes || [] }).kind,
      iconMode: meta.kind === 'coach' ? 'COACH' : (meta.modes || [])[0] || 'BUS',
      stopId: meta.stopId || null, lat: meta.lat, lon: meta.lon });
  } else {
    removeFavStop(key);
  }
  btn && btn.classList.toggle('on', nowFav);
  toast(nowFav ? 'Saved to favorites' : 'Removed from favorites');
  renderFavorites();
  // reconcile the plain/cluster layers: the now-favourite drops its plain pin
  // (shown as a star instead); an un-favourite comes back as a plain pin.
  if (!highlightActive) loadVisibleStops();
}

// #1 Tap a drawn line → its full ordered stop list, each row opening that
// stop's schedule. Turns the traced geometry from decoration into navigation.
function openLineSheet(rt, color) {
  const stops = rt.stops || [];
  const body = el('div', { class: 'iti-detail line-sheet' });
  body.appendChild(el('div', { class: 'line-sheet-head' }, [
    el('span', { class: 'line-swatch', style: `background:${color}` }),
    el('div', {}, [
      el('div', { class: 'line-op muted', text: `${rt.operator ? displayName(rt.operator) + ' · ' : ''}${stops.length} stops` }),
    ]),
  ]));
  body.appendChild(el('p', { class: 'muted line-sheet-hint', text: 'Tap a stop to move the map there.' }));
  for (const s of stops) {
    body.appendChild(el('button', {
      class: 'dep-row dep-row-btn line-stop-row',
      // #9 tapping a stop pans the map to it (the trace stays drawn underneath)
      onclick: () => {
        if (!isFinite(s.lat) || !isFinite(s.lon)) return;
        closeSheet();
        map.setView([s.lat, s.lon], Math.max(map.getZoom(), NEAR_ZOOM), { animate: true });
      },
    }, [
      el('span', { class: 'line-stop-dot', style: `border-color:${color}` }),
      el('div', { class: 'dep-main' }, [el('span', { class: 'dep-route', lang: 'it', text: displayName(s.name) })]),
      el('span', { class: 'dep-chevron', text: '›' }),
    ]));
  }
  openSheet(body, { title: cleanRouteName(rt.name) || modeLabel(rt.mode) });
}

function ensureTiles() {
  const theme = currentTheme();
  // tiles-dark drives the CSS brightness lift (Carto dark_all is too murky
  // raw); tiles-light keeps the container background from flashing dark.
  const cv = document.getElementById('map-canvas');
  if (cv) { cv.classList.toggle('tiles-dark', theme === 'dark'); cv.classList.toggle('tiles-light', theme === 'light'); }
  if (basemapOk === null) {
    probeBasemap().then((ok) => { basemapOk = ok; if (map) ensureTiles(); });
    return;
  }
  if (!basemapOk) { showBasemapNote(cv); return; } // a clean canvas beats a watermark
  if (tileLayer && tileTheme === theme) return;
  if (tileLayer) tileLayer.remove();
  if (tileLabelsLayer) tileLabelsLayer.remove();
  tileTheme = theme;
  // updateWhenZooming:false — during a flyTo the default refetches/redraws
  // tiles at every intermediate zoom level, which is most of the "choppy zoom"
  // cost; deferring the refresh to the landing keeps the flight one smooth
  // scale. keepBuffer widens the retained ring so the zoom-out reveals cached
  // tiles instead of bg-colour gaps.
  tileLayer = window.L.tileLayer(TILE_URL[theme], {
    attribution: TILE_ATTR, maxZoom: MAX_ZOOM, subdomains: 'abcd',
    updateWhenZooming: false, keepBuffer: 4,
  }).addTo(map);
  // Carto's label tiles (text on transparent) ride ABOVE the marker pane
  // (600), like our own city labels — a pin must never hide a place name at
  // ANY zoom. Tap-through; below z13 they don't load at all and
  // city-labels.js owns the names.
  if (!map.getPane('tile-labels')) {
    map.createPane('tile-labels');
    map.getPane('tile-labels').style.zIndex = 610;
    map.getPane('tile-labels').style.pointerEvents = 'none';
  }
  tileLabelsLayer = window.L.tileLayer(TILE_LABELS_URL[theme], {
    maxZoom: MAX_ZOOM, minZoom: 13, subdomains: 'abcd', pane: 'tile-labels',
    updateWhenZooming: false, keepBuffer: 4,
  }).addTo(map);
}

function addLocateControl() {
  const L = window.L;
  const Locate = L.Control.extend({
    options: { position: 'topright' },
    onAdd() {
      const btn = L.DomUtil.create('button', 'map-locate-btn');
      btn.type = 'button';
      btn.setAttribute('aria-label', 'Center on my location');
      // M-3: crosshair, not the place-pin — a pin glyph means "a dropped
      // location" (it IS the pick pin + POI pin); centre-on-me is a crosshair
      // in every mainstream map. Explicit size attrs per the v0.35.1 lesson.
      btn.innerHTML = '<img src="/icons/locate-mango.svg" alt="" width="24" height="24">';
      L.DomEvent.disableClickPropagation(btn);
      L.DomEvent.on(btn, 'click', async () => {
        try {
          const pos = await locateHere();
          // 1.26.1 (Mango, 2026-11-28): outside the coverage area, say so and stay on the island —
          // the clamp would otherwise park the camera at its edge, out at sea.
          if (!window.L.latLngBounds(CLAMP_BOUNDS).contains([pos.lat, pos.lon])) {
            toast('You’re not in Sicily — showing the whole island', 'info');
            map.flyToBounds(SICILY_BOUNDS, { animate: motionOK(), padding: [12, 12], duration: 0.8 });
            return;
          }
          showYou(pos);
          map.setView([pos.lat, pos.lon], Math.max(map.getZoom(), NEAR_ZOOM));
        } catch {
          toast('Location unavailable — check the permission', 'warn');
        }
      });
      return btn;
    },
  });
  map.addControl(new Locate());
}

// One-finger zoom (Google Maps style): double-tap and, on the SECOND tap,
// drag down to zoom in / up to zoom out, anchored at the tap point. A plain
// double tap (no drag) still gets Leaflet's native +1 zoom. During the drag
// zoomSnap is lifted for a smooth ramp, then the zoom snaps back to a whole
// level on release so tiles render crisp at rest.
function initDoubleTapDragZoom() {
  const cont = map.getContainer();
  let lastTap = 0, lastX = 0, lastY = 0;
  let armed = false, active = false, startY = 0, startZoom = 0, anchor = null, prevSnap = 1;
  cont.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) { armed = false; active = false; return; }
    const t = e.touches[0], now = Date.now();
    if (now - lastTap < 300 && Math.abs(t.clientX - lastX) < 40 && Math.abs(t.clientY - lastY) < 40) {
      armed = true; startY = t.clientY; startZoom = map.getZoom();
      const r = cont.getBoundingClientRect();
      anchor = window.L.point(t.clientX - r.left, t.clientY - r.top);
    }
    lastTap = now; lastX = t.clientX; lastY = t.clientY;
  }, { passive: true });
  cont.addEventListener('touchmove', (e) => {
    if (!armed || e.touches.length !== 1) return;
    const dy = e.touches[0].clientY - startY;
    if (!active) {
      if (Math.abs(dy) < 8) return;           // still could be a plain double tap
      active = true;
      prevSnap = map.options.zoomSnap;
      map.options.zoomSnap = 0;               // fluid fractional zoom mid-gesture
      map.dragging.disable();
    }
    e.preventDefault();                        // no pan/scroll while zooming
    const z = Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), startZoom + dy / 100));
    map.setZoomAround(anchor, z, { animate: false });
  }, { passive: false });
  const end = () => {
    if (active) {
      map.options.zoomSnap = prevSnap;
      map.setZoom(Math.round(map.getZoom())); // crisp whole-level rest
      map.dragging.enable();
    }
    armed = false; active = false;
  };
  cont.addEventListener('touchend', end);
  cont.addEventListener('touchcancel', end);
}

async function initMap(pos) {
  const L = window.L;
  document.getElementById('map-canvas')?.setAttribute('aria-label', 'Map of stops');   // 1.22.1: the container had no name
  map = L.map('map-canvas', {
    zoomControl: false, attributionControl: true,
    minZoom: MIN_ZOOM, maxZoom: MAX_ZOOM, maxBounds: CLAMP_BOUNDS, maxBoundsViscosity: 0.9,
  });
  addLocateControl();
  initDoubleTapDragZoom();
  // Zoom sits top-right under the locate button — the bottom edge belongs to the
  // stop info-bar, which used to collide with a bottom-right zoom control (the ✕
  // ended up hidden behind the +/− buttons).
  L.control.zoom({ position: 'topright' }).addTo(map);
  ensureTiles();
  // 1.26.0 (Mango, 2026-11-28): the first open always frames the whole island. Jumping to the
  // last known position put a phone last seen in Chicago at the clamp's edge — open sea, zoomed in.
  // The locate button still flies to you; your dot shows if you're on the island.
  map.fitBounds(SICILY_BOUNDS, { padding: [12, 12] });
  if (pos && window.L.latLngBounds(CLAMP_BOUNDS).contains([pos.lat, pos.lon])) showYou(pos);
  let moveTimer = null;
  map.on('moveend', () => {
    clearTimeout(moveTimer);
    moveTimer = setTimeout(loadVisibleStops, 350);
  });
  map.on('click', clearHighlight); // tap the map background to drop a highlight
  buildControls();
  // Usage hint (bottom, above where the info-bar appears). Zoom-aware: at the
  // clustered/heat view there is nothing tappable yet, so it says what to do
  // ("zoom in"); at pin level it explains the tap. Retires after the first
  // successful stop tap.
  hintEl = el('div', { class: 'map-hint' });
  document.getElementById('map-canvas').appendChild(hintEl);
  updateHint();
  map.on('zoomend', updateHint);
  // M-4 follow lifecycle: watch runs only while the Map tab is front-most
  startYouWatch();
  document.querySelectorAll('.nav-btn').forEach((b) => b.addEventListener('click', () => {
    if (b.id === 'nav-map') startYouWatch(); else stopYouWatch();
  }));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopYouWatch();
    else if (document.getElementById('map-canvas') && document.getElementById('map-canvas').offsetParent) startYouWatch();
  });
  loadVisibleStops();
  // Own place labels below z13 (density + stability the raster tiles can't give).
  // Hub pins register as label obstacles (item 8): a city label must offset
  // around a hub disc, never paint across it.
  import('./city-labels.js').then((m) => {
    cityLabelsMod = m;
    m.setObstacleSource(() => [...hubMarkers.values()].map((mk) => {
      const ll = mk.getLatLng();
      return { lat: ll.lat, lon: ll.lng, r: 26 };
    }));
    return m.initCityLabels(map);
  }).catch(() => {});
}

function updateHint() {
  if (!hintEl || hintDismissed || !map) return;
  // M-5: a hint about tapping stops is noise over an active trace
  hintEl.style.display = highlightActive ? 'none' : '';
  if (highlightActive) return;
  hintEl.textContent = map.getZoom() < CLUSTER_ZOOM
    ? 'Zoom in to see stops'
    : 'Tap a stop for departures & routes';
}

// #2 filter chips + #4 place search, as a top-left in-map overlay.
const MAP_CHIPS = [
  { key: 'rail', label: 'Trains', icon: 'RAIL' },
  { key: 'city', label: 'City', icon: 'BUS' }, // matches the hub sheet's chip; icon carries "bus"
  { key: 'coach', label: 'Coaches', icon: 'COACH' },
  { key: 'hub', label: 'Hubs', icon: null }, // 🚉 glyph, matches the hub pin
];
function buildControls() {
  const canvas = document.getElementById('map-canvas');
  const mkChip = ({ key, label, icon }) => {
    // explicit width/height attrs: sizing must survive a stale-CSS/new-JS mix
    // mid-SW-update (natural-size PNGs rendered as giant mangoes once)
    const glyph = icon ? modeIcon(icon, 'mode-img mode-img-sm')
      : el('span', { class: 'chip-hub-glyph' }, [el('img', { src: '/icons/modes/train.png', alt: '', width: '12', height: '12' })]);
    const chip = el('button', {
      class: `map-chip${mapFilter[key] ? ' on' : ''}`, 'aria-pressed': String(!!mapFilter[key]),
      onclick: () => {
        const next = !mapFilter[key];
        if (!next && MAP_FILTER_KEYS.filter((k) => mapFilter[k]).length === 1) {
          toast('Keep at least one filter on', 'warn'); return;
        }
        mapFilter[key] = next;
        setPref('mapModes', mapFilter);
        chip.classList.toggle('on', next);
        chip.setAttribute('aria-pressed', String(next));
        applyFilter();
      },
    }, [glyph, el('span', { text: label })]);
    return chip;
  };
  // icon-only search keeps the whole bar to one line on a 390px phone
  const search = el('button', { class: 'map-chip map-search-btn', 'aria-label': 'Search a place', html: LENS_SVG, onclick: openMapSearch });
  // The bar sits ABOVE the map (normal flow), not overlaid on the tiles —
  // chips stop covering the viewport and wrap freely on narrow screens.
  const bar = el('div', { class: 'map-controls' }, [search, ...MAP_CHIPS.map(mkChip)]);
  canvas.parentNode.insertBefore(bar, canvas);
}

// #4 Place search — a sheet with a debounced geocode input; picking a result
// recenters the map there and loads its stops.
let mapSearchSeq = 0;
function openMapSearch() {
  const results = el('div', { class: 'map-search-results' });
  const input = el('input', {
    class: 'map-search-input', type: 'search', placeholder: 'Search a town, station or stop…',
    'aria-label': 'Search a town, station or stop',
    autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false',
  });
  const body = el('div', { class: 'map-search-body' }, [input, results]);
  // M-7: the sheet used to open BLANK — lead with the places the user actually
  // goes (Home's field-focus pattern): saved places, then recent destinations.
  // Tapping a row recentres the map there.
  const goTo = (lat, lon) => {
    closeSheet();
    clearHighlight();
    map.setView([lat, lon], Math.max(map.getZoom(), NEAR_ZOOM));
    loadVisibleStops();
  };
  const renderQuick = () => {
    results.innerHTML = '';
    const places = getPlacesSorted().filter((p) => isFinite(p.lat) && isFinite(p.lon));
    for (const p of places.slice(0, 5)) {
      results.appendChild(el('button', {
        class: 'suggest-row map-search-row', onclick: () => goTo(p.lat, p.lon),
      }, [
        el('span', { class: 'suggest-icon' }, [placeIcon(placeIconKey(p))]),
        el('span', { class: 'suggest-name', text: p.label || displayName(p.name) }),
        el('span', { class: 'suggest-area', text: p.home ? 'Home' : 'saved place' }),
      ]));
    }
    for (const d of recentDestinations(getRecents(), places)) {
      if (!isFinite(d.lat) || !isFinite(d.lon)) continue;
      results.appendChild(el('button', {
        class: 'suggest-row map-search-row', onclick: () => goTo(d.lat, d.lon),
      }, [
        el('span', { class: 'suggest-icon' }, [el('span', { class: 'mode-emoji', text: '🕘' })]),
        el('span', { class: 'suggest-name', lang: 'it', text: displayName(d.name) }),
        el('span', { class: 'suggest-area', text: 'recent' }),
      ]));
    }
  };
  renderQuick();
  openSheet(body, { title: 'Find a place' });
  setTimeout(() => input.focus(), 60);
  let timer = null;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 2) { renderQuick(); return; }
    timer = setTimeout(async () => {
      const seq = ++mapSearchSeq;
      try {
        const { data } = await api.geocode(q);
        if (seq !== mapSearchSeq) return;
        results.innerHTML = '';
        const rows = rankSuggestions((data || []).filter((r) => isFinite(r.lat) && isFinite(r.lon)), q, map ? { lat: map.getCenter().lat, lon: map.getCenter().lng } : null).slice(0, 8);
        if (!rows.length) { results.appendChild(el('div', { class: 'suggest-row suggest-dead muted', text: 'No match' })); return; }
        for (const r of rows) {
          // Same row anatomy as the Home suggestions: mode icon, name,
          // "what · where" context line, ★ to save.
          const { iconEl, kind } = classifySuggestion(r);
          const bits = [];
          if (kind) bits.push(kind);
          if (r.town && r.town !== 'Italia' && r.town.toLowerCase() !== r.name.toLowerCase()) bits.push(displayName(r.town));
          if (r.province && r.province !== r.town) bits.push(`prov. ${r.province}`);
          const go = () => {
            closeSheet();
            clearHighlight();
            map.setView([r.lat, r.lon], Math.max(map.getZoom(), NEAR_ZOOM));
            loadVisibleStops();
          };
          results.appendChild(el('div', { class: 'suggest-row map-search-row' }, [
            el('span', { class: 'suggest-icon' }, [iconEl]),
            el('button', { class: 'suggest-name row-hit', type: 'button', lang: 'it', text: displayName(r.name), onclick: go }),
            bits.length ? el('span', { class: 'suggest-area', text: bits.join(' · ') }) : null,
            (r.type === 'STOP' || r.type === 'COACH_STOP') ? suggestStar(r, kind)
              : (isFinite(r.lat) && isFinite(r.lon) ? placeStar(r) : null),
          ]));
        }
      } catch {
        if (seq !== mapSearchSeq) return;
        results.innerHTML = '';
        results.appendChild(el('div', { class: 'suggest-row suggest-dead muted', text: 'Search unavailable' }));
      }
    }, 300);
  });
}

// 1.18.8: the canvas ends 12px above the bottom nav wherever it starts. The
// CSS calc assumed one row of filter chips; at large text sizes the chips wrap
// and pushed the map (and its hint) under the nav, while at default size it
// left an empty band. CSS height stays as the pre-script fallback.
function fitMapHeight() {
  const c = document.getElementById('map-canvas');
  const nav = document.querySelector('.bottom-nav');
  if (!c || !nav || !c.offsetParent) return;
  // the hint sits above the attribution, which wraps at large text sizes
  const attr = c.querySelector('.leaflet-control-attribution');
  if (attr) c.style.setProperty('--attr-h', `${attr.offsetHeight}px`);
  const h =Math.max(340, Math.round(nav.getBoundingClientRect().top - c.getBoundingClientRect().top - 12));
  if (Math.abs(c.offsetHeight - h) > 1) {
    c.style.height = `${h}px`;
    if (map) map.invalidateSize();
  }
}
if (typeof window !== 'undefined') {
  let fitT = null;
  window.addEventListener('resize', () => { clearTimeout(fitT); fitT = setTimeout(fitMapHeight, 120); });
}

export async function renderMapTab() {
  const holder = document.getElementById('map-list');

  if (map) {
    // returning to the tab: fix the size (was display:none), match the theme
    requestAnimationFrame(() => { fitMapHeight(); map.invalidateSize(); });
    ensureTiles();
    const pos = getLastPos();
    if (pos) showYou(pos);
    startYouWatch();
    return;
  }

  holder.innerHTML = '';
  holder.appendChild(el('div', { id: 'map-canvas' }));

  try {
    await loadLeaflet();
  } catch {
    renderListFallback(holder);
    return;
  }

  let pos = getLastPos();
  if (!pos) {
    // only ask outright if the user already granted it (same rule as Home)
    try {
      const st = await navigator.permissions.query({ name: 'geolocation' });
      if (st.state === 'granted') pos = await locateHere().catch(() => null);
    } catch { /* permissions API unavailable — start on the island view */ }
  }
  initMap(pos);
  // the filter chips land above the canvas during init; size once they have
  requestAnimationFrame(() => requestAnimationFrame(fitMapHeight));
}

// Offline / script-blocked fallback: the pre-M6 nearest-stops list.
async function renderListFallback(holder) {
  holder.innerHTML = '';
  const pos = getLastPos();
  if (!pos) {
    holder.appendChild(el('div', { class: 'empty-state' }, [
      el('p', { text: 'Map unavailable and no location fix.' }),
      el('p', { class: 'muted', text: 'Check connectivity and reopen this tab.' }),
    ]));
    return;
  }
  try {
    const { data: stops } = await api.nearbyStops(pos.lat, pos.lon, 2500);
    for (const s of stops.slice(0, 25)) {
      holder.appendChild(el('button', {
        class: 'dep-row dep-row-btn',
        onclick: () => openStopSchedule({ name: s.name, stopId: s.stopId, lat: s.lat, lon: s.lon }),
      }, [
        el('span', { class: 'dep-mode' }, [modeIcon((s.modes || [])[0] || 'BUS')]),
        el('div', { class: 'dep-main' }, [el('span', { class: 'dep-route', lang: 'it', text: displayName(s.name) })]),
        el('span', { class: 'muted', text: `${s.dist} m` }),
        el('span', { class: 'dep-chevron', text: '›' }),
      ]));
    }
  } catch {
    holder.appendChild(el('div', { class: 'empty-state' }, [el('p', { text: 'Could not load stops.' })]));
  }
}
