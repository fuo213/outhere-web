# outhere-web: Booot web map + trip planner

The production web app: a MapLibre topo map of Booot's own vector tiles plus a
multi-day trip planner (draw a route, split it into days and camps, export a
trip file for the phone). Vanilla JS ES modules, no framework, no build step,
no backend. All state lives in the browser (localStorage).

- **Live:** https://outhere-web.pages.dev (Cloudflare Pages, **auto-deploys
  from `main`**; never push `main` directly, branch + PR, merge = deploy)
- **Tiles:** https://tiles.booot.org (R2 custom domain, built by `../outhere`)
- **Product name:** **Booot** on every user-facing surface. "OutHere" is the
  internal repo/code name only (identifiers and `outhere_*` localStorage keys
  stay as they are).

Ecosystem context (other repos, canonical formats, cross-repo rules):
`../CLAUDE.md`.

## Run locally

```bash
python3 -m http.server 8000   # then open http://localhost:8000
```

Use **port 8000**: it's in the R2 CORS allowlist for tiles.booot.org (8080 is
not, so tiles fail to load there). No install or build; edit and reload.

## Files

| File | What it does |
|---|---|
| `index.html` | DOM shell: planning toolbar, region switcher, trips home, trip panel, onboarding modal, layer panel. CDN `<script>`s, then `app.js` as `type="module"` |
| `app.js` | Entry. Registers the `pmtiles://` protocol, `buildStyle(region)` (inline MapLibre style), map + controls, runtime trip layers (`addTripLayers` / `restoreRuntimeLayers`), layer toggle panel, popups |
| `config.js` | `TILE_URL` (Utah fallback PMTiles), `CATALOG_URL`, `MAP_CONFIG`, `DEFAULT_REGION`, `LAYER_GROUPS` (layer toggles + legends), `LAYER_STYLE_DEFAULTS`, `DASH_PRESETS` |
| `region-picker.js` | Fetches `catalog.json` (localStorage cache, ~24h TTL, stale-while-revalidate), region switcher UI, `applyRegion()` swaps the PMTiles source via `map.setStyle()` |
| `trips-home.js` | `TripsStore`: multi-trip localStorage store (`outhere_trips_index`, `outhere_trip_<id>`, `outhere_active_trip`; migrates legacy `outhere_trip`). Trips home view: open / duplicate / export / delete / import |
| `trip-panel.js` | `TripManager` (trip data model, internal `_schema_version` 4 migrations), notebook sidebar (overview, unassigned tray, continuous day story, drag-and-drop, inline stop editing), canonical export (`buildTripExport` + `validateTripExport`), `escapeHTML` / `escapeAttr` |
| `itinerary-profile.js` | Pure: `buildItinerary(trip)` (day-by-day model: miles from geometry, elevation from each route's `elevation_profile`, stops projected onto the route) and `drawProfile()` (the sketchbook elevation profile as SVG, drawn at the real pixel width) |
| `day-time.js` / `day-time-ui.js` | Pure: moving time per day (Tobler's hiking function on the elevation profile x pace; transport legs skipped via `legFactor`, off-trail legs at 3/5), NOAA sunrise/sunset, rough US time zones, the daylight check, estimate formatting (`tripEstimates`). UI: the pace preference (`outhere_pace` via `appStorage`, per browser, in memory in the embed: no trip field yet), the per-day time/sunset line, the trip time chip with the pace toggle and the note on why map figures run short |
| `itinerary-panel.js` | The sticky profile in the trip panel: active day (IntersectionObserver), band click to scroll, compact strip while drawing, the `booot:active-day` signal |
| `sketch.js` | The drawing kit: ink strokes, pencil hatching, paper grain, the hand-drawn glyph family (also used as stop icons) |
| `planning.js` | Drawing the line (clicks only guide snapping; Shift = straight leg, Esc cancels, double-click finishes). Modes: new line, `redraw` (seeded at a cut, rejoins the faint old line), `spur` (day hike from a stop). Live routed preview, undo, gap card, legs → trip features (schema 1.1 `segments`), elevation profiles |
| `line-model.js` | Pure 1.2 model: line index (legs, metres), attach resolve/locate, passes and visits near a point, `buildPlan` (camps → days, stops per day/visit), `syncLineTrip` (trip.days for mobile), `displayTrip` (the line cut per day for the chart + profile), `canConvertToLine` / `convertTypedVertices` (the opt-in 1.1 → 1.2 switch) |
| `line-edit.js` | Pure line edits (also `moveStopAlong`, `setSectionTransport`, ranges: `splitLine` / `setRangeTransport` / `deleteRanges`, the start: `moveStart` / `trimStart`): `redrawLine` (stitch a drawn path in, shift / re-attach / flag stops, regenerate a linked way back, say which stretches keep their elevation), `appendReturn`, `returnLink` |
| `elevation.js` | Pure elevation sampling: density rule (~1 sample / 100 m, max 800), `fetchElevations` (sequential chunks of ≤100 to Open-Meteo, backoff, all or nothing), `buildProfile` (reuses the old profile on unchanged stretches), `gainLoss` / `hysteresisGainLoss` (3 m hysteresis, shared with gpx-core.js); `hysteresisClimb` / `climbCurve` / `climbBetween`: the one definition of per-day and per-stretch gain/loss, read off the route's cumulative climb curve (internal `_climb_ft`, stripped on export), so days add up to the route total |
| `tests/` | Plain-node unit tests for the three pure modules above: `node tests/run.mjs` (no dependencies) |
| `stops.js` | Stop tool (keys 1-6: camp, break, water, hazard, viewpoint, note) and the stop menu (name, nights, water source/reliability, Out/Back, day hike, move, delete) |
| `route-edit.js` | The UI side of line edits: starts "Redraw from here" / draw-on-from-the-end, commits through `line-edit.js`, the line menu, trip-level undo (snapshots) + the edit toast |
| `line-panel.js` | The 1.2 day story (days built from camps; stops in walking order; off-route flags) |
| `map-trip-style.js` | How the trip is drawn on the map (itinerary direction B, "Trip chart"): inked route on a paper casing, colored-pencil `line-pattern` band per day, glyphs (tent, drop, day-hike arrow, start/end rings, gap pin), circled day numerals, italic labels, all rasterized at runtime with `map.addImage`. Drawing/preview leg styles. Active-day highlight (feature-state) + the `booot:active-day` event |
| `gpx-core.js` / `gpx-import.js` | GPX import. Core is pure (parse via DOMParser, 1.5 m simplification, recorded-elevation profile and gain/loss with a 3 m hysteresis, route feature with `segments: [{mode:"imported"}]` + `source`). Import wires the trip panel: Import GPX (multi-select), drop files on the panel, "Assign by date". Client-side only; recorded elevation beats Open-Meteo for imported routes |
| `gpx-match.js` / `route-names.js` | Pure. `matchTrack(graph, coords)` map-matches a recording to the routing graph (resample ~17 m, nearest way within 25 m, sticky to the previous way, junction/GPS-gap noise merged) and returns name runs + OSM way ids + a loop flag. `route-names.js` holds the auto-name rules (`deriveNameFromRuns`, `deriveImportedName` with loop names, `isGenericRouteName`), shared by planning.js and GPX import. Test: `FLATBUSH_DIR=<dir with node_modules/flatbush> [ZION_GRAPH=<graph json>] node design/tools/test-gpx-match.mjs` |
| `osm-report.js` | Pure "Fix the map" logic: note text builders (gap + general problem, always ending with a Booot signature line), duplicate check (`nearbyNotesUrl` / `parseNotes`), `createNote` (anonymous POST to `{api}/api/0.6/notes.json`, typed `NoteError` kinds, optional `authHeaders` slot for a later OAuth path), `ReportedSpots` localStorage store (`outhere_osm_reports`, 75 m, per API base), iD link (`osmEditUrl`: `/edit?editor=id#id=w<way>&map=19/lat/lon`), `resolveOsmApiBase`. Test: `node design/tools/test-osm-report.mjs` |
| `report-ui.js` | The report dialog (checks existing notes, editable text, send, sent/error/reported states), the pick-a-spot flag control (`#reportBtn`) and right-click entry. All OSM-provided text via `textContent`. Gap card wiring is in `planning.js` `showGapCard` |
| `routing.js` | Trail routing: loads the region's `booot-trail-graph`, flatbush snapping (meters), A* |
| `elevation-dem.js` | Pure: elevation for routed legs from our own USGS 3DEP data. Loads the graph's `booot-trail-elev` sidecar (`routing_graph.elevation` in the catalog) and `profileForRoute(route, graph, { fill })` returns `{ profile_ft, gain_ft, loss_ft, spacing_m, source }` or null |
| `place-search.js` | Pure: place search over the region's `booot-place-index` v1 (`decodeIndex`, `search` with exact > prefix > word-start > substring ranking, case/diacritic-insensitive, `highlightRanges`, `describeEntry`, `indexesForRegion`; leading "the" in the query is ignored, identical result rows collapse, an edit-distance typo fallback runs only when nothing matches, `otherRegionIndexes` feeds the "found in other regions" rows when the active region has no match). Test: `node design/tools/test-place-search.mjs` (`PLACE_INDEX=<file>` adds a real-data test) |
| `place-search-ui.js` | The search box (`#placeSearch`, top centre; own row on phones): combobox with keyboard nav (`/` focuses, arrows, Enter, Esc), lazy index load on first focus, fly-to plus a pin with the name. Hidden unless the active region has `place_index` in the catalog; a full-state region searches all of that state's indexed regions together |
| `layer-styles.js` | `LayerStyleManager`: per-layer color / width / dash / opacity overrides via `setPaintProperty`, persisted to `outhere_layer_styles` |
| `styles.css` | App feature styles on the design tokens (loaded after `design/tokens.css`, `motion.css`, `components.css`) |
| `ui-motion.js` | Motion wiring: `confirm` shiver on exports (delegated clicks) |
| `embed.css` | Embed mode (`?embed=1`) only: every rule scoped to `html.embed`; hides app chrome, narrows the panel, places the line tools, phone sheet layout, the "Open the planner" pill and "Reset demo" |
| `_headers` | Cloudflare Pages headers: CSP `frame-ancestors` (see Embed mode) |
| `design/` | The Booot design system (below) |

Modules import each other circularly (`app.js` exports `map`; the others
import it). That's safe only because the imports are used at runtime, not at
module-evaluation time. Keep it that way: don't touch `map` at a module's top
level outside `app.js`.

## Dependencies (CDN, no package.json)

Classic `<script>` tags in `index.html`, used as globals from the modules:

- `maplibregl`: MapLibre GL JS 4.7.1 (unpkg)
- `pmtiles`: PMTiles 3.2.1 (unpkg)
- `turf`: Turf 6.5.0 (jsDelivr), still loaded; routing no longer uses it
- Flatbush 4.4.0: ES-module import from jsDelivr in `routing.js` (spatial index for snapping)
- Google Fonts: Playfair Display, DM Sans, IBM Plex Mono

Runtime network calls: tiles.booot.org (catalog, PMTiles range requests and
map glyphs under `fonts/`), and the free Open-Meteo elevation API
(`fetchElevationProfile` in `planning.js`, sampling and chunking in
`elevation.js`), which is only the fallback: where a region's graph ships an
elevation sidecar, trail legs get their profile from it with no API call (see
"Elevation" below). Open-Meteo counts every coordinate as a call (600 /
minute, 10,000 / day per IP), which is why edits reuse the old profile and
only fetch the drawn legs. Keep new dependencies open and
free (see product principles in `../CLAUDE.md`); pin exact versions.

## Tiles, regions and style

- `catalog.json` at `https://tiles.booot.org/catalog.json` lists regions (built
  by `outhere/catalog_generator.py`; the mobile app reads the same file). Each
  region's `url` is a PMTiles file under `https://tiles.booot.org/{state}/`.
  If the catalog has never loaded, the app boots on `DEFAULT_REGION` (Utah,
  `TILE_URL`).
- **Style:** `buildStyle()` is a hand-maintained inline copy of the canonical
  pipeline style (`outhere/tile_generator.py` `create_style_spec()`, published
  as `tiles.booot.org/{state}/metadata/style.json`). The app does not fetch
  `style.json`. This is known drift: change the pipeline style first, then
  mirror it here. (2026-12-01: the area-label layers were fixed that way:
  `create_style_spec()` in outhere PR "place index quality" first, then the
  same layer order/halo/opacity here. They sit above `trails` and `pois`,
  below `poi-labels`. The map style uses literal hex colours like the pipeline;
  CSS token names only matter for layers added at runtime.) Source-layer names (`trails`, `pois`, `water`, `roads`,
  `protected_areas`, `contours`) and properties come from the pipeline.
- **`map.setStyle()` wipes runtime sources/layers** (trip rendering, drawing
  and snap previews). Anything added outside `buildStyle()` must be re-added
  in `restoreRuntimeLayers()` (`applyRegion()` calls it after a region switch).
- **Adding a map layer:** add it to `buildStyle()`, then a `LAYER_GROUPS`
  entry in `config.js` (toggle + legend UI builds from it), and a
  `LAYER_STYLE_DEFAULTS` entry if it should be user-stylable.

## Itinerary panel and the active-day signal

The trip panel is one scroll area (`#notebookPanel`): the sketchbook
elevation profile (`#itineraryProfile`, `position: sticky`) on top, then the
overview, the unassigned tray (only shown when it holds something, while you
drag, or while drawing) and the days as one continuous story
(`design/itinerary.css`). The day whose section crosses a line just below the
profile is the **active day**; its band is highlighted on the profile.

**Active-day signal (contract with the map; keep it exact):**

```js
window.dispatchEvent(new CustomEvent("booot:active-day", {
  detail: { dayIndex /* 0-based number or null */, dayId /* trip.days[i].id or null */, source: "panel" },
}));
```

- The panel dispatches it whenever the active day changes because of the panel
  (scrolling, clicking a band, opening another trip -> `null`).
- Anyone else (the map sends `source: "map"`, e.g. when a day's route segment
  is clicked) can dispatch the same event; the panel scrolls that day under the
  profile and does **not** echo it back. Listeners must ignore their own
  `source` to avoid loops. `dayId` wins over `dayIndex` when both are given.
- "Show on map" in a day's edit row is separate: it zooms to the day and dims
  the other days (`setActiveDayHighlight`).

## Embed mode (`?embed=1`)

The landing page (booot.org) frames `https://outhere-web.pages.dev/?embed=1`
as its hero. Without the parameter nothing changes.

- `config.js` exports `EMBED` and `appStorage`. **All app state goes through
  `appStorage`** (trips, active region, catalog cache, layer styles): real
  localStorage normally, a throwaway in-memory store in embed mode, so the
  embed never reads or writes the visitor's saved trips. New persistence must
  use `appStorage`, not `localStorage`.
- Opens straight on the line + stops (1.2) copy of the public demo,
  `design/fixtures/spanish-bottom-2026.line.trip.geojson` (region
  `maze-district`), via `loadDemoTripFromURL`, panel open, framed. That
  fixture is generated from the recorded 1.1 demo by
  `node design/tools/make-line-demo.mjs` (needs the deployed Maze graph and
  3DEP sidecar downloaded locally; the header says how). Each recording is
  map-matched to the graph: trail stretches become real routed legs
  (`TrailGraph.route`, elevation from the 3DEP sidecar via
  `profileForRoute`), stretches with no trail nearby stay recorded
  (`imported`) with elevation sampled from USGS EPQS (the same 3DEP data; the
  app's own fill for off-trail legs is Open-Meteo, whose seams inflate climb).
  Camps attach at leg ends, the Maze Overlook loop is its own day ending at
  camp 2's site (`same_place_as`). Rerun it if the 1.1 demo or the Maze graph
  changes. `?demo=spanish-bottom-line`
  opens the same copy in the full app.
- **Visitors can draw.** The draw and stop tools sit top left (zoom moves to
  the bottom left; no zoom buttons on phones): extend or redraw the line, add
  stops, click the line for its menu (delete a section, Snap to trails, ...).
  The demo is a `TripManager.demo` copy, so nothing is saved; `save()` fires
  `booot:demo-edited`, which shows a quiet "Reset demo" (`#embedReset`) that
  reloads the fixture and clears undo. In the embed the draw button again
  finishes a drawing (touch has no reliable double-tap); the hint says so.
  Hidden: trips home, onboarding, import/export/download, file pickers, the
  region switcher, layers, place search, geolocate, "Delete waypoint", the
  drawing instructions card. The inline script in `index.html`'s head adds
  `html.embed` before first paint; `embed.css` does the hiding.
- Scroll: MapLibre `cooperativeGestures` (4.7.1 supports it). Wheel zooms only
  with Ctrl/Cmd or after a mouse click into the map (`map.cooperativeGestures
  .disable()` on pointerdown, re-enabled on window blur); touch is two-finger.
- Ready signal: once the demo is on screen and the map is idle (6 s cap) the
  embed does `window.parent.postMessage({ type: "booot-embed-ready" }, "*")`;
  the landing page fades its poster on it. The payload carries no data.
- "Open the planner" (`#embedOpen`) opens `./?demo=spanish-bottom-line` in a new tab.
- `_headers`: `Content-Security-Policy: frame-ancestors 'self' booot.org
  www.booot.org booot-landing.pages.dev *.booot-landing.pages.dev
  localhost:* 127.0.0.1:*`. Add an origin there to embed from somewhere new.
- Verify: `node design/tools/shoot.mjs --base https://<branch>.outhere-web.pages.dev
  --scenes <file>` with path `/?embed=1` (1120x700 and 390x520). Check
  `localStorage.length` stays 0 after drawing.

## Trip format

Exports must match the canonical trip format in `../outhere/trips/`
(`trip.schema.json` + `FORMAT.md`, `schema_version: "1.1"`; read FORMAT.md's
Drift section first). Don't invent fields: extend the schema in `outhere`
first. `buildTripExport()` stamps `schema_version` and mirrors `readme` into
`notes`; `validateTripExport()` is a lightweight structural self-check, not a
full schema validator, so validate real exports against the schema after
touching export code. The internal `_schema_version` (4) is a separate
localStorage migration counter.

## Line + stops (trip format 1.2, POC)

New trips are 1.2 (`schema_version: "1.2"`, draft fields in
`../outhere/trips/`). One main `route` is the line; clicks only guided its
routing and stay as hidden anchors (`vertex_coords` / `segments`). Stops are
separate Point features:
- **Time stops** `camp` / `break` carry `attach: { route_id, leg, offset_m }`
  (leg = segment index). Always resolve per leg (`resolveAttach`), never by
  nearest point, so stops on overlapping passes stay on their pass. No
  `attach` = off route (flagged, never deleted). Camp `nights` adds rest days.
- **Place stops** `waypoint` (`water` + `water_source`/`reliability`,
  `hazard`, `scenic`, `note`) have no attach; the itinerary lists them on
  every pass within `NEAR_M` (120 m).
- A place stop is listed once per visit (`visitsNear`): switchbacks beside a
  spring are one visit; the two passes of an out-and-back (more than
  `SEPARATE_VISIT_M` = 1 km apart along the line, equally close) are two.
- **Days build themselves** (`buildPlan`): camps number along the line; Day N
  runs camp N-1 → camp N; dates follow the start date. `TripManager.render()`
  runs `syncLineTrip` (rewrites `trip.days` for mobile, keyed by `_key`,
  stripped on export) and draws `displayTrip()` (the line cut per day) with
  the unchanged chart/profile code.
- **Edits** are "Redraw from here", draw-on-from-the-end and "Return the same
  way" (route-edit.js → line-edit.js), each undoable (Cmd/Ctrl-Z or the
  toast). Out/Back needs passes within `OVERLAP_M` (30 m), so switchbacks
  don't count. While the way back is still fully linked (`returnLink`: every
  return leg mirrors an outbound leg), any redraw of the way out, with or
  without a rejoin, regenerates the whole way back; a way back edited by
  hand is never regenerated and the toast says so.
- **Camps on the elevation profile** (itinerary-panel.js `initScrub`,
  itinerary-profile.js `lineSpotAtMile` / `profileX`). On a 1.2 line the
  profile reads back: hover (mouse) or press/drag (touch) shows a cursor with
  mile, elevation and day; a tap pins it and offers "Add a camp here"
  (`addCampAtM` in stops.js, same camp as the map menu's). The profile is the
  days laid end to end, so the day under the pointer says which pass of an
  out-and-back is meant (`displayTrip` days carry `_fromM`; rest days place
  nothing). A camp's invisible `.camp-grab` circle drags it along the line:
  live, the tent rides the line under the pointer while the profile redraws
  from a throwaway copy each animation frame (`previewCampAt` in
  trip-panel.js: days re-split, the map's tent moves; ~5 ms a frame on a
  29 mi line) and only `.itin-profile-art`'s SVG is swapped so pointer
  capture holds. Release commits (`moveStopAlongLine` -> `moveStopAlong`,
  one undo step, toast); Esc or pointercancel puts it back. Pointer x is
  read against the trip's own model, never the preview. Pressing the drawing
  calls `preventDefault` (no text selection, no focus move) and the drawing
  is `user-select: none` / `touch-action: none`. A tap on a camp opens its
  menu. Tapping the drawing still scrolls to that day. The readout is a
  small box at the spot (`.itin-scrub-box`, above the line when it fits,
  clamped inside the drawing in JS).
- **Echoes** (`campEchoes` in line-model.js): where the line passes a
  camp's spot again with no camp there (an out-and-back's other pass), the
  profile draws a faint tent (`.camp-echo`) and the cursor, pin and drag
  snap to it within 10 px ("Camp 1's spot"). That is what tells you mile 3
  and mile 11 are the same place.
- **Same campsite** (`same_place_as`, format 1.2): adding a camp (map or
  profile) or dragging one on the profile to within `SAME_SITE_M` (200 m;
  100 m was too tight to hit by hand) of a camp on another pass (more than
  `SEPARATE_VISIT_M` along) makes its menu ask "Same as Camp N?"
  (`sameSiteCandidate`, `askSame` in stops.js). An earlier camp wins; a
  later unlinked one counts too (way back placed first: on Yes the new,
  earlier camp becomes the site and takes the later one's name). Dropping a
  camp with the stop tool on an existing camp's spot picks the line's other
  pass there, not the pass right beside that camp (`choosePass(..., camps)`).
  Clicking right on a camp opens it; its menu then offers "Camp here again on
  the way back" (`campAgainAt`, linked straight away) when it has an echo. Yes = `linkSameSite`: it takes
  the earlier camp's name and notes and from then on editing either shares
  them (`shareCampFields`); the plan says "Same site as Camp 1" / "Used again
  at Camp 2". `syncLineTrip` drops a link that stopped being true (camp
  deleted, moved more than 300 m away, order swapped). "Separate" in the menu
  unlinks.
- **Transport legs** (format **1.3**, line-edit.js `setSectionTransport`,
  route-edit.js `setTransport`). Select a section (click the line), then the
  line menu's "Not hiked" Boat / Shuttle / Drive (press the active one to
  clear it). The segment becomes `mode: "transport"` + `transport_kind`
  (osm_way_ids kept so clearing restores a trail leg, else a straight
  `manual` one); on a linked out-and-back the mirrored leg follows. Drawn
  dash-dot (`trip-chart-ink-transport`), its own row in the day (`d.transport`),
  and left out of hiked miles (`d.hikedM`, `route.main_route_distance_mi`),
  elevation gain/loss (`refreshHikedStats`, `displayTrip`) and the profile's
  mile labels. There is no time estimate anywhere in the planner, so nothing
  to exclude there. The trip stays internally "1.2"; `buildTripExport` writes
  "1.3" only when the line has a transport leg.
