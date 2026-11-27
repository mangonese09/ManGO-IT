# Sicily transit data — working reference

What ManGO:IT knows about where Sicily's buses, coaches and trains stop, where each
dataset comes from, how each one goes wrong, and how the pipeline checks it. Written
2026-11-26 after the stop-location review (commits 09d2a92, a136521, 7667e5a). Update it
whenever a new failure class is found.

## 1. Who runs what, and where the data comes from

| Network | Operators | Source | Stop positions |
|---|---|---|---|
| Intercity coaches | AST, Interbus / Etna Trasporti, SAIS Autolinee, SAIS Trasporti, Cuffaro, Lumia, Segesta, Camilleri Argento & Lattuca, Prestia e Comandè, Buda, Magistro, Russo, Zuccalà and ~30 more | Our own feed `sicily-coaches.gtfs.zip`, built by `pipeline/` from the Region's timetable PDFs (Wayback-archived portal sheets), the 2026 regional contract **Lot 1** (west) and **Lot 2** (east) sheets, SAIS Autolinee's open API, SAIS Trasporti's OD search, Prestia's own PDFs | SAIS Autolinee: the operator's exact coordinates (`data/sais-stop-coords.json`). Everyone else: geocoded from the sheet's stop names (see §3) |
| Circumetnea + Catania metro + FCE buses | Ferrovia Circumetnea (FCE) | FCE's own GTFS, normalized by `normalize_fce.py` and mirrored at `it.mangonese.dev/gtfs/fce.gtfs.zip` for Transitous | Operator's |
| Trains | Trenitalia (Regionale, Intercity, night trains) | Trenitalia GTFS via Transitous; live status from ViaggiaTreno | Trenitalia's |
| City buses | AMAT Palermo (bus + tram), AMTS Catania, ATM Messina, TUA Agrigento (ours) and smaller urban networks | Operators' GTFS via Transitous | Operator's |

Transitous now carries our coach feed (`it-Sicilia-intercity-coaches`, 2,036 stops seen
2026-11-26) and the FCE mirror. A fix shipped here reaches Transitous on its next import.

## 2. Accuracy as measured (2026-11-26)

Distance from each stop to the nearest OpenStreetMap bus stop / station (OSM rural
coverage is thin, so read the SAIS row as the ceiling: even exact operator points are
>1 km from a mapped stop 13% of the time).

| Dataset | ≤30–50 m | >300–400 m | Notes |
|---|---|---|---|
| AMTS Catania | 94% | 1% | excellent |
| ATM Messina | 90% | 5% | excellent |
| AMAT Palermo bus | 69% | 10% | good; tram stops sit on the tram line, not on bus stops |
| Trenitalia stations | 51% ≤100 m | 11% | 13 Sicilian stations 300–1,300 m off (see §6) |
| SAIS Autolinee (ours, exact) | 68% ≤50 m | 19% | operator coordinates — the best coach data |
| Coach stops placed by street address | 22% ≤50 m | ~47% | usually right within a few hundred metres |
| Coach stops placed at a town centre | 8% ≤50 m | ~60% | show at the middle of the town |
| Coach stops interpolated between neighbours | 1% ≤50 m | ~85% | weakest; junctions and rural stops |

Wrong-town stops in the app (name points at one comune, pin clearly outside it): 29 → 15
after this review; the 15 left are name clashes or genuinely out-of-town stops (§5).

## 3. How the sheets write stop names (and how the geocoder trips on them)

- **Town first, stop in brackets** (Lot 1, most portal sheets): `CALATAFIMI (P.zza Duca
  degli Abbruzzi)`, `TRAPANI (FULGATORE)` — the bracket can be a street, a landmark or a
  hamlet of that comune.
- **Stop first, town in brackets** (Lot 2): `TERMINAL BUS (LINGUAGLOSSA)`,
  `PIAZZA DELLA REPUBBLICA (CATANIA)`, `VIA TARANTO (PACHINO)`. Read literally, the
  geocoder searched for a town called "TERMINAL BUS" and put Linguaglossa in Siracusa,
  Catania's Piazza della Repubblica 221 km off. The town guard reads the bracket as the
  town when the front is not a place.
