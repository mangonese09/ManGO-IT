# ── STAGE 4: GEOCODE ──
# Stop names → coordinates. Nominatim (1.1s politeness delay, permanent cache),
# manual overrides win, and stops that won't geocode (road junctions, "BV. X")
# are interpolated between geocoded neighbours using the timetable's own KM
# column. Every resolution is tagged with its precision.
import json, os, re, time, math, urllib.request, urllib.parse
from statistics import median

from stopnorm import apply_renames
import townguard

ROOT = os.path.dirname(__file__)
ROUTES = os.path.join(ROOT, 'data', 'routes')
CACHE_F = os.path.join(ROOT, 'data', 'geocode-cache.json')
OVERRIDES_F = os.path.join(ROOT, 'geocode-overrides.json')

# Nominatim asks for an identifying UA; the contact address comes from the environment, not the repo
UA = 'ManGO-IT-gtfs-pipeline/0.1 (+https://it.mangonese.dev' + ('; ' + os.environ['MANGOIT_CONTACT'] if os.environ.get('MANGOIT_CONTACT') else '') + ')'
SICILY_VIEWBOX = '11.9,38.9,15.8,36.5'  # lon,lat,lon,lat
SICILY = dict(latMin=36.5, latMax=38.9, lonMin=11.9, lonMax=15.8)

cache = json.load(open(CACHE_F, encoding='utf-8')) if os.path.exists(CACHE_F) else {}
overrides = json.load(open(OVERRIDES_F, encoding='utf-8')) if os.path.exists(OVERRIDES_F) else {}
# main coach terminals by name pattern -> their OSM bus station (hub-pins.json, 2026-11-26)
_HUB_F = os.path.join(ROOT, 'hub-pins.json')
HUBS = [(re.compile(p, re.I), h) for h in (json.load(open(_HUB_F, encoding='utf-8'))['hubs'] if os.path.exists(_HUB_F) else [])
        for p in h['patterns']]


def nominatim(q):
    url = 'https://nominatim.openstreetmap.org/search?' + urllib.parse.urlencode({
        'q': q, 'format': 'json', 'limit': 1, 'countrycodes': 'it',
        'viewbox': SICILY_VIEWBOX, 'bounded': 1,
    })
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    time.sleep(1.1)
    try:
        rows = json.loads(urllib.request.urlopen(req, timeout=30).read())
        if rows:
            lat, lon = float(rows[0]['lat']), float(rows[0]['lon'])
            if SICILY['latMin'] <= lat <= SICILY['latMax'] and SICILY['lonMin'] <= lon <= SICILY['lonMax']:
                return lat, lon, rows[0].get('type', '')
    except Exception as e:
        print('  nominatim error:', e)
    return None


def split_stop(name):
    """'SIRACUSA p. (C.so Umberto/…)' → town + detail."""
    n = re.sub(r'\s+[ap]\.\s*$', '', name.strip())
    m = re.match(r'^(.*?)\s*\((.+?)\)\s*$', n)
    if m: return m.group(1).strip(), m.group(2).strip()
    m = re.match(r'^([A-Z\'\. ]{3,}?)\s+((?:via|viale|corso|c\.so|piazza|p\.zza|largo|contrada|ss)\b.*)$', n, re.I)
    if m: return m.group(1).strip(), m.group(2).strip()
    return n, ''


# Sheet spellings that differ from OSM's
SPELLFIX = {
    'CAPOPASSERO': 'CAPO PASSERO',
}


