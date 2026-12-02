/**
 * Editing the line of a 1.2 trip: "Redraw from here", extending from the
 * end, "Return the same way", and trip-level undo.
 *
 * Editing is a change of plan, not drag-to-reshape. The stitching itself
 * (kept legs, re-attached stops, the linked way back) is line-edit.js, pure.
 */

import { map } from "./app.js"; // circular; runtime only
import { MAP_FONT } from "./config.js";
import { TripManager, escapeHTML } from "./trip-panel.js"; // circular; runtime only
import { startRouteDrawing, isDrawingRoute, isDeleteMode, fetchElevationProfile, routeBetween, showPlanningHint, hidePlanningHint } from "./planning.js"; // circular; runtime only
import { isStopToolActive, addStopAt } from "./stops.js"; // circular; runtime only
import { isLineTrip, mainRoute, lineIndex, sliceM, passesNear, nearestOnLine, hav, MI, buildPlan, TRANSPORT_KINDS, TRANSPORT_LABEL } from "./line-model.js";
import {
  redrawLine, appendReturn, sectionAt, sectionEnds, deleteSection, replaceSection, deleteLine, setSectionTransport,
  normRanges, toggleRange, extendRangeTo, legsTouched, setRangeTransport, deleteRanges, moveStart, trimStart, startJoin,
} from "./line-edit.js";

/** "Camp 2" for camps a redraw took off the route (session only; the flag
 *  in the itinerary falls back to the camp's name or "A camp"). */
const lostLabels = new Map();
export const offRouteLabel = (id) => lostLabels.get(id) || "";

// ---------------------------------------------------------------------------
// Undo (trip snapshots)
// ---------------------------------------------------------------------------

const undoStack = [];
let undoTripId = null;

/** Snapshot the open trip before a change. `label` names it in the toast. */
export function snapshot(label) {
  const trip = TripManager.currentTrip;
  if (!trip) return;
  if (undoTripId !== trip.properties.trip_id) { undoStack.length = 0; undoTripId = trip.properties.trip_id; }
  undoStack.push({ label, json: JSON.stringify(trip) });
  if (undoStack.length > 40) undoStack.shift();
}

/** Forget every snapshot (the embed's "Reset demo" puts the original trip back). */
export function clearUndo() { undoStack.length = 0; undoTripId = null; }

export function canUndo() {
  return undoStack.length > 0 && undoTripId === TripManager.currentTrip?.properties.trip_id;
}

export function undo() {
  if (!canUndo()) return false;
  const { label, json } = undoStack.pop();
  TripManager.currentTrip = JSON.parse(json);
  closeLineMenu();
  clearSelection();
  TripManager.render();
  TripManager.save();
  // A snapshot taken before its elevation arrived has none: ask again.
  const route = isLineTrip(TripManager.currentTrip) ? mainRoute(TripManager.currentTrip) : null;
  if (route && !Array.isArray(route.properties.elevation_profile)) fetchElevationProfile(route.geometry.coordinates, route.properties._id);
  showToast(`Undid: ${label}`);
  return true;
}

// ---------------------------------------------------------------------------
// Toast (one line, bottom of the map, with Undo)
// ---------------------------------------------------------------------------

let toastTimer = 0;
export function showToast(text, { undoable = false, ms = 6000, warn = false } = {}) {
  const el = document.getElementById("editToast");
  if (!el) return;
  el.innerHTML = `<span class="edit-toast__text">${escapeHTML(text)}</span>${undoable ? `<button type="button" class="btn btn--ghost btn--sm edit-toast__undo">Undo</button>` : ""}`;
  el.classList.toggle("edit-toast--warn", warn);
  el.classList.add("visible");
  el.querySelector(".edit-toast__undo")?.addEventListener("click", () => { undo(); });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("visible"), ms);
}

// ---------------------------------------------------------------------------
// Committing line edits (the data side is line-edit.js)
// ---------------------------------------------------------------------------

/**
 * Replace the line from cutM to the end (or to the rejoin point) with the
 * drawn legs, then say what happened. `newLegs`: [{ coords, mode, reason,
 * wayIds }]. `rejoinM`: metre on the OLD line where the drawing rejoined.
 */
export function commitRedraw({ cutM, rejoinM = null, newLegs, routing }) {
  const trip = TripManager.currentTrip;
  const route = mainRoute(trip);
  if (!route || !newLegs.length) return;
  snapshot(cutM >= lineIndex(route).total - 1 ? "extend the line" : "redraw");
  const res = redrawLine(trip, { cutM, rejoinM, newLegs, routing });
  if (!res) return;
  for (const l of res.lost) lostLabels.set(l.id, l.label);

  TripManager.render();
  TripManager.save();
  // Only the drawn legs are fetched; kept stretches reuse the old profile.
  fetchElevationProfile(route.geometry.coordinates, route.properties._id, { reuse: res.reuse });

  const parts = [];
  if (res.lost.length) {
    const names = res.lost.map((l) => l.name || l.label);
    parts.push(`${names.join(", ")} ${names.length === 1 ? "is" : "are"} off your route now`);
  } else {
    parts.push(res.extending ? "Extended the line" : res.rejoined ? "Redrew a section" : "Redrew from here");
  }
  if (res.regenerated) parts.push("The way back follows the new way out");
  if (res.returnNote === "kept") parts.push("You edited the way back by hand, so it stays as it is");
  if (res.returnNote === "removed") parts.push("The way back went with it. Add it again with Return the same way");
  if (res.reattached) parts.push(`${res.reattached} stop${res.reattached === 1 ? "" : "s"} moved onto the new line`);
  showToast(parts.join(". "), { undoable: true, warn: res.lost.length > 0, ms: parts.length > 1 ? 9000 : 6000 });
}

