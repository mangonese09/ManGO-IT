# ── TOWN GUARD (2026-11-26) ──
# A stop must sit near the town its name mentions. The geocoder breaks that in
# three repeatable ways the speed gate cannot see, because the timetable minutes
# still look possible:
#   - a bare town query returns the MUNICIPALITY centroid, not the town ("TRAPANI"
#     landed 21 km inland, with four Trapani stops on it);
#   - a junction or decorated name matches something else entirely ("Lentini bivio
#     s.s. 114/A 18" sat 32 km away near Siracusa);
#   - interpolation over a km column of zeros collapses a city's stops onto the
#     previous town (Palermo's Politeama on the Segesta temple, 50 km off).
# The reference is OpenStreetMap's place node for the town (data/osm-places.json).
# Only names whose town part IS a place name (abbreviations like "PALMA DI M." or
# "GAGLIANO C.TO" included) are judged; partial matches are reported, never moved.
import json, math, os, re, unicodedata

ROOT = os.path.dirname(__file__)
_P = json.load(open(os.path.join(ROOT, 'data', 'osm-places.json'), encoding='utf-8'))['places']
RADIUS_KM = {'city': 10, 'town': 4, 'village': 2.5, 'hamlet': 1.5, 'suburb': 2.5}
OUTSIDE_X = 4          # junctions, stations, industrial zones sit outside the built-up area
PARTICLES = {'DI', 'DEL', 'DELLA', 'DELLE', 'DEI', 'DEGLI', 'DE', 'D', 'LO', 'LA', 'IL'}
SAINTS = {'S': ('SAN', 'SANTA', 'SANTO', 'SANT'), 'SS': ('SANTISSIMA', 'SANTISSIMO', 'SANTI')}
CUT = re.compile(r"\b(BIVIO|BIV|BV|S\.?\s*S\.?\s*\d+|S\.?\s*P\.?\s*\d+|SS\s*\d+|SP\s*\d+|KM|STAZ|STAZIONE|F\.?\s*S\.?\s*S?\.?(?=\s|$)|FF\.?\s*SS|SVINCOLO|INCROCIO|ZONA\s+IND|Z\.?\s*I\.?(?=\s|$)|C\.?\s*DA|CONTRADA|LOC\.?|LOCALITA)\b.*$", re.I)
LEAD = re.compile(r"^\s*(BV\.?|BIVIO|BIV\.?|B\.)\s+", re.I)
SKIP = re.compile(r"\b(APT|AEROPORTO|AEREOPORTO|AIRPORT|AEROSTAZIONE|PORTO|MARITTIMA|IMBARCADERO|RIFUGIO)\b", re.I)
OUTSIDE = re.compile(r"\b(BIVIO|BIV|BV|S\.?S\.?|S\.?P\.?|SS|SP|KM|STAZ|STAZIONE|FS|FSS|F\.S\.|FF\.?SS|SVINCOLO|INCROCIO|ZONA IND|Z\.I\.|C\.DA|CONTRADA|LOC|LIDO|LIDI|STAB|PINETA|OUTLET|CENTRO COMMERCIALE)\b", re.I)


def _ascii(s):
    return unicodedata.normalize('NFKD', s).encode('ascii', 'ignore').decode().upper().replace('’', "'")


def tokens(s):
    """'PALMA DI M.' -> [('PALMA', ''), ('M', 'abbr')]; 'GAGLIANO C.TO' -> ..., ('C.TO', 'inner')."""
    s = _ascii(s).replace("'", ' ')
    s = re.sub(r'(?<=[A-Z])/(?=[A-Z])', '.', s)   # "C/MARE" = C...MARE, like "C.TO"
    out = []
    for raw in re.findall(r"[A-Z0-9]+(?:\.[A-Z0-9]+)*\.?", s):
        if raw.rstrip('.') in PARTICLES:
            continue
        if '.' in raw.rstrip('.'):
            out.append((raw.rstrip('.'), 'inner'))
        elif raw.endswith('.'):
            out.append((raw[:-1], 'abbr'))
        else:
            out.append((raw, ''))
    return out


def _tok_match(st, pt):
    s, kind = st
    if s == pt:
        return True
    if s in SAINTS and pt in SAINTS[s]:
        return True
    if kind == 'abbr' and len(s) >= 1 and pt.startswith(s):
        return True
    if kind == 'inner':
        head, tail = s.split('.')[0], s.split('.')[-1]
        return pt.startswith(head) and pt.endswith(tail) and len(pt) > len(head) + len(tail)
    return False