- **Abbreviations**: `PALMA DI M.` (Montechiaro), `GAGLIANO C.TO` (Castelferrato),
  `C/mare` (Castellammare), `S.` (San/Santa/Santo/Sant'), `BUSETO PALIZZ.`, `LERC. FRIDDI`,
  `SAN MAURO/DE` (San Mauro Castelverde), `Sant'Agata di M.llo`, `T. VIGLIATORE`,
  `C.bello di Licata`. Street words: `V.` Via, `C.` / `C.so` Corso, `P.zza` / `P.za` /
  `p.` Piazza, `P.le` Piazzale, `V.le` Viale.
- **Junctions and roads**: `BV.` / `Bivio` / `Biv.` (junction outside town), `S.S. 115`
  (strada statale), `S.P. 32` (provinciale), `Sv. A/18` / `Svincolo` (motorway exit),
  `C/da` (contrada, rural district), `Z.I.` (industrial zone). These are legitimately
  outside the built-up area.
- **Stations**: `F.S.`, `FS`, `FSS`, `FF.SS.` (state railway station), `Staz. FCE`.
- **Arrival / departure suffixes**: `a.` / `p.` (arrivo / partenza) on the same stop,
  `A.` / `P.` on Lot 2 rows.
- **Filler and damage**: trailing `.-`, `Capolinea` / `CAPOLIEA 0,076`, `Fermata 4`, km
  numbers fused into names (`Milazzo Milazzo 42`, `Villafranca A/20 18`), doubled phrases
  (`S.SALVATORE DI FIT. SAN SALVATORE DI FIT.`), typos (`MATEOTI`, `CATENANUVA`,
  `SALAVATORE`).
- **Lot sheets' km column** can step backwards (Palermo's rows printed 0 after 25.2 km) —
  `sanitize_kms()` treats those rows as unknown.
- **Runs that start at different stops** make "minutes since the first stop" meaningless
  (lot2-151) — `rep_minutes()` rebuilds from stop-to-stop minutes when the medians step back.

## 4. Name traps (homonyms and near-homonyms)