/** Append the way back: every outbound leg reversed, linked by mirror_of. */
export function returnSameWay() {
  const trip = TripManager.currentTrip;
  const route = mainRoute(trip);
  if (!route || route.properties.return_same_way) return;
  snapshot("return the same way");
  if (!appendReturn(trip)) return;
  // The profile is mirrored with the line; fetch only when there is none yet.
  if (!Array.isArray(route.properties.elevation_profile)) fetchElevationProfile(route.geometry.coordinates, route.properties._id);
  TripManager.render();
  TripManager.save();
  showToast("Added the way back", { undoable: true });
}

/** Start "Redraw from here" at metre m of the line. */
export function startRedraw(m) {
  const route = mainRoute(TripManager.currentTrip);
  if (!route) return;
  closeLineMenu();
  const ix = lineIndex(route);
  const cutM = Math.max(0, Math.min(ix.total, m));
  startRouteDrawing({
    mode: "redraw",
    seed: sliceM(ix, cutM, cutM)[0],
    cutM,
    ix,
    onCommit: (args) => commitRedraw({ cutM, ...args }),
  });
}

/** Draw on from the line's end (the draw tool on a trip that has a line). */
export function startExtend() {
  const route = mainRoute(TripManager.currentTrip);
  if (!route) return false;
  const ix = lineIndex(route);
  startRouteDrawing({
    mode: "redraw",
    seed: ix.coords.at(-1),
    cutM: ix.total,
    ix,
    onCommit: (args) => commitRedraw({ cutM: ix.total, ...args }),
  });
  return true;
}

// ---------------------------------------------------------------------------
// The line menu: click the line → Redraw from here / Return the same way
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Selection: one section (between two adjacent hidden anchors) or the whole line
// ---------------------------------------------------------------------------

// A selection is one or more stretches of the line in metres, [[from, to], …]
// in line order. Clicking the line selects one section (`leg` set); the
// elevation profile selects an exact mile range (`exact`); shift-click and
// "Select more" grow it. Map and profile share it (event below).
let selection = null; // null | { ranges, leg: number|null, whole, exact, source, ref }
let selectMore = false; // "Select more": map clicks add or remove sections
const SEL_SRC = "line-selection", SEL_CASING = "line-selection-casing", SEL_LINE = "line-selection-line";
export const LINE_SELECTION_EVENT = "booot:line-selection";

const selRoute = () => { const t = TripManager.currentTrip; return isLineTrip(t) ? mainRoute(t) : null; };

/** The selection if it still belongs to the line on screen (an edit or another trip makes it stale). */
function liveSelection() {
  const route = selRoute();
  if (!selection) return null;
  if (!route || selection.ref !== route.geometry.coordinates) { selection = null; selectMore = false; emitSelection("stale"); return null; }
  return selection;
}

function selectionCoords() {
  const sel = liveSelection();
  if (!sel) return null;
  const route = selRoute();
  if (sel.whole) return [route.geometry.coordinates];
  const ix = lineIndex(route);
  return sel.ranges.map(([a, b]) => sliceM(ix, a, b)).filter((c) => c.length >= 2);
}