def full_match(stoks, ptoks):
    return len(stoks) == len(ptoks) and all(_tok_match(a, b) for a, b in zip(stoks, ptoks))


_IDX = []
for p in _P:
    for n in p['n']:
        t = [x for x, _k in tokens(n)]
        if t:
            _IDX.append((t, p))


def places_named(text, prefix=False):
    """Places whose name is exactly the text; with prefix=True also comuni whose name only
    starts with it, since sheets drop the qualifier ("TREMESTIERI" = Tremestieri Etneo,
    "VILLAFRANCA" = Villafranca Tirrena, "S. GIUSEPPE" = San Giuseppe Jato)."""
    st = tokens(text)
    if not st:
        return []
    exact = _uniq([p for t, p in _IDX if full_match(st, t)])
    if not prefix:
        return exact
    pre = [p for t, p in _IDX if len(t) > len(st) and p['t'] in ('city', 'town', 'village')
           and full_match(st, t[:len(st)])]
    return _uniq(exact + pre)


def _uniq(ps):
    seen, out = set(), []
    for p in ps:   # a place with two names ('Trapani', 'Tràpani') is indexed twice
        if id(p) not in seen:
            seen.add(id(p)); out.append(p)
    return out


def places_in(text):
    """Every place whose full name appears as a token run inside text (for the detail part)."""
    st = tokens(text)
    hits = []
    for t, p in _IDX:
        n = len(t)
        for i in range(len(st) - n + 1):
            if full_match(st[i:i + n], t):
                hits.append(p)
                break
    return _uniq(hits)


def hav_km(a_lat, a_lon, b_lat, b_lon):
    p = math.pi / 180
    return 2 * 6371 * math.asin(math.sqrt(math.sin((b_lat - a_lat) * p / 2) ** 2 +
                                          math.cos(a_lat * p) * math.cos(b_lat * p) * math.sin((b_lon - a_lon) * p / 2) ** 2))


def town_part(name, split_stop):
    town, detail = split_stop(name)
    lead = bool(LEAD.match(town))
    t = LEAD.sub('', town)
    cut = CUT.search(t)
    t = (t[:cut.start()] if cut else t).strip(' -,')
    if '(' in t:   # "PALMA DI M. (V. Giordano) .-": the bracket is the stop, whatever trails it
        t, extra = t.split('(', 1)
        detail = (extra.split(')')[0] + ' ' + detail).strip()
        t = t.strip(' -,')
    t = re.sub(r'\s*\.-?$', '', t) if t.endswith('.-') else t   # ".-" filler, not an abbreviation dot
    return t, detail, bool(cut) or lead