def geocode_name(name):
    for bad, good in SPELLFIX.items():
        name = re.sub(bad, good, name, flags=re.I)
    # RG-province AST sheets decorate termini: 'MODICA (p.za Borsellino)- Capolinea',
    # '0 MODICA (ZONA 167) CAPOLINEA\FERMATA'. Nominatim chokes on the suffix and
    # the miss was cached, silently dropping the terminus from every trip
    # (matrix regression: Modica→Catania NONE despite 44 emitted trips).
    name = re.sub(r'\s*-?\s*Capolinea(\\Fermata)?( di (Partenza|Arrivo))?\s*$', '', name, flags=re.I)
    name = re.sub(r'^\s*\d{1,2}\s+(?=\S)', '', name)
    key = re.sub(r'\s+', ' ', name.upper().strip())
    if key in overrides:
        o = overrides[key]
        if o.get('interpolate'):
            # explicit "no pin exists": force km/index interpolation between
            # geocoded neighbours (localities Nominatim doesn't know, e.g.
            # FALLICA on the Tumino S. Croce Camerina sheets)
            return None
        # pinned: a hand-placed stop km vetting may never drop (2026-11-26)
        return {'lat': o['lat'], 'lon': o['lon'], 'precision': 'override', 'pinned': True}
    for rx, hub in HUBS:
        if rx.search(key):
            return {'lat': hub['lat'], 'lon': hub['lon'], 'precision': 'override', 'pinned': True}
    if key in cache:
        return cache[key]
    town, detail = split_stop(name)
    town_q = re.sub(r'\bBV\.?\b|\bBIVIO\b', '', town, flags=re.I).strip()
    result = None
    if detail and not re.match(r'^ss\s*\d', detail, re.I):
        # "Via Libertà n. 106 - ang. Viale Lazio" finds nothing; "Via Libertà 106" does. The
        # simplified street goes first, the sheet's full wording second (lot sheets, 2026-11-25).
        short = re.split(r'\s+-\s+|\s+ang\.?\s+|/', re.sub(r'\bn\.\s*', '', detail, flags=re.I))[0].strip(' ,')
        for q in dict.fromkeys([short, detail]):
            if not q:
                continue
            hit = nominatim(f'{q}, {town_q}, Sicilia')
            if hit:
                result = {'lat': hit[0], 'lon': hit[1], 'precision': 'street'}
                break
    if not result and town_q:
        hit = nominatim(f'{town_q}, Sicilia')
        if hit: result = {'lat': hit[0], 'lon': hit[1], 'precision': 'town'}
    cache[key] = result  # cache misses too (None) so we don't re-ask
    return result


def km_of(kms):
    for k in kms or []:
        try: return float(k.replace(',', '.'))
        except ValueError: pass
    return None


def sanitize_kms(kms):
    """A lot sheet's km column must run one way along the route. Rows that step back (lot1-371-p2:
    0, 14.7, 19.2, 25.2, 0, 0, 0, 0, 103 - Palermo's rows printed 0) are unknown, not 'km 0': read
    literally, vetting dropped the street geocodes and interpolation stacked Palermo on Segesta."""
    if not kms:
        return kms
    vals = [k for k in kms if k is not None]
    if len(vals) < 2:
        return kms
    up = vals[-1] >= vals[0]
    out, best = [], None
    for k in kms:
        if k is None:
            out.append(None)
        elif best is None or (k >= best if up else k <= best):
            out.append(k); best = k
        else:
            out.append(None)
    return out


def rep_minutes(d):
    """Representative elapsed minutes per stop index, median across the
    direction's trips. Used as interpolation weight when the sheet has no KM
    column: index-even spacing puts same-minute clustered stops kilometres
    apart and fabricates speed-gate violations (Cuffaro SS189 bivios); the
    operator's own timings place them honestly."""
    per_idx = {}
    for t in d.get('trips', []):
        base, seen = None, []
        for s in t.get('stops', []):
            m = re.split(r'[.:]', s.get('arr') or '')
            if len(m) < 2 or not m[0].isdigit() or not m[1].isdigit():
                continue
            v = int(m[0]) * 60 + int(m[1])
            if base is None:
                base = v
            v -= base
            if v < 0:
                v += 1440
            seen.append((s['idx'], v))
        if not seen:
            continue
        if t.get('reverse'):
            # a return run visits the stop list backwards: mirror its elapsed
            # times so idx 0 is always the route origin, or medians mixing
            # both directions collapse to a constant and lose the proportions
            total = max(v for _i, v in seen)
            seen = [(i, total - v) for i, v in seen]
        for i, v in seen:
            per_idx.setdefault(i, []).append(v)
    out = [median(per_idx[i]) if i in per_idx else None for i in range(len(d['stops']))]
    known = [v for v in out if v is not None]
    if all(a <= b for a, b in zip(known, known[1:])):
        return out
    # 2026-11-26: medians that step back mean the runs start at different stops (lot2-151 Enna -
    # Catania - Taormina: Agira "40", Regalbuto "0"), and elapsed-from-first-stop no longer lines
    # up. Rebuild from each run's stop-to-stop minutes instead, median per step, then accumulate.
    return _rep_minutes_by_step(d)