/** Draw (or clear) the highlight. Runtime layers vanish with setStyle, so this re-runs on styledata. */
function paintSelection() {
  if (!map.getStyle()) return;
  const lines = selectionCoords();
  const data = { type: "FeatureCollection", features: lines?.length ? [{ type: "Feature", properties: {}, geometry: { type: "MultiLineString", coordinates: lines } }] : [] };
  const src = map.getSource(SEL_SRC);
  if (src) { src.setData(data); return; }
  if (!data.features.length) return;
  const cs = getComputedStyle(document.documentElement);
  const accent = cs.getPropertyValue("--accent").trim(), paper = cs.getPropertyValue("--surface-raised").trim();
  map.addSource(SEL_SRC, { type: "geojson", data });
  // Above the trip line, below the glyphs and labels.
  const before = ["trip-chart-hit"].find((id) => map.getLayer(id));
  map.addLayer({ id: SEL_CASING, type: "line", source: SEL_SRC, layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": paper, "line-width": 10, "line-opacity": 0.9 } }, before);
  map.addLayer({ id: SEL_LINE, type: "line", source: SEL_SRC, layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": accent, "line-width": 5 } }, before);
}

function emitSelection(source) {
  window.dispatchEvent(new CustomEvent(LINE_SELECTION_EVENT, { detail: { source: source || selection?.source || null } }));
}

/**
 * Select { leg } (one section), { whole: true } or { ranges } (metres; merged
 * and clamped). `source` names who did it ("map", "profile"); `live` skips
 * the event's listeners' heavy work (a range being dragged).
 */
function setSelection(sel, { source = "map", live = false } = {}) {
  const route = selRoute();
  let next = null;
  if (sel && route) {
    const ix = lineIndex(route);
    let ranges = [], leg = null;
    if (sel.whole) ranges = [[0, ix.total]];
    else if (Number.isInteger(sel.leg) && ix.legs[sel.leg]) { const L = ix.legs[sel.leg]; ranges = [[L.startM, L.endM]]; leg = sel.leg; }
    else if (sel.ranges) ranges = normRanges(sel.ranges, ix.total);
    if (ranges.length) next = { ranges, leg, whole: !!sel.whole, exact: !!sel.exact, source, ref: route.geometry.coordinates };
  }
  selection = next;
  if (!selection) selectMore = false;
  paintSelection();
  emitSelection(live ? "live" : source);
}
export function clearSelection() { if (selection || selectMore) { selection = null; selectMore = false; paintSelection(); emitSelection("clear"); } }

/** The selection for the profile: { ranges, total, exact, source, n, miles } or null. */
export function getLineSelection() {
  const sel = liveSelection();
  if (!sel) return null;
  const route = selRoute();
  const ix = lineIndex(route);
  return { ranges: sel.ranges, total: ix.total, exact: sel.exact, source: sel.source, whole: sel.whole, ...selectionStats(route, sel) };
}

/** The profile selects (or, with null, clears) exact metre ranges. live = still dragging. */
export function selectLineRanges(ranges, { live = false } = {}) {
  if (!ranges?.length) { clearSelection(); return; }
  closeLineMenu();
  setSelection({ ranges, exact: true }, { source: "profile", live });
}

/** Metres of the line's hidden anchors (ends included): where profile range ends snap. */
export function lineAnchorsM() {
  const route = selRoute();
  if (!route) return [];
  const ix = lineIndex(route);
  return [0, ...ix.legs.map((L) => L.endM)];
}

/** Sections touched, miles, transport state and what a delete would take off the route. */
function selectionStats(route, sel) {
  const legs = legsTouched(route, sel.ranges);
  const segs = route.properties.segments || [];
  const kinds = new Set(legs.map((k) => (segs[k]?.mode === "transport" ? segs[k].transport_kind || "" : null)));
  const kind = kinds.size === 1 ? [...kinds][0] : undefined; // undefined = mixed
  const len = sel.ranges.reduce((a, [x, y]) => a + (y - x), 0);
  return { n: legs.length, miles: len / MI, kind, anyTransport: [...kinds].some((k) => k != null) };
}

/** Dry run of a delete: who would go off route (shown before the user commits). */
function deletePreview() {
  const sel = liveSelection();
  const trip = TripManager.currentTrip;
  if (!sel || !trip) return [];
  const copy = structuredClone(trip);
  const res = sel.whole ? deleteLine(copy) : deleteRanges(copy, sel.ranges);
  return (res?.lost || []).map((l) => l.name || l.label);
}

/** One line for the menu / profile box: "Camp 2 goes off your route" (or ""). */
export function selectionDeleteNote() {
  const names = deletePreview();
  return names.length ? `${names.join(", ")} ${names.length === 1 ? "goes" : "go"} off your route` : "";
}

/** Run a bulk action on the selection: "transport" (kind or null) or "delete". */
export function selectionAction(act, kind = null) {
  const sel = liveSelection();
  if (!sel) return;
  if (act === "transport") setRangesTransport(kind);
  else if (act === "delete") deleteSelection();
  else if (act === "clear") clearSelection();
}

/** Mark every selected stretch as boat / shuttle / drive (kind), or hiked again (null). One undo step. */
function setRangesTransport(kind) {
  const trip = TripManager.currentTrip;
  const sel = liveSelection();
  if (!sel) return;
  const miles = sel.ranges.reduce((a, [x, y]) => a + (y - x), 0) / MI;
  snapshot(kind ? `mark ${miles.toFixed(1)} mi as ${kind}` : "hike a stretch again");
  const changed = setRangeTransport(trip, sel.ranges, kind);
  if (!changed) { undoStack.pop(); return; }
  clearSelection();
  TripManager.render();
  TripManager.save();
  showToast(kind ? `Marked ${miles.toFixed(1)} mi as ${kind}. It stays on the map but isn’t counted as hiking.` : `Counted ${miles.toFixed(1)} mi as hiking again`, { undoable: true });
}

/** Delete what is selected (Delete / Backspace, or the menu). Undoable. */
export function deleteSelection() {
  const trip = TripManager.currentTrip;
  const sel = selection;
  const route = isLineTrip(trip) ? mainRoute(trip) : null;
  if (!sel || !route || sel.ref !== route.geometry.coordinates) { clearSelection(); return; }
  closeLineMenu();
  if (sel.whole) { commitDelete("delete the line", () => deleteLine(trip)); clearSelection(); return; }
  if (sel.leg == null) {
    // Several sections or an exact range: each stretch by the section rules
    // (an end trims the line, the middle leaves a straight gap).
    const ranges = sel.ranges;
    clearSelection();
    const miles = ranges.reduce((a, [x, y]) => a + (y - x), 0) / MI;
    commitDelete(`delete ${miles.toFixed(1)} mi of the line`, () => {
      const res = deleteRanges(trip, ranges);
      // Each gap left in the middle gets a redraw point at its first anchor.
      for (const [a, b] of res?.gaps || []) deletedGaps.add(gapKey(a, b));
      return res;
    }, null, miles);
    paintRedrawPoints();
    return;
  }
  const sec = sectionAt(route, lineIndex(route).legs[sel.leg]?.startM ?? -1);
  if (!sec || sec.leg !== sel.leg) { clearSelection(); return; }
  // A middle section leaves a straight gap between its two anchors. Routing
  // between the same two anchors would only draw the deleted section again.
  if (sec.where === "middle" && isGapSection(route, sel.leg)) {
    showToast("This section is already a straight gap. Click it to redraw it or snap it to trails.");
    return;
  }
  clearSelection();
  const ends = sec.where === "middle" ? sectionEnds(route, sel.leg) : null;
  commitDelete(sec.where === "middle" ? "delete a section" : sec.where === "only" ? "delete the line" : "trim the line", () => deleteSection(trip, sel.leg));
  if (ends) {
    // Keyed by the anchors as the edited line stores them.
    const r2 = mainRoute(trip), vc = r2?.properties.vertex_coords || [];
    if (vc[sel.leg] && vc[sel.leg + 1]) deletedGaps.add(gapKey(vc[sel.leg], vc[sel.leg + 1]));
    paintRedrawPoints();
  }
}

// ---------------------------------------------------------------------------
// Redraw points: after a middle section is deleted, the anchor where the gap
// starts is marked on the map. Drawing only runs forward along the trip, so
// that is the one place a redraw of the gap can start; a tap on it starts it.
// Session memory only (the trip format has no field for "this gap was a
// delete"): after a reload the gap's menu still offers "Redraw this section".
// ---------------------------------------------------------------------------

const RP_SRC = "line-redraw-points", RP_DOT = "line-redraw-dot", RP_LABEL = "line-redraw-label";
const deletedGaps = new Set(); // "lon,lat|lon,lat" of the two anchors of a gap a delete left
const gapKey = (a, b) => `${a[0].toFixed(6)},${a[1].toFixed(6)}|${b[0].toFixed(6)},${b[1].toFixed(6)}`;
let rpPainted = "";

function redrawPointFeatures() {
  const trip = TripManager.currentTrip;
  const route = isLineTrip(trip) && !isDrawingRoute ? mainRoute(trip) : null;
  if (!route || !deletedGaps.size) return [];
  const vc = route.properties.vertex_coords || [];
  return (route.properties.segments || []).flatMap((seg, k) =>
    isGapSection(route, k) && vc[k] && vc[k + 1] && deletedGaps.has(gapKey(vc[k], vc[k + 1]))
      ? [{ type: "Feature", properties: { leg: k }, geometry: { type: "Point", coordinates: vc[k] } }]
      : []);
}

/** Draw (or clear) the redraw points. Cheap; runs on idle so undo, redraw and trip switches all keep it right. */
function paintRedrawPoints() {
  if (!map.getStyle()) return;
  const features = redrawPointFeatures();
  const key = JSON.stringify(features);
  const src = map.getSource(RP_SRC);
  if (src) { if (key !== rpPainted) { rpPainted = key; src.setData({ type: "FeatureCollection", features }); } return; }
  if (!features.length) return;
  rpPainted = key;
  const cs = getComputedStyle(document.documentElement);
  const tok = (n) => cs.getPropertyValue(n).trim();
  map.addSource(RP_SRC, { type: "geojson", data: { type: "FeatureCollection", features } });
  map.addLayer({ id: RP_DOT, type: "circle", source: RP_SRC, paint: { "circle-radius": 7, "circle-color": tok("--surface-raised"), "circle-stroke-color": tok("--accent"), "circle-stroke-width": 3 } });
  map.addLayer({
    id: RP_LABEL, type: "symbol", source: RP_SRC,
    layout: { "text-field": "Redraw from here", "text-font": MAP_FONT, "text-size": 13, "text-anchor": "left", "text-offset": [1, 0], "text-allow-overlap": true, "text-ignore-placement": true },
    paint: { "text-color": tok("--text"), "text-halo-color": tok("--surface-raised"), "text-halo-width": 2 },
  });
}

/** A section that is a straight line, not a trail: an off-trail leg or the gap a delete left. */
function isGapSection(route, leg) {
  const mode = route?.properties.segments?.[leg]?.mode;
  return mode === "manual" || mode === "straight";
}

const SNAP_FAIL = {
  no_path: "These trails don\u2019t connect in OpenStreetMap, so the section stays straight.",
  no_graph: "Trail snapping isn\u2019t available here yet, so the section stays straight.",
  cross_region: "Routes can\u2019t cross between map regions yet, so the section stays straight.",
};

/** Replace the selected straight section with the trail route between its two anchors. Undoable. */
export async function snapSelection() {
  const trip = TripManager.currentTrip;
  const sel = selection;
  const route = isLineTrip(trip) ? mainRoute(trip) : null;
  if (!sel || sel.whole || !route || sel.ref !== route.geometry.coordinates) { clearSelection(); return; }
  closeLineMenu();
  const ends = sectionEnds(route, sel.leg);
  if (!ends) { clearSelection(); return; }
  const bridge = await routeBetween(ends[0], ends[1]);
  if (TripManager.currentTrip !== trip || mainRoute(trip) !== route || selection !== sel) return; // the trip changed while routing
  if (bridge.mode !== "trail") {
    showToast(SNAP_FAIL[bridge.reason] || "One end of this section isn\u2019t on a trail, so it stays straight. Redraw it instead.");
    return;
  }
  clearSelection();
  commitDelete("snap a section to trails", () => replaceSection(trip, sel.leg, bridge), "Snapped the section to trails");
}

/** Redraw the selected section: start drawing at its first anchor; clicking the line further on rejoins it. */
function redrawSelection() {
  const route = mainRoute(TripManager.currentTrip);
  const L = selection && !selection.whole && route ? lineIndex(route).legs[selection.leg] : null;
  if (!L) return;
  clearSelection();
  startRedraw(L.startM);
}

/** Mark the selected section as a boat, shuttle or drive (kind), or as hiked again (null). Undoable. */
export function setTransport(leg, kind) {
  const trip = TripManager.currentTrip;
  const route = isLineTrip(trip) ? mainRoute(trip) : null;
  if (!route?.properties.segments?.[leg]) return;
  snapshot(kind ? `mark a section as ${kind}` : "hike a section again");
  const changed = setSectionTransport(trip, leg, kind);
  if (!changed) { undoStack.pop(); return; }
  TripManager.render();
  TripManager.save();
  showToast(kind ? `Marked as ${kind}. It stays on the map but isn\u2019t counted as hiking.` : "Counted as hiking again", { undoable: true });
}

function commitDelete(label, run, headline = null, miles = null) {
  const trip = TripManager.currentTrip;
  const route = mainRoute(trip);
  const id = route?.properties._id;
  snapshot(label);
  const res = run();
  if (!res) { undoStack.pop(); return; }
  for (const l of res.lost) lostLabels.set(l.id, l.label);
  TripManager.render();
  TripManager.save();
  if (res.removed !== "line") fetchElevationProfile(route.geometry.coordinates, id, { reuse: res.reuse });
  const ofMi = miles != null ? ` (${miles.toFixed(1)} mi)` : "";
  const parts = [headline || {
    line: "Deleted the line",
    first: `Trimmed the start of the line${ofMi}`,
    last: `Trimmed the end of the line${ofMi}`,
    middle: miles != null ? `Deleted ${miles.toFixed(1)} mi. Tap the marked point to redraw it` : "Deleted a section. Tap the marked point to redraw it",
    several: `Deleted ${miles?.toFixed(1)} mi of the line`,
  }[res.removed]];
  if (res.lost.length) {
    const names = res.lost.map((l) => l.name || l.label);
    parts.push(`${names.join(", ")} ${names.length === 1 ? "is" : "are"} off your route now`);
  }
  if (res.reattached) parts.push(`${res.reattached} stop${res.reattached === 1 ? "" : "s"} moved onto the line`);
  showToast(parts.join(". "), { undoable: true, warn: res.lost.length > 0, ms: parts.length > 1 ? 9000 : 6000 });
}

let linePopup = null;
export function closeLineMenu() { linePopup?.remove(); linePopup = null; }

function onLineClick(e) {
  const trip = TripManager.currentTrip;
  if (!isLineTrip(trip) || isDrawingRoute || isDeleteMode || isStopToolActive()) return;
  const pad = 4, bbox = [[e.point.x - pad, e.point.y - pad], [e.point.x + pad, e.point.y + pad]];
  // A redraw point starts the redraw of its gap.
  const rp = map.getLayer(RP_DOT) ? map.queryRenderedFeatures([[e.point.x - 10, e.point.y - 10], [e.point.x + 10, e.point.y + 10]], { layers: [RP_DOT, RP_LABEL].filter((id) => map.getLayer(id)) })[0] : null;
  if (rp) {
    const L = lineIndex(mainRoute(trip)).legs[rp.properties.leg];
    if (L) { closeLineMenu(); clearSelection(); startRedraw(L.startM); return; }
  }
  // The start ring opens the start's menu (Move start).
  const ring = map.getLayer("trip-chart-rings") ? map.queryRenderedFeatures([[e.point.x - 10, e.point.y - 10], [e.point.x + 10, e.point.y + 10]], { layers: ["trip-chart-rings"] }).find((f) => f.properties.ring === "start" || isLineStart(f.geometry.coordinates)) : null;
  if (ring) { clearSelection(); openStartMenu(); return; }
  // Stops and day numerals have their own clicks.
  const pointLayers = ["trip-chart-points", "trip-chart-points-minor", "trip-chart-days", "trip-gap-pins"].filter((id) => map.getLayer(id));
  if (map.queryRenderedFeatures(bbox, { layers: pointLayers }).length) return;
  const hit = map.queryRenderedFeatures(bbox, { layers: ["trip-chart-hit"].filter((id) => map.getLayer(id)) })[0];
  if (!hit) { clearSelection(); return; } // clicking elsewhere clears the selection
  const route = mainRoute(trip);
  const ix = lineIndex(route);
  const pt = [e.lngLat.lng, e.lngLat.lat];
  // On overlapping passes, take the pass in the day that was clicked.
  const plan = buildPlan(trip);
  const day = plan.days[hit.properties.day_index];
  const passes = passesNear(ix, pt, 60);
  const inDay = day ? passes.find((p) => p.m >= day.fromM - 1 && p.m <= day.toM + 1) : null;
  const at = inDay || passes[0] || nearestOnLine(ix, pt);
  const sec = sectionAt(route, at.m);
  const cur = liveSelection();
  const shift = !!e.originalEvent?.shiftKey;
  if (shift && cur && !cur.whole && sec) {
    // Shift-click: one contiguous stretch in line order, from the selection to
    // the clicked section (on overlapping passes, the pass nearest the selection).
    const lo = Math.min(...cur.ranges.map((r) => r[0])), hi = Math.max(...cur.ranges.map((r) => r[1]));
    const r = extendRangeTo(route, [lo, hi], pt);
    if (r) setSelection({ ranges: [r] });
  } else if (selectMore && cur && !cur.whole && sec) {
    // "Select more": a click adds the section, or takes it out again.
    setSelection({ ranges: toggleRange(cur.ranges, [sec.startM, sec.endM], ix.total) });
    if (!liveSelection()) return; // took the last one out: done
    selectMore = true;
  } else if (cur?.whole) setSelection({ whole: true });
  else setSelection(sec ? { leg: sec.leg } : null);
  openLineMenu(at.m, at.coord, ix, route);
}

/** "Shift-click the line" under Select more, where there is a keyboard. */
const shiftHint = () => (window.matchMedia?.("(pointer: fine)").matches ? `<span class="line-menu__hint">Or shift-click the line</span>` : "");
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** The Boat / Shuttle / Drive row. `cur`: the kind every selected stretch has ("" = transport without a kind, null = hiked, undefined = mixed). */
function transportRow(cur) {
  return `
      <div class="line-menu__row" role="group" aria-label="Not hiked">
        <span class="line-menu__label">Not hiked</span>
        <span class="seg">${TRANSPORT_KINDS.map((k) => `<button type="button" class="seg__btn" data-act="transport" data-kind="${k}" aria-pressed="${cur === k}">${TRANSPORT_LABEL[k]}</button>`).join("")}</span>
      </div>`;
}

function openLineMenu(m, coord, ix, route) {
  closeLineMenu();
  const sel = liveSelection();
  // More than one section (or an exact range): the bulk menu.
  if (sel && !sel.whole && (sel.leg == null || selectMore)) { openRangeMenu(coord, route); return; }
  const mi = (m / MI).toFixed(1);
  const loop = hav(ix.coords[0], ix.coords.at(-1)) < 60;
  const back = !route.properties.return_same_way && !loop;
  const sec = sel && !sel.whole ? sectionAt(route, m) : null;
  const gap = !!sec && isGapSection(route, sec.leg);
  const curKind = sec && route.properties.segments?.[sec.leg]?.mode === "transport" ? route.properties.segments[sec.leg].transport_kind || "" : null;
  const html = `
    <div class="line-menu" role="menu">
      <p class="line-menu__at">Mile <span class="line-menu__num">${mi}</span></p>
      <button type="button" class="line-menu__item" data-act="camp" role="menuitem">Add a camp here</button>
      ${gap
        ? `<button type="button" class="line-menu__item" data-act="redraw-section" role="menuitem">Redraw this section</button>
           <button type="button" class="line-menu__item" data-act="snap-section" role="menuitem">Snap to trails</button>`
        : `<button type="button" class="line-menu__item" data-act="redraw" role="menuitem">Redraw from here</button>`}
      ${back ? `<button type="button" class="line-menu__item" data-act="back" role="menuitem">Return the same way</button>` : ""}
      ${sec ? transportRow(curKind) : ""}
      <hr class="line-menu__sep">
      ${sel?.whole
        ? `<button type="button" class="line-menu__item line-menu__item--danger" data-act="delete-line" role="menuitem">Delete whole line</button>
           <button type="button" class="line-menu__item" data-act="select-section" role="menuitem">Select this section instead</button>`
        : `${gap && sec.where === "middle" ? "" : `<button type="button" class="line-menu__item line-menu__item--danger" data-act="delete-section" role="menuitem">Delete this section</button>`}
           ${sec ? `<button type="button" class="line-menu__item" data-act="select-more" role="menuitem">Select more${shiftHint()}</button>` : ""}
           <button type="button" class="line-menu__item" data-act="select-line" role="menuitem">Select whole line</button>`}
    </div>`;
  linePopup = new maplibregl.Popup({ className: "line-popup", closeButton: false, closeOnClick: true, maxWidth: "260px", offset: 8 })
    .setLngLat(coord).setHTML(html).addTo(map);
  linePopup.getElement().addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-act]");
    const act = btn?.dataset.act;
    if (!act) return;
    closeLineMenu();
    if (act === "transport") { const k = btn.dataset.kind; setTransport(sec.leg, btn.getAttribute("aria-pressed") === "true" ? null : k); clearSelection(); }
    else if (act === "redraw") startRedraw(m);
    else if (act === "redraw-section") redrawSelection();
    else if (act === "snap-section") snapSelection();
    else if (act === "back") returnSameWay();
    else if (act === "camp") addStopAt("camp", coord, { atM: m });
    else if (act === "delete-section") deleteSelection();
    else if (act === "delete-line") { setSelection({ whole: true }); deleteSelection(); }
    else if (act === "select-line") setSelection({ whole: true });
    else if (act === "select-section") { const s2 = sectionAt(route, m); setSelection(s2 ? { leg: s2.leg } : null); }
    else if (act === "select-more") { selectMore = true; emitSelection("map"); openRangeMenu(coord, route); }
  });
}

/**
 * The menu for several sections or an exact range: "3 sections · 7.5 mi",
 * Not hiked (Boat / Shuttle / Drive), Select more / Done, Delete (with who
 * would go off route). Snap to trails and Redraw are single-section only.
 */
function openRangeMenu(coord, route) {
  closeLineMenu();
  const sel = liveSelection();
  if (!sel) return;
  const st = selectionStats(route, sel);
  const head = sel.exact && sel.ranges.length === 1
    ? `Mile <span class="line-menu__num">${(sel.ranges[0][0] / MI).toFixed(1)}</span> – <span class="line-menu__num">${(sel.ranges[0][1] / MI).toFixed(1)}</span> · <span class="line-menu__num">${st.miles.toFixed(1)}</span> mi`
    : `${plural(st.n, "section")} · <span class="line-menu__num">${st.miles.toFixed(1)}</span> mi`;
  const note = selectionDeleteNote();
  const html = `
    <div class="line-menu" role="menu">
      <p class="line-menu__at">${head}</p>
      ${selectMore ? `<p class="line-menu__tip">Click sections to add or take them out.</p>` : ""}
      ${transportRow(st.kind)}
      <hr class="line-menu__sep">
      <button type="button" class="line-menu__item line-menu__item--danger" data-act="delete" role="menuitem">Delete ${st.n === 1 && !sel.exact ? "this section" : sel.exact ? "this stretch" : plural(st.n, "section")}${note ? `<span class="line-menu__hint">${escapeHTML(note)}</span>` : ""}</button>
      ${selectMore
        ? `<button type="button" class="line-menu__item" data-act="done" role="menuitem">Done selecting</button>`
        : `<button type="button" class="line-menu__item" data-act="select-more" role="menuitem">Select more${shiftHint()}</button>`}
      <button type="button" class="line-menu__item" data-act="clear" role="menuitem">Clear selection</button>
    </div>`;
  linePopup = new maplibregl.Popup({ className: "line-popup", closeButton: false, closeOnClick: true, maxWidth: "260px", offset: 8 })
    .setLngLat(coord).setHTML(html).addTo(map);
  linePopup.getElement().addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-act]");
    const act = btn?.dataset.act;
    if (!act) return;
    if (act === "select-more") { selectMore = true; emitSelection("map"); openRangeMenu(coord, route); return; }
    closeLineMenu();
    if (act === "transport") setRangesTransport(btn.getAttribute("aria-pressed") === "true" ? null : btn.dataset.kind);
    else if (act === "delete") deleteSelection();
    else if (act === "done") { selectMore = false; emitSelection("map"); }
    else if (act === "clear") clearSelection();
  });
}