- **Villafranca Tirrena** (Messina, A20 exit) vs **Villafranca Sicula** (Agrigento).
- **San Mauro** (hamlet near Capo d'Orlando) vs **San Mauro Castelverde** (Madonie) —
  the hamlet won the geocode and dragged Calabrò and Canalicchio 60–70 km.
- **Calabrò**: a contrada at Geraci Siculo (Madonie line) and a Calabrò near Piraino.
- **Finaita**: a hamlet at Graniti (Taormina) — but every bus timetable that names it puts it
  between Agira and Regalbuto.
- **Canalicchio**: localities at Mistretta, Reitano, Catania and elsewhere.
- **Sant'Antonio, Sant'Anna, San Giovanni, San Marco, Piazza, Torre, Castello, Borgo**:
  hamlets in every province; never trust a bare match.
- **Raia / Raja**: Contrada Raia (Enna) vs a Raja near Messina. **Pirato**: Leonforte-Pirato
  station, not the Messina hamlet.
- **Trapani, Resuttano, Gibellina, Assoro, Montevago, Castel di Iudica, Campofranco**:
  a bare-town Nominatim answer is the *municipality's* centroid, kilometres from the town.
  Trapani's sat 21 km inland.
- **Gibellina** is the new town (1968 earthquake); the ruins (Cretto) are elsewhere.
- **Tremestieri** = Tremestieri Etneo on Catania sheets (a Messina suburb shares the name).
- **Agnone** = Agnone Bagni (Augusta). **Mortelle** = the Messina beach village.

## 5. Main terminals (pinned to their OSM bus station, `pipeline/hub-pins.json`)

Catania Terminal Bus (Via D'Amico / Archimede, 37.5080, 15.0981) · Palermo Via Paolo
Balsamo (38.1103, 13.3687), Via Fazello (38.1083, 13.3674), Piazza Cairoli (38.1081,
13.3694) · Taormina Terminal Via Pirandello (37.8528, 15.2941) · Agrigento piazzale
Rosselli (37.3117, 13.5868) · Enna Alta terminal (37.5680, 14.2692) · Gela (37.0720,
14.2592) · Caltagirone (37.2302, 14.5283) · Noto (36.8888, 15.0753) · Ragusa (36.9207,
14.7250) · Alcamo (37.9788, 12.9668) · Sciacca Via Lioni (37.5191, 13.0786) · Trapani
Autostazione (38.0162, 12.5192). Catania's terminal alone has eight spellings across the
sheets; until 2026-11-26 most sat on the city-centre point, 1.1 km away.

Airports: Palermo Falcone Borsellino (Punta Raisi, in Cinisi), Catania Fontanarossa,
Trapani Birgi, Comiso — pinned in `geocode-overrides.json`.

## 6. Open items

- **Trenitalia station offsets — corrected 2026-11-27** in `server/station-fixes.json`,
  applied by `server/proxy.js` (`fixPos` / `fixBox`: stop lists, map, search, trip shapes,
  line traces). Method: OSM `railway=station|halt` matched by **`uic_ref` = "83" +
  Trenitalia's stop code** (161 of 181 match exactly), cross-checked with Wikidata P625
  (all within 175 m). 20 stations over 250 m off: Giampilieri 2.0 km (sat on Ponte
  Schiavo), Contesse / Tremestieri 1.4 km (each on its neighbour), Alì Terme 1.3 km
  (offshore), Nizza 1.2 km, Mascali 1.06 km, Palermo De Gasperi 1.0 km (shipped on Palermo
  Francia's exact point), Caltagirone 784 m, Torregrotta / Spadafora / Carruba / Mili
  Marina 550–630 m, Acireale, Palermo Aeroporto / Imperatore Federico / Fiera / Giachery,
  Piraineto, Lascari, Carini Torre Ciachea 285–420 m. Independent agreement: ATM's
  "Giampilieri Staz. FFSS" bus stop 33 m from the fix (2 km from Trenitalia's), likewise
  Caltagirone 87 m, Acireale 40 m, Lascari 100 m. 100–250 m offsets are left alone: that is
  platform-centre vs station-node noise. Limits: Transitous still routes walking legs from its
  own point. Google Maps was not used — its terms forbid storing geocoded positions.
  Upstream report to Trenitalia/Transitous still worth sending.
- **`data/reports/townguard.md` "For review"** (~120 rows): stops outside their named
  town that no rule may move — districts with no OSM node (Matarocco, Scifazzo, Case
  Floridia, Botteghelle), beaches and campsites (Terrasini, Castellammare), and a few
  hand pins to re-check (Giardini Naxos Recanati terminal: the hand pin and the street
  geocode disagree by ~1 km).
- **AMAT Palermo**: ~10% of bus stops >300 m from a mapped OSM stop — not checked by hand.
- **SAIS Trasporti refresh** (`scripts/refresh-saist.ps1`): the log stops at
  "step: graph" every month since 2026-08-04.

## 7. The checks, in pipeline order

1. `geocode.py` — overrides → hub pins → Nominatim (street, then town) → km vetting
   (lot sheets) → **town guard pass 1** → interpolation → **town guard pass 2**.
   Town guard rules (`townguard.py`): R1 bare-town geocode → OSM town node; R2 outside
   the one comune the name points at → street search inside it, else the town node.
   Never moved: hand pins; names whose bracket is a hamlet or district; moves the
   bus could not make in the printed minutes from trusted neighbours (100 km/h + 3 km).
2. `emit_gtfs.py` — speed gate (110 km/h) quarantines trips, never stops.
3. `validate.py` — structure, calendars, the 12-city gate (FAIL), the all-towns gate (WARN).
4. Journey check — `audit_csa.py` over the audit matrix, old feed vs new: no cell may be
   lost (2026-11-26: 0 lost, 6 gained, 18 earlier). Reference points must sit on real
   terminals, or a moved pin looks like a lost journey.