def _rep_minutes_by_step(d):
    n = len(d['stops'])
    steps = {}
    for t in d.get('trips', []):
        seen = []
        for s in t.get('stops', []):
            m = re.split(r'[.:]', s.get('arr') or '')
            if len(m) < 2 or not m[0].isdigit() or not m[1].isdigit():
                continue
            seen.append((s['idx'], int(m[0]) * 60 + int(m[1])))
        seen.sort()
        for (i1, t1), (i2, t2) in zip(seen, seen[1:]):
            if i2 == i1:
                continue
            dur = abs(t2 - t1)
            if dur > 720:
                dur = 1440 - dur   # across midnight
            per = dur / (i2 - i1)
            for k in range(i1, i2):
                steps.setdefault(k, []).append((i2 - i1, per))
    # a run that times both ends of a step beats one that skips across it and spreads its minutes
    med = {k: median([p for span, p in v if span == min(sp for sp, _ in v)]) for k, v in steps.items()}
    if not med:
        return [None] * n
    fill = sum(med.values()) / len(med)
    out, acc = [0.0], 0.0
    for k in range(n - 1):
        acc += med.get(k, fill)
        out.append(acc)
    return out


def interpolate(missing_idx, coords, kms, mins=None):
    """Linear interpolation between nearest geocoded neighbours by km,
    falling back to elapsed-time proportion, then index spacing."""
    before = next((i for i in range(missing_idx - 1, -1, -1) if coords[i]), None)
    after = next((i for i in range(missing_idx + 1, len(coords)) if coords[i]), None)
    if before is None or after is None: return None
    k0, k1, km = kms[before], kms[after], kms[missing_idx]
    m0 = mins[before] if mins else None
    m1 = mins[after] if mins else None
    mm = mins[missing_idx] if mins else None
    if None not in (k0, k1, km) and k1 != k0:
        f = (km - k0) / (k1 - k0)
    elif None not in (m0, m1, mm) and m1 != m0:
        f = (mm - m0) / (m1 - m0)
    else:
        f = (missing_idx - before) / (after - before)
    f = min(1, max(0, f))
    a, b = coords[before], coords[after]
    return {'lat': a['lat'] + (b['lat'] - a['lat']) * f,
            'lon': a['lon'] + (b['lon'] - a['lon']) * f,
            'precision': 'interpolated'}


def hav_km(a, b):
    import math
    la1, lo1, la2, lo2 = map(math.radians, (a['lat'], a['lon'], b['lat'], b['lon']))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 2 * 6371 * math.asin(math.sqrt(h))


def town_fallback(name):
    """A stop vetting dropped and nothing could interpolate: its geocode, unless that is a street
    match far from its own town, in which case the town centre is nearer the truth."""
    g = geocode_name(name)
    if g and g.get('precision') == 'street':
        centre = geocode_name(split_stop(name)[0])
        if centre and hav_km(g, centre) > 8:
            return dict(centre, precision='town')
    return g