/** True while "Select more" is on (map clicks add or remove sections). */
export const isSelectingMore = () => selectMore;

// ---------------------------------------------------------------------------
// Move the start: click the start ring → "Move start" → click the new spot.
// Off the line, the first stretch is re-routed from there to the line's first
// hidden anchor (on trails where there is a graph, else straight); on the
// line, the line simply starts there (the stretch before it goes). Stops on a
// changed stretch re-attach if the new line passes near, else go off route.
// A linked out-and-back's finish moves with its start. One undo step.
// ---------------------------------------------------------------------------

let startMove = null; // { trip, route, anchor, token, previewAt }
const MS_SRC = "line-move-start", MS_LINE = "line-move-start-line", MS_DOT = "line-move-start-dot";
const ON_LINE_PX = 10; // a click this close to the line starts the line there

/** An out-and-back or a loop ends where it starts: its one ring (drawn as the end) is the start too. */
function isLineStart(c) {
  const route = selRoute();
  return !!route && Array.isArray(c) && hav(c, route.geometry.coordinates[0]) < 5;
}

function openStartMenu() {
  closeLineMenu();
  const route = selRoute();
  if (!route) return;
  const ix = lineIndex(route);
  const linked = !!route.properties.return_same_way;
  const html = `
    <div class="line-menu" role="menu">
      <p class="line-menu__at">Start · mile <span class="line-menu__num">0.0</span></p>
      <button type="button" class="line-menu__item" data-act="move-start" role="menuitem">Move start<span class="line-menu__hint">${linked ? "Click the new spot. The finish moves with it." : "Click the new spot on the map"}</span></button>
    </div>`;
  linePopup = new maplibregl.Popup({ className: "line-popup", closeButton: false, closeOnClick: true, maxWidth: "260px", offset: 8 })
    .setLngLat(ix.coords[0]).setHTML(html).addTo(map);
  linePopup.getElement().addEventListener("click", (ev) => {
    if (!ev.target.closest("[data-act='move-start']")) return;
    closeLineMenu();
    startMoveStart();
  });
}