- **Delete on the line** (route-edit.js selection + line-edit.js
  `sectionAt` / `deleteSection` / `deleteLine`, tested in
  `tests/line-delete.test.mjs`). Clicking the line selects the section under
  the cursor (the leg between two adjacent hidden anchors; rust highlight) and
  opens the line menu. Delete / Backspace (not in an input, not while drawing,
  the stop tool or delete mode) or the menu's "Delete this section" removes it:
  first/last section = the line is trimmed to the neighbouring anchor; middle
  section = a straight `manual` gap between its two anchors (never re-routed:
  routing between the same two anchors would draw the deleted section again).
  A straight section (a gap, or any `manual` / `straight` leg) gets two menu
  items instead of "Redraw from here": "Redraw this section" (redraw seeded at
  its first anchor; click the line further on to rejoin) and "Snap to trails"
  (`routeBetween` in planning.js + `replaceSection`; says why when it can't).
  Delete on a middle section that is already straight only shows a hint. A gap
  left by a delete also gets a **redraw point** on the map (ring + "Redraw from
  here" at the gap's first anchor, route-edit.js `paintRedrawPoints`; session
  memory only): drawing runs forward only, so that is where the redraw starts,
  and a tap on it starts it. All of it goes through `redrawLine` (it accepts empty
  `newLegs` for a trim), so stops, elevation reuse and a linked way back behave
  as for "Redraw from here": a stop whose stretch is gone re-attaches if the
  new line passes within 120 m, else goes off route (never deleted). "Select
  whole line" in the menu highlights everything; Delete or "Delete whole line"
  removes the line and keeps its camps/breaks as off-route stops (`deleteLine`).
  Esc or a click elsewhere clears the selection. Every delete is one `snapshot`
  (Cmd/Ctrl-Z or the toast). On a linked out-and-back, deleting an outbound
  section rebuilds the way back; deleting the last outbound section keeps the
  way back and bridges to the turnaround.
- **Selecting a stretch** (route-edit.js selection; line-edit.js
  `splitLine`, `setRangeTransport`, `deleteRanges`, `extendRangeTo`,
  `toggleRange`; tested in `tests/line-range.test.mjs`). The selection is
  metre ranges of the line, shared by map and profile (window event
  `booot:line-selection`; `getLineSelection`, `selectLineRanges`). Map: a
  click selects one section, shift-click extends to one contiguous range in
  line order (on overlapping passes, the pass nearest the selection;
  MapLibre's box zoom swallows shift-clicks, so a still shift press is caught
  on mouseup), "Select more" toggles sections (Esc leaves the mode, a second
  Esc clears). Profile (itinerary-panel.js): press and drag on empty profile
  selects an exact range (mouse / pen after 4 px; touch after a 400 ms hold,
  else a touch drag reads the profile); ends snap within 6 px to camps,
  anchors and line ends. Bulk actions: Not hiked (Boat / Shuttle / Drive,
  press the active one to clear) and Delete (each range by the section rules,
  far end first; the box / menu says who would go off route, from a dry run).
  Acting on an exact range first splits the line at its ends (`splitLine`:
  one interpolated vertex, both pieces keep the leg's record incl.
  `osm_way_ids`, a cut on a linked leg is mirrored so the way back stays
  linked, stops keep their spot with offsets floored). Snap to trails and
  Redraw stay single-section. One undo step each. While the pointer is down
  on the profile a full repaint waits for the release (replacing the drawing
  mid-drag dropped pointer capture), and a lost capture is not a cancel.
- **Move start** (route-edit.js `startMoveStart`; line-edit.js `moveStart`,
  `trimStart`, `startJoin`). The start ring (or the one ring of an
  out-and-back / loop) opens "Move start"; then a click within 10 px of the
  line starts the line there (`trimStart`; on an out-and-back the way-out
  pass), anywhere else routes from the click to the first hidden anchor
  (`routeBetween`, awaited) and, when that is not a trail route, draws a
  straight line to where the first leg is nearest (`startJoin`; at the old
  start the line grows backwards). Live preview on mousemove, Esc cancels,
  the click is taken in the capture phase so no other map click runs. Stops
  re-attach within 120 m or go off route; stop leg indices shift with the
  legs added or removed at the front; a linked way back is regenerated, so
  the finish moves too. `prependLegs` (draw on before the start) exists in
  the model but has no UI.
- **Out / Back labels** count separate visits (`stopPasses` = `visitsNear`
  within 30 m: more than 1 km apart along the line), not every switchback
  within 30 m (that gave "Pass 1-4" / "Pass 6" on Walter's Wiggles).
- **Elevation** is one profile on the route (feet, evenly spaced);
  `displayTrip` slices it per day at the same density. Source, in order:
  the 3DEP sidecar (25 m samples, `elevation_gain_ft` / `_loss_ft` as
  `profileForRoute` counted them), else Open-Meteo (`buildProfile`, ~100 m
  samples, `gainLoss` with the shared 3 m hysteresis; edits reuse the old
  profile and a linked out-and-back is fetched one way and mirrored). Day
  figures are always `gainLoss` of the day's slice. Open-Meteo's DEM
  over-counts badly in cliffy terrain (West Rim: about +3,400 ft against
  +1,262 from 3DEP and a published ~1,200), so its numbers are a stopgap
  until the region's sidecar is deployed.
- A failed elevation fetch writes nothing and fires `booot:elevation-failed`;
  the profile caption then offers "Try again" (`retryElevation`), which
  fetches only what is missing (after an edit: the drawn legs).
- **Old trips never convert on open.** 1.0/1.1 trips keep the
  day-assignment model. Trips with exactly one routed line get a quiet offer
  under the days ("Switch to line and stops", undoable): typed vertices
  become attached stops, rest becomes nights, a day-hike marker becomes a
  stop at the spur's branch point (or the spur leaves from the camp there).
- **Tests:** `node tests/run.mjs` (Node 22+, no dependencies) covers
  line-model.js, line-edit.js and elevation.js. Run it after touching them.

## Trail routing

Routes follow real trails using the per-region routing graph the pipeline
publishes (`routing_graph` in catalog.json, format `booot-trail-graph` v1;
design in `../SNAPPING_DESIGN.md`). The graph loads lazily per region (draw
start, trip open) and one throwaway route warms A* up right after it loads.
Where no graph exists (`no_graph`, `cross_region`), legs are drawn as plain
route lines: no pin, no flagged styling; one quiet hint per page load names
the routed areas (from the catalog). The export still records `mode:
"straight"` + `reason`. Only a real OSM gap (`no_path` inside a routed area)
gets the dotted leg, gap pin and "fix it in OpenStreetMap" card. The Layers
panel has a "Routed areas" toggle (default off) outlining catalog regions
with a `routing_graph`. Exports write `schema_version` "1.1" with per-leg `segments` +
`routing`.

- **Auto names:** when a route or spur is finished with no name,
  `deriveRouteName()` (planning.js) names it from the OSM trail names it
  follows, weighted by length (`route()` returns per-name `runs`; not
  exported). If it ends on a different named trail (at least 0.1 mi or 5%),
  the name is "Dominant to Destination" ("West Rim Trail to Angels Landing"). It sets `name_auto: true` (the schema allows extra route
  properties); the panel's save drops that flag when the user types a
  different name. Re-derive only while `name_auto` is true. The destination
  must be the trail the route *ends* on (the trailing run, unnamed bits
  allowed), not one it merely crossed earlier. The rules live in
  `route-names.js`.
- **Imported routes** (`applyTrailMatch` in gpx-import.js): when the region has
  a routing graph, a GPX recording is map-matched to it (`gpx-match.js`); the
  matched OSM way ids go on its imported segment (`osm_way_ids`), and a
  made-up or device name ("May 3 · 1.3 mi", "Wayne County Hiking") becomes
  "Dominant to Destination" with `name_auto: true`. A distinctive GPX name is
  kept. A loop (ends within 150 m of the start, or turns around after its farthest
  point and ends under 20% of the distance walked from its start; a one-way
  switchback climb is not a loop) is named "Out to Place" when the farthest
  point is on a place-like trail other than the dominant one, else
  "Dominant loop". No graph or under half the track matched: left as is.
- **Dev override (localhost only):** `?graph=zion:dev-graphs/zion.trails-graph.json`
  maps a region id to a local graph file (keep `dev-graphs/` out of git).
- **Elevation** (`../SNAPPING_DESIGN.md` §5): order of trust is recorded GPX
  `<ele>`, then our 3DEP sidecar, then Open-Meteo. `fetchElevationProfile`
  tries `profileForRoute` first: routes with `trail` legs in a region whose
  `routing_graph.elevation` is set get a profile sampled every 10 m from the
  sidecar, smoothed over 100 m, with gain/loss by the same 3 m hysteresis as
  recordings, stored at one sample per 25 m (up to 1,000). Straight and manual
  legs on such a route are filled from Open-Meteo (one request);
  `elevation_source` records which (`usgs-3dep`, `mixed`, `open-meteo`).
  Anything else (no sidecar, no trail legs, a failed fill) takes the
  Open-Meteo path in `elevation.js`; the sidecar's fill uses the same
  chunked, retried `fetchElevations`.
  With the `?graph=` dev override the sidecar is the file next to the graph
  (`dev-graphs/zion.trails-elev.json`). `window.__outhere.elevation.last`
  says what the last profile came from. Tests:
  `FLATBUSH_DIR=<dir with node_modules/flatbush> node design/tools/test-elevation-dem.mjs`.
- **Demo trip:** "See a demo trip" (trips home and the new-trip dialog) or `?demo=spanish-bottom` opens `design/fixtures/spanish-bottom-2026.trip.geojson` as a throwaway copy (`TripManager.openDemo`: never saved; banner with "Make it your own" / Close). `?demo=maze` stays dev only. Never commit `.gpx` files or `design/fixtures/local/` (git-ignored).
- **Verify:** `node design/tools/shoot.mjs --scenes design/tools/scenes-routing.json`
  (add `--base https://<branch>.outhere-web.pages.dev` for a Pages preview)
  draws Angels Landing / West Rim / Hop Valley, a no-path gap, interactions
  and preview timing. On the 2026-11-07 OSM graph (zion d9883fc4) expect
  2.18 / 14.64 / 6.54 mi; distances move with OSM edits (the Feb-2026 graph
  gave 2.11 / 14.57 / 6.54 before Walter's Wiggles was re-mapped in more detail).

## Fix the map (OSM Notes)

Gap card and a general "Report a map problem" (flag control, right-click) post an
anonymous OSM Note after the user reviews the text; nothing is sent without
the Send click. **Never test against production OSM.** `OSM_API_BASE`
(`config.js`) is `https://api.openstreetmap.org` unless `?osmapi=sandbox` is on
localhost or a `*.outhere-web.pages.dev` preview, which switches to
`https://master.apis.dev.openstreetmap.org` (the dialog then shows a "Test mode"
line; reported spots are stored per API base). `routing.js` `gapFor()` now also
returns `ways` (OSM id, name, highway) and `dist_m` for the note text. Scenes:
`design/tools/scenes-report.json` (use `--base <preview>`; they post to the
sandbox). Sign-in (OAuth) is not built: pass `authHeaders` to `createNote`.

## Place search and area labels

Design and index format: `../outhere/PLACES_AND_SEARCH.md`. The pipeline
publishes one small `booot-place-index` JSON per region (catalog:
`place_index`, an immutable hashed URL like `routing_graph`). The planner
fetches it only after the user focuses the search box, matches client-side
(`place-search.js`) and flies to the result. No index in the catalog means no
search box and no request, which is production until the pipeline deploys.
Names are OSM text: set with `textContent` only. The `places` tile layer draws
quiet area labels (`area-labels-*` in `buildStyle()`, mirrored from
`tile_generator.py`; production tiles without the layer just show none).

- **Dev (localhost only):** `?places=zion:dev-places/zion.place-index.json`
  maps a region id to a local index (keep `dev-places/` out of git, same idea
  as `?graph=`). Build the files with `python3 search_index.py utah --region
  zion` in `../outhere` and copy them in. To see the labels as well you need
  PMTiles with the `places` layer; point the stored region's `url`
  (`outhere_active_region` in localStorage) at a local file, served with Range
  support, from a localhost origin. A Pages preview uses the production
  catalog, so it cannot show this feature until the indexes are deployed.

## Trip on the map and the active day

`map-trip-style.js` owns every trip layer on the `trip` source (ids
`trip-chart-*`, plus `trip-gap-pins`). Route geometry is drawn exactly as
routed; the hand-drawn feel comes only from images (pencil band pattern,
glyphs, numerals, labels) generated on canvas at the device pixel ratio.
Numerals and labels are created on demand in `styleimagemissing`
(`booot-day-<n>`, `booot-lbl:<kind>:<name>`). planning.js
`buildRoutingOverlay()` passes its leg features through
`tripChartOverlay(trip, legs)`, which adds `day_index` / `tone` / `fid` and
the chart's own features (`route_line`, `chart_point`, `day_mark`,
`trip_ring`, `spur_end`). The `trip` source uses `promoteId: "fid"` so the
highlight is feature-state only (no source rebuild). GeoJSON sources
stringify array properties: drive offsets from scalar properties.

**Active day contract** (shared by the trip panel and the map):
- Event: `window` `CustomEvent("booot:active-day", { detail: { dayIndex, dayId, source } })`.
  `dayIndex` is 0-based or `null`; `dayId` is the trip day's `id` or `null`
  (`dayId` wins when both are given). Both `null` = no active day (all days
  shown evenly). `source` names the sender (`"panel"`, `"map"`, …).
- The map listens: the active day's pencil band and ink strengthen, other
  days (and unassigned routes) mute. If most of the day is off-screen
  (beside the open panel), the camera eases to it (instant under reduced
  motion); otherwise the camera doesn't move.
- Clicking a day's line or numeral on the map makes it active (clicking the
  active day again clears it) and dispatches the same event with
  `source: "map"`. Listeners should ignore their own events; the map
  ignores the events it dispatched.


All UI work follows `design/`:

- `DESIGN.md`: principles (each with a test), color/type rules, motion, voice
- `decisions.md`: taste log (confirmed / trying / rejected); read before UI
  work, append when Vincent confirms or rejects something
- `tokens.css`: the only place raw values live; `components.css`,
  `motion.css`, `motion.js`: reuse these
- `specimen.html`: live reference at http://localhost:8000/design/specimen.html
- `tools/shoot.mjs`: screenshot harness (Node 22+, system Chrome, starts its
  own server on :8000): `node design/tools/shoot.mjs [--only planner]`
- `skills/`: sources of the `booot-design` (applied automatically to UI work)
  and `/design-review` skills

The app is on the tokens (Phase 1b): `index.html` links the design CSS
before `styles.css`, and `styles.css` has no raw hex/rgba/px font sizes. The
only raw colors left in the app are map paint (`buildStyle()` in `app.js`,
`config.js` legends/style defaults, `layer-styles.js`), which belong to the
pipeline map style. New buttons/cards go in the press/lift selector list at
the top of `styles.css`; screenshot visible changes before calling them done.

## Gotchas

- **XSS:** `escapeHTML` escapes `& < >` but **not quotes**. Use `escapeAttr`
  for anything interpolated into an HTML attribute.
- **Headless verification:** a hidden or background browser tab freezes
  `requestAnimationFrame`, so MapLibre never fires `load`. Use the rAF shim
  from gotcha #5 in `../BOOOT_NEXT_STEPS.md` (and remove it before
  committing), or real headless Chrome as `shoot.mjs` does.
- **Caching checks:** test Cloudflare caching with a ranged GET, not HEAD.
- **CORS / cache rules** on tiles.booot.org are Cloudflare-dashboard settings
  Vincent changes; they're not in any repo.
- `window.__outhere = { map, TripManager }` is exposed for console debugging
  only.