def judge(name, lat, lon, split_stop):
    """None when the name does not name a town on its own, else a verdict dict."""
    if SKIP.search(name):
        return None
    t, detail, junction = town_part(name, split_stop)
    if not t:
        return None
    named = places_named(t, prefix=True)
    if not named:
        # the town leads and the rest is the stop: "PALMA DI M. (V. Giordano) .-", "MORTELLE Stab.
        # Balneari", "VENTIMIGLIA a- p. Castello". Longest leading run of words that names a place.
        words = t.split()
        for k in range(len(words) - 1, 0, -1):
            head = ' '.join(words[:k])
            nxt = words[k]
            if (_ascii(words[0]).strip('.') in STREET_HEAD          # "Piazza Umberto I ..." is a street
                    or _ascii(words[k - 1]).strip('.') in PARTICLES   # "PALMA DI" | "M." - cut mid-name
                    or (nxt.endswith('.') and len(nxt) <= 5)):        # next word abbreviates the name
                continue
            # exact names only here: a short form of a longer comune ("S. TERESA" -> Santa Teresa di
            # Riva) is too loose when it is only the first words of a longer stop name
            if places_named(head):
                t, detail, named = head, (' '.join(words[k:]) + (' ' + detail if detail else '')).strip(' .-'), places_named(head)
                break
    if not named and detail and places_named(detail, prefix=True):
        # lot sheets write "TERMINAL BUS (LINGUAGLOSSA)", "PIAZZA CHIESA MADRE (PIEDIMONTE)": the
        # town is the bracket
        t, detail = detail, t
        named = places_named(t, prefix=True)
    if not named:
        return None
    outside = junction or bool(OUTSIDE.search(name))
    refs = [(p, hav_km(lat, lon, p['lat'], p['lon'])) for p in named]
    # a place named in the detail ("RAGUSA (MARINA DI RAGUSA)", "TRAPANI (FULGATORE)") also counts
    # (only places within 25 km of the named town: "S. Antonio" is a hamlet in every province)
    near_named = lambda p: any(hav_km(p['lat'], p['lon'], q['lat'], q['lon']) <= 25 for q in named)
    refs += [(p, hav_km(lat, lon, p['lat'], p['lon'])) for p in (places_in(detail) if detail else []) if near_named(p)]
    ok = [(p, d) for p, d in refs if d <= RADIUS_KM[p['t']] * (OUTSIDE_X if outside else 1)]
    best = min(refs, key=lambda x: x[1])
    # STRONG = safe to move without a human: far beyond any reading of "near", and the
    # name points at one comune (not a hamlet name shared across the island)
    exact = places_named(t)
    comuni = [p for p in exact if p['t'] in ('city', 'town', 'village')]
    if not comuni:
        # only the long form is a comune ("VENTIMIGLIA" = Ventimiglia di Sicilia)
        comuni = [p for p in named if p['t'] in ('city', 'town', 'village') and p not in exact]
        exact = exact + comuni
    lim = RADIUS_KM[best[0]['t']] * (OUTSIDE_X if outside else 1)
    unique = len(comuni) == 1 and len(exact) <= 2
    # the detail names a hamlet near that comune ("AUGUSTA (AGNONE)" = Agnone Bagni,
    # "CALTAGIRONE (BORGO VENTIMIGLIA)"): the stop is there, not in the centre, so a
    # human decides
    hint = bool(unique and detail and _detail_hint(detail, comuni[0]))
    strong = (not ok) and best[1] > max(3 * lim, 8) and unique and not hint
    near_exact = min(exact, key=lambda p: hav_km(lat, lon, p['lat'], p['lon'])) if exact else None
    return {'ok': bool(ok), 'strong': strong, 'unique': unique, 'hint': hint, 'town': t, 'detail': detail,
            'outside': outside, 'place': comuni[0] if unique else best[0], 'km': round(best[1], 1),
            'named': named, 'nearest': near_exact}


STREET_HEAD = {'VIA', 'VIALE', 'V', 'CORSO', 'C', 'PIAZZA', 'P', 'PIAZZALE', 'P.ZZA', 'P.ZA', 'P.LE', 'C.SO', 'V.LE', 'CASA',
               'FRAZ', 'FRAZIONE', 'LOC', 'LOCALITA', 'BORGATA', 'SCALA', 'PORTELLA', 'PONTE', 'CROCE', 'CASE', 'LARGO', 'STRADA', 'CONTRADA', 'C/DA',
               'LUNGOMARE', 'SALITA', 'VICOLO', 'BIVIO', 'BV', 'SVINCOLO', 'STAZIONE', 'TERMINAL', 'FERMATA'}
GENERIC = {'VIA', 'VIALE', 'CORSO', 'PIAZZA', 'PIAZZALE', 'LARGO', 'STRADA', 'STAZIONE', 'FERMATA', 'CAPOLINEA',
           'TERMINAL', 'CHIESA', 'MADRE', 'SCUOLA', 'OSPEDALE', 'MUNICIPIO', 'CENTRO', 'ROMA', 'UMBERTO', 'VITTORIO',
           'EMANUELE', 'GARIBALDI', 'NAZIONALE', 'REGINA', 'MARGHERITA', 'ITALIA', 'LIBERTA', 'MARCONI', 'MATTEOTTI',
           'DANTE', 'MAZZINI', 'CAVOUR', 'SAN', 'SANTA', 'SANTO', 'SANT', 'ANGOLO', 'BIVIO', 'PORTA', 'NUOVA', 'VECCHIA',
           'MARINA', 'BORGO', 'CASE', 'VILLA', 'COMUNALE', 'PROVINCIALE', 'STATALE', 'CIRCONVALLAZIONE'}


def _detail_hint(detail, comune):
    words = {w for w, _k in tokens(detail) if len(w) >= 4 and w not in GENERIC and not w.isdigit()}
    if not words:
        return False
    for t, p in _IDX:
        if p is comune or p['t'] not in ('village', 'hamlet', 'suburb'):
            continue
        if words & set(t) and hav_km(comune['lat'], comune['lon'], p['lat'], p['lon']) <= 25:
            return True
    return False