export const isMovingStart = () => !!startMove;

export function startMoveStart() {
  const trip = TripManager.currentTrip;
  const route = selRoute();
  if (!route || isDrawingRoute) return;
  const ix = lineIndex(route);
  startMove = { trip, route, anchor: ix.coords[ix.legs[0].b], token: 0, previewAt: null };
  map.getCanvas().style.cursor = "crosshair";
  showPlanningHint("Click the new start. Click on the line to start there. Esc cancels.");
}

function endMoveStart() {
  if (!startMove) return;
  startMove = null;
  map.getCanvas().style.cursor = "";
  hidePlanningHint();
  paintMoveStart(null);
}

/** Where a click at screen point `p` would put the start: on the line (trim) or off it (re-route). */
function startTarget(p) {
  const route = startMove.route;
  const ix = lineIndex(route);
  const ll = map.unproject(p);
  const pt = [ll.lng, ll.lat];
  // Metres per pixel here, so "on the line" means the same on screen at any zoom.
  const mpp = hav(pt, (({ lng, lat }) => [lng, lat])(map.unproject([p.x + 1, p.y])));
  const tol = Math.max(3, ON_LINE_PX * mpp);
  const passes = passesNear(ix, pt, tol);
  // An out-and-back passes twice: the way out is meant (the earliest pass).
  const on = passes.length ? passes.reduce((a, b) => (b.m < a.m ? b : a)) : null;
  if (on && on.m > 1 && on.m < ix.total - 1) return { kind: "trim", pt, m: on.m, coord: on.coord };
  return { kind: "move", pt };
}