def km_vet(names, coords, kms, mins=None):
    """Lot sheets (lots_parse.py) give km per stop, or at least exact times, which beat a weak
    geocode. Each pair of neighbouring placed stops must be reachable: within 1.4 x the km
    difference + 3 km, or (no km) 110 km/h over the timetable minutes + 2 km. While a pair breaks
    that, the less trustworthy stop of the worst pair is dropped so interpolation places it."""
    out = list(coords)
    for i, (n, c) in enumerate(zip(names, out)):
        if c and c.get('precision') == 'town' and split_stop(n)[1] and kms[i] is not None:
            out[i] = None
        elif c and c.get('precision') == 'street':
            # "PALERMO (Via Roma n. 265)" matched another town's Via Roma, 55 km off
            centre = geocode_name(split_stop(n)[0])
            if centre and hav_km(c, centre) > 8:
                out[i] = None  # interpolated by km; town_fallback() if nothing to interpolate from
    rank ={'override': 3, 'street': 2, 'interpolated': 1, 'town': 0}

    def limit(i, j):
        if kms[i] is not None and kms[j] is not None:
            return abs(kms[i] - kms[j]) * 1.4 + 3
        if mins and mins[i] is not None and mins[j] is not None:
            return abs(mins[j] - mins[i]) / 60 * 110 + 2
        return None

    def breaks(i, j):
        lim = limit(i, j)
        return lim is not None and hav_km(out[i], out[j]) > lim

    for _ in range(len(out)):
        placed = [i for i, c in enumerate(out) if c]
        if len(placed) <= 2:
            break
        worst = None
        for i, j in zip(placed, placed[1:]):
            lim = limit(i, j)
            if lim is None:
                continue
            over = hav_km(out[i], out[j]) - lim
            if out[i].get('pinned') and out[j].get('pinned'):
                continue  # two hand pins: the sheet's minutes are what is wrong
            if over > 0 and (worst is None or over > worst[0]):
                worst = (over, i, j)
        if not worst:
            break
        _, i, j = worst
        ri, rj = rank.get(out[i].get('precision'), 0), rank.get(out[j].get('precision'), 0)
        # 2026-11-26: a pin never loses. lot2-140's representative minutes run backwards (trips start
        # at different stops), which made Noto -> Pachino look 8 minutes long and dropped the Pachino pin
        if out[i].get('pinned') or out[j].get('pinned'):
            out[j if out[i].get('pinned') else i] = None
        elif ri != rj:
            out[i if ri < rj else j] = None
        else:  # same trust: drop the one that also disagrees with its other neighbour
            p = placed.index(i)
            before = placed[p - 1] if p > 0 else None
            out[i if before is not None and breaks(before, i) else j] = None
    return out