function paintMoveStart(features) {
  if (!map.getStyle()) return;
  const data = { type: "FeatureCollection", features: features || [] };
  const src = map.getSource(MS_SRC);
  if (src) { src.setData(data); return; }
  if (!data.features.length) return;
  const cs = getComputedStyle(document.documentElement);
  const tok = (n) => cs.getPropertyValue(n).trim();
  map.addSource(MS_SRC, { type: "geojson", data });
  map.addLayer({ id: MS_LINE, type: "line", source: MS_SRC, filter: ["==", ["geometry-type"], "LineString"], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": tok("--accent"), "line-width": 3, "line-dasharray": [1.5, 1.5] } });
  map.addLayer({ id: MS_DOT, type: "circle", source: MS_SRC, filter: ["==", ["geometry-type"], "Point"], paint: { "circle-radius": 6, "circle-color": tok("--surface-raised"), "circle-stroke-color": tok("--accent"), "circle-stroke-width": 2.5 } });
}

/** Live preview: the new first stretch (routed when it can be), or the stretch a trim drops. */
async function previewMoveStart(p) {
  if (!startMove) return;
  const t = startTarget(p);
  const tok = ++startMove.token;
  if (t.kind === "trim") {
    const gone = sliceM(lineIndex(startMove.route), 0, t.m);
    paintMoveStart([
      ...(gone.length >= 2 ? [{ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: gone } }] : []),
      { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: t.coord } },
    ]);
    showPlanningHint(`Start here, at mile ${(t.m / MI).toFixed(1)}. The dashed stretch goes.`);
    return;
  }
  showPlanningHint("Click the new start. Click on the line to start there. Esc cancels.");
  // Straight to where it would join at once, then the routed path when it
  // arrives (stale answers are dropped).
  const join = startJoin(startMove.route, t.pt);
  paintMoveStart([
    { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: [t.pt, join.coord] } },
    { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: t.pt } },
  ]);
  if (startMove.busy) { startMove.pending = p; return; }
  startMove.busy = true;
  const leg = await routeBetween(t.pt, startMove.anchor);
  if (!startMove) return;
  startMove.busy = false;
  if (tok === startMove.token && leg.mode === "trail" && leg.coords?.length >= 2) {
    paintMoveStart([
      { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: leg.coords } },
      { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: t.pt } },
    ]);
  }
  if (startMove.pending) { const q = startMove.pending; startMove.pending = null; previewMoveStart(q); }
}

async function commitMoveStart(p) {
  const sm = startMove;
  if (!sm) return;
  const trip = TripManager.currentTrip;
  if (trip !== sm.trip || selRoute() !== sm.route) { endMoveStart(); return; }
  const t = startTarget(p);
  let leg = null;
  if (t.kind === "move") {
    leg = await routeBetween(t.pt, sm.anchor);
    if (startMove !== sm || TripManager.currentTrip !== trip || selRoute() !== sm.route) return; // cancelled or changed meanwhile
  }
  endMoveStart();
  const route = sm.route;
  const id = route.properties._id;
  snapshot("move the start");
  let res;
  if (t.kind === "trim") res = trimStart(trip, t.m);
  else if (leg.mode === "trail") res = moveStart(trip, { coords: leg.coords, mode: "trail", wayIds: leg.wayIds });
  else {
    // Off the trails (or no graph here): a straight line to where the line is
    // nearest, so the trail beyond it stays (at the old start: the line grows).
    const join = startJoin(route, t.pt);
    res = moveStart(trip, { coords: [t.pt, join.coord], mode: leg.mode, reason: leg.reason }, { joinM: join.m < 1 ? 0 : join.m });
  }
  if (!res) { undoStack.pop(); return; }
  for (const l of res.lost) lostLabels.set(l.id, l.label);
  TripManager.render();
  TripManager.save();
  fetchElevationProfile(route.geometry.coordinates, id, { reuse: res.reuse });
  const parts = [t.kind === "trim" ? "The line starts here now" : leg.mode === "trail" ? "Moved the start; the first stretch follows the trails" : "Moved the start; a straight line joins the line where it is nearest"];
  if (res.regenerated) parts.push("The finish moved with it");
  if (res.lost.length) { const names = res.lost.map((l) => l.name || l.label); parts.push(`${names.join(", ")} ${names.length === 1 ? "is" : "are"} off your route now`); }
  if (res.reattached) parts.push(`${res.reattached} stop${res.reattached === 1 ? "" : "s"} moved onto the new line`);
  showToast(parts.join(". "), { undoable: true, warn: res.lost.length > 0, ms: parts.length > 1 ? 9000 : 6000 });
}