def nominatim_near(q, lat, lon, half=0.06):
    """Street search boxed around a town node (~6 km): the town guard's way to place
    'P.zza Politeama' in Palermo rather than wherever else a Politeama exists."""
    key = f'NEAR|{q.upper()}|{lat:.2f}|{lon:.2f}'
    if key in cache:
        return cache[key]
    url = 'https://nominatim.openstreetmap.org/search?' + urllib.parse.urlencode({
        'q': q, 'format': 'json', 'limit': 1, 'countrycodes': 'it', 'bounded': 1,
        'viewbox': f'{lon - half},{lat + half},{lon + half},{lat - half}'})
    time.sleep(1.1)
    hit = None
    try:
        rows = json.loads(urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': UA}), timeout=30).read())
        if rows:
            hit = [float(rows[0]['lat']), float(rows[0]['lon'])]
    except Exception as e:
        print('  nominatim error:', e)
        return None   # not cached: a network blip must not become a permanent miss
    cache[key] = hit
    return hit


STREET_WORD = re.compile(r'\b(via|viale|v\.le|corso|c\.so|piazza|p\.zza|p\.za|p\.le|piazzale|largo|lungomare)\b|^\s*[vc]\.\s*\w', re.I)
STATION_WORD = re.compile(r'\b(f\.?\s*s\.?\s*s?\.?|ff\.?\s*ss\.?|staz(ione)?\.?|terminal|autostazione|capolinea|municipio|centro|ospedale|ospedali|presidio|stadio|universit[aà]|scuola|scuole|liceo|istituto|cimitero|chiesa|duomo|cattedrale|santuario|municipio|comune|piazza|porto)\b', re.I)
EXPAND = [(r'\bp\.\s*zza\b|\bp\.za\b', 'Piazza'), (r'\bp\.le\b', 'Piazzale'), (r'\bc\.so\b', 'Corso'), (r'\bv\.le\b', 'Viale')]


def street_queries(detail):
    d = re.sub(r'\b(fermata|capolinea|capoliea)\b.*$', '', detail.strip('() .-'), flags=re.I)
    d = re.sub(r'^v\.\s*', 'Via ', d, flags=re.I)
    d = re.sub(r'^c\.\s*(?!so\b)', 'Corso ', d, flags=re.I)   # "C. Roma" = Corso Roma
    d = re.sub(r'\bn\.\s*', '', d, flags=re.I)
    short = re.split(r'\s*-\s*|\s+ang\.?\s+|/', d)[0].strip(' ,')
    m = STREET_WORD.search(short)
    qs = [short[m.start():] if m else None, short]
    out = []
    for q in qs:
        if not q:
            continue
        for a, b in EXPAND:
            q = re.sub(a, b, q, flags=re.I)
        q = q.strip(' ,.-')
        if len(q) >= 4 and q not in out:
            out.append(q)
    return out


GUARD_LOG = []


def guard_ok(name, c):
    j = townguard.judge(name, c['lat'], c['lon'], split_stop)
    return j is None or j['ok']


def _detour(x, prev, nxt):
    """Extra km a bus would drive to visit x between its neighbours."""
    nb = [n for n in (prev, nxt) if n]
    if not nb:
        return 0
    if len(nb) == 1:
        return hav_km(x, nb[0])
    return hav_km(prev, x) + hav_km(x, nxt) - hav_km(prev, nxt)


def _fits(new, old, prev, nxt):
    """prev/nxt: (coord, minutes apart or None). With the timetable's minutes the new place must be
    reachable from each trusted neighbour (100 km/h + 3 km); without them it must not add detour."""
    timed = [(nb, m) for nb, m in (x for x in (prev, nxt) if x) if nb and m is not None]
    if timed:
        return all(hav_km(new, nb) <= m / 60 * 100 + 3 for nb, m in timed)
    p, n = (prev or (None, None))[0], (nxt or (None, None))[0]
    return _detour(new, p, n) <= _detour(old, p, n) + 2


def guard_fix(name, c, prev=None, nxt=None):
    """Town guard (townguard.py): the coordinate to keep for this stop. A move is taken only when
    it also fits the route: the bus must not detour further to reach the new place than the old."""
    if not c:
        return c
    j = townguard.judge(name, c['lat'], c['lon'], split_stop)
    if j is None:
        return c
    entry = {'name': name, 'precision': c.get('precision'), 'from': [round(c['lat'], 5), round(c['lon'], 5)],
             'town': j['place']['n'][0], 'km': j['km']}
    pinned = c.get('pinned') or c.get('precision') == 'override'
    near = j['nearest']
    # R1: a bare town geocode is the municipality's centroid; the town is its place node
    r1 = (not pinned and c.get('precision') == 'town' and near and near['t'] in ('city', 'town', 'village')
          and not j['hint'] and not j['outside']
          and townguard.hav_km(c['lat'], c['lon'], near['lat'], near['lon']) > 0.5)
    # R2: outside the named town by more than its radius, and the name points at one comune.
    # A street match is the geocoder finding the sheet's own words, often a beach, campsite or
    # contrada outside town ("TERRASINI (Città del Mare)"): moved only when clearly elsewhere.
    lim0 = townguard.RADIUS_KM[j['place']['t']] * (townguard.OUTSIDE_X if j['outside'] else 1)
    r2 = (not pinned and not j['ok'] and j['unique'] and not j['hint']
          and (c.get('precision') != 'street' or j['km'] > max(2 * lim0, 6)))
    if not (r1 or r2):
        if not j['ok']:
            GUARD_LOG.append(dict(entry, action='review (hand pin)' if pinned else 'review'))
        return c
    node = near if r1 else j['place']
    lim = townguard.RADIUS_KM[node['t']]
    new = None
    for q in [q for q in (street_queries(j['detail']) if j['detail'] else []) if STREET_WORD.search(q) or len(q.split()) >= 2]:
        hit = nominatim_near(f"{q}, {j['town']}", node['lat'], node['lon'])
        if hit and townguard.hav_km(hit[0], hit[1], node['lat'], node['lon']) <= lim:
            new = {'lat': hit[0], 'lon': hit[1], 'precision': 'street'}
            break
    if not new:
        # a detail that is neither a street nor a station names a district OSM has no place node
        # for ("MARSALA (Matarocco)", "ACIREALE (SCIFAZZO)"): the town centre is not it either
        if j['detail'] and not STREET_WORD.search(j['detail']) and not STATION_WORD.search(j['detail']):
            GUARD_LOG.append(dict(entry, action='review (names a district; needs a pin)'))
            return c
        new = {'lat': node['lat'], 'lon': node['lon'], 'precision': 'town'}
    if not _fits(new, c, prev, nxt):
        GUARD_LOG.append(dict(entry, action='review (the move would not fit the route)'))
        return c
    GUARD_LOG.append(dict(entry, action=('R1 town node' if r1 else 'R2 outside its town') +
                          (' -> street' if new['precision'] == 'street' else ' -> town node'),
                          to=[round(new['lat'], 5), round(new['lon'], 5)],
                          moved_km=round(townguard.hav_km(c['lat'], c['lon'], new['lat'], new['lon']), 1)))
    return new


def guard_pass(names, coords, mins, which):
    """Run guard_fix over the stops `which` selects. Route-fit neighbours are only stops that are
    themselves trustworthy (not interpolated, inside their own named town), or a whole run of wrong
    stops vouches for itself (Palermo's lot stops all sat on Segesta, 2026-11-26)."""
    coords = list(coords)
    trusted = [bool(c) and c.get('precision') != 'interpolated' and guard_ok(n, c) for n, c in zip(names, coords)]
    for i, (n, c) in enumerate(zip(names, coords)):
        if not which(c):
            continue
        kp = next((k for k in range(i - 1, -1, -1) if trusted[k]), None)
        kn = next((k for k in range(i + 1, len(coords)) if trusted[k]), None)
        gap = lambda k: abs(mins[i] - mins[k]) if k is not None and mins[i] is not None and mins[k] is not None else None
        c2 = guard_fix(n, c, (coords[kp], gap(kp)) if kp is not None else None,
                       (coords[kn], gap(kn)) if kn is not None else None)
        if c2 is not c:
            coords[i], trusted[i] = c2, True
    return coords


def write_guard_report(final):
    # one line per stop, as it finally stands (a name on several routes is judged once per route)
    K = lambda n: re.sub(r'\s+', ' ', n.upper().strip())
    def stands(e):
        f = final.get(K(e['name'])) or {}
        pos = e.get('to') or e['from']
        return abs(f.get('lat', 0) - pos[0]) < 1e-4 and abs(f.get('lon', 0) - pos[1]) < 1e-4
    moved = [e for e in GUARD_LOG if 'to' in e and stands(e)]
    review = [e for e in GUARD_LOG if 'to' not in e and stands(e)]
    seen = set()
    with open(os.path.join(ROOT, 'data', 'reports', 'townguard.md'), 'w', encoding='utf-8') as fh:
        fh.write('# Town guard report\n\nGenerated by geocode.py (townguard.py). A stop must sit near the town its name '
                 'mentions (OSM place nodes, data/osm-places.json).\n\n')
        fh.write(f'## Moved ({len(moved)})\n\n| stop | was | km off | now | moved km | how |\n|---|---|---|---|---|---|\n')
        for e in sorted(moved, key=lambda e: -e['km']):
            if e['name'] in seen: continue
            seen.add(e['name'])
            fh.write(f"| {e['name']} | {e['precision']} | {e['km']} from {e['town']} | {e['to'][0]}, {e['to'][1]} | {e['moved_km']} | {e['action']} |\n")
        fh.write(f'\n## For review ({len(review)}): outside the named town, not moved automatically\n\n| stop | placement | km from | coords | why not moved |\n|---|---|---|---|---|\n')
        for e in sorted(review, key=lambda e: -e['km']):
            if e['name'] in seen: continue
            seen.add(e['name'])
            fh.write(f"| {e['name']} | {e['precision']} | {e['km']} from {e['town']} | {e['from'][0]}, {e['from'][1]} | {e['action']} |\n")
    print(f'town guard: {len({e["name"] for e in moved})} stops moved, {len({e["name"] for e in review})} for review -> data/reports/townguard.md')


def main():
    stops_out = {}
    # Stops are shared by name across routes and the first placement wins. The older routes go
    # first so a lot sheet's vetting can never move a stop they already use ("MASCALI").
    files = sorted(os.listdir(ROUTES), key=lambda f: (f.startswith('lot'), f))
    # routes the lot sheets replaced (dedupe_lots.py) are not emitted, so they place no stops
    sup_path = os.path.join(ROOT, 'data', 'lots-superseded.json')
    superseded = json.load(open(sup_path, encoding='utf-8')) if os.path.exists(sup_path) else {}
    for f in files:
        route = apply_renames(json.load(open(os.path.join(ROUTES, f), encoding='utf-8')))
        if route.get('route_id') in superseded:
            continue
        if route.get('coords') == 'external':
            continue  # SAIS et al.: exact coords ship in data/sais-stop-coords.json
        for d in route['directions']:
            names = d['stops']
            # lot sheets (lots_parse.py) carry km per stop; the others don't, and
            kms = sanitize_kms(d.get('kms')) or [None] * len(names)
            # where km is missing interpolate() falls back to
            # elapsed-time proportion from the trips, then index spacing
            mins = rep_minutes(d)
            coords = []
            for n in names:
                g = geocode_name(n)
                coords.append(g)
            if d.get('kms'):
                # a stop another route already placed keeps that place, and is trusted
                keyed = [re.sub(r'\s+', ' ', n.upper().strip()) for n in names]
                coords = [dict(stops_out[k], precision='override') if stops_out.get(k) else c for k, c in zip(keyed, coords)]
                coords = km_vet(names, coords, kms, mins)
            # town guard, pass 1: before interpolation, so in-between stops hang off corrected anchors
            coords = guard_pass(names, coords, mins, lambda c: c is not None)
            for i, (n, c) in enumerate(zip(names, coords)):
                if c is None:
                    coords[i] = interpolate(i, coords, kms, mins)
            if d.get('kms'):
                # a stop km vetting dropped and nothing could interpolate keeps its geocode
                coords = [c if c is not None else town_fallback(n) for n, c in zip(names, coords)]
            # pass 2: the stops interpolation (or the town fallback) just placed
            coords = guard_pass(names, coords, mins, lambda c: c is not None and c.get('precision') in ('interpolated', 'town'))
            for i, (n, c) in enumerate(zip(names, coords)):
                key = re.sub(r'\s+', ' ', n.upper().strip())
                if key not in stops_out or (c and stops_out[key] is None):
                    stops_out[key] = {k: v for k, v in c.items() if k != 'pinned'} if c else c
        json.dump(cache, open(CACHE_F, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    json.dump(cache, open(CACHE_F, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    write_guard_report(stops_out)
    resolved = {k: v for k, v in stops_out.items() if v}
    missing = [k for k, v in stops_out.items() if not v]
    json.dump(resolved, open(os.path.join(ROOT, 'data', 'stop-coords.json'), 'w', encoding='utf-8'),
              ensure_ascii=False, indent=1)
    print(f'geocoded {len(resolved)}/{len(stops_out)} stops')
    by_prec = {}
    for v in resolved.values(): by_prec[v['precision']] = by_prec.get(v['precision'], 0) + 1
    print('precision:', by_prec)
    if missing:
        print('MISSING (need overrides):')
        for k in missing: print('  ', k)


if __name__ == '__main__':
    main()