function initMoveStart() {
  // Clicks while moving the start are ours alone (no menus, no day focus, no popups).
  let downAt = null;
  map.getContainer().addEventListener("mousedown", (e) => { downAt = [e.clientX, e.clientY]; }, true);
  map.getContainer().addEventListener("click", (e) => {
    if (!startMove) return;
    if (!e.target.closest(".maplibregl-canvas-container")) return;
    if (downAt && Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 4) return; // a pan, not a click
    e.stopPropagation();
    e.preventDefault();
    const r = map.getCanvas().getBoundingClientRect();
    commitMoveStart({ x: e.clientX - r.left, y: e.clientY - r.top });
  }, true);
  let raf = 0, last = null;
  map.on("mousemove", (e) => {
    if (!startMove) return;
    last = e.point;
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; if (last) previewMoveStart(last); });
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && startMove) { e.preventDefault(); endMoveStart(); } }, true);
  map.on("styledata", () => { if (startMove && !map.getSource(MS_SRC)) paintMoveStart(null); });
}

let inited = false;
export function initRouteEdit() {
  if (inited) return;
  inited = true;
  map.on("click", onLineClick);
  initMoveStart();
  // Shift + press is MapLibre's box zoom, which swallows the click: a
  // shift-click that did not move is ours (extend the selection).
  let shiftDown = null;
  map.on("mousedown", (e) => { shiftDown = e.originalEvent.shiftKey && e.originalEvent.button === 0 ? e.point : null; });
  map.on("mouseup", (e) => {
    const p = shiftDown;
    shiftDown = null;
    if (p && e.originalEvent.shiftKey && Math.hypot(e.point.x - p.x, e.point.y - p.y) < 4) onLineClick(e);
  });
  map.on("styledata", () => { if (selection && !map.getSource(SEL_SRC)) paintSelection(); });
  map.on("idle", paintRedrawPoints);
  for (const id of [RP_DOT, RP_LABEL]) {
    map.on("mouseenter", id, () => { if (!isDrawingRoute) map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", id, () => { if (!isDrawingRoute) map.getCanvas().style.cursor = ""; });
  }
  document.addEventListener("keydown", (e) => {
    if (isDrawingRoute) return; // the drawing has its own undo
    const t = e.target;
    if (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable) return;
    if (selection && !isDeleteMode && !isStopToolActive() && (e.key === "Delete" || e.key === "Backspace") && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      deleteSelection();
      return;
    }
    if (e.key === "Escape" && selectMore) { selectMore = false; closeLineMenu(); emitSelection("map"); return; }
    if (selection && e.key === "Escape") { closeLineMenu(); clearSelection(); return; }
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z") {
      if (undo()) e.preventDefault();
    }
  });
}
