/**
 * Line edits of a 1.2 trip, pure (no DOM, no map): the data side of
 * "Redraw from here", drawing on from the end, and "Return the same way".
 * route-edit.js wraps these with undo, rendering and the toast.
 *
 * redrawLine() stitches a drawn path into the line:
 *   kept legs before the cut   unchanged geometry, same leg index + offset
 *   the cut leg                trimmed at the cut
 *   new legs                   from the drawing
 *   rejoin (optional)          the old leg where the drawing came back onto
 *                              the line, trimmed; legs after it kept, their
 *                              stops keep their offsets (indices shift)
 * On an out-and-back whose way back is still fully linked to the way out
 * (every return leg is a mirror), changing the way out regenerates the whole
 * way back from the new outbound. A way back that was edited by hand is
 * never regenerated.
 * Time stops on removed legs re-attach if the new line passes within NEAR_M,
 * otherwise they lose `attach` (off route). Stops are never deleted.
 */

import {
  mainRoute, lineIndex, sliceM, locateM, resolveAttach, passesNear, nearestOnLine, buildPlan,
  isTimeStop, floorM, round6, hav, MI, NEAR_M, OVERLAP_M, TRANSPORT_KINDS, refreshHikedStats,
} from "./line-model.js";
import { gainLoss, climbCurve } from "./elevation.js";

const samePos = (a, b) => a[0] === b[0] && a[1] === b[1];
const len = (c) => { let s = 0; for (let i = 1; i < c.length; i++) s += hav(c[i - 1], c[i]); return s; };
const r1 = (v) => Math.round(v * 10) / 10;

/**
 * Legs → route geometry + 1.1/1.2 properties. Each leg: { coords, seg }
 * where seg holds mode / reason / osm_way_ids / mirror_of.
 */
function assemble(legRecs) {
  const coords = [], segments = [];
  legRecs.forEach((leg, k) => {
    const pts = leg.coords.map(round6);
    let s = coords.length - 1;
    if (s < 0 || !samePos(coords[s], pts[0])) { s = coords.length; coords.push(pts[0]); }
    for (let j = 1; j < pts.length; j++) coords.push(pts[j]);
    const seg = { mode: leg.seg.mode || "trail", from_vertex: k, to_vertex: k + 1, coord_range: [s, coords.length - 1], length_m: r1(len(pts)) };
    if (leg.seg.reason && seg.mode === "straight") seg.reason = leg.seg.reason;
    if ((seg.mode === "trail" || seg.mode === "transport") && Array.isArray(leg.seg.osm_way_ids)) seg.osm_way_ids = leg.seg.osm_way_ids;
    if (seg.mode === "transport" && TRANSPORT_KINDS.includes(leg.seg.transport_kind)) seg.transport_kind = leg.seg.transport_kind;
    if (Number.isInteger(leg.seg.mirror_of)) seg.mirror_of = leg.seg.mirror_of;
    segments.push(seg);
  });
  if (coords.length < 2 && coords.length) coords.push([...coords[0]]);
  const vertex_coords = legRecs.length ? [round6(legRecs[0].coords[0]), ...legRecs.map((l) => round6(l.coords.at(-1)))] : [];
  return {
    geometry: { type: "LineString", coordinates: coords },
    props: {
      segments,
      vertex_coords,
      vertex_snapped: vertex_coords.map((_, i) => segments[Math.min(i, segments.length - 1)]?.mode === "trail"),
      vertex_types: vertex_coords.map(() => "route"),
      main_route_distance_mi: len(coords) / MI,
    },
  };
}

/** Old leg k as a record (optionally trimmed to [m0, m1] of the old line). */
function oldLeg(ix, segs, k, m0 = null, m1 = null) {
  const L = ix.legs[k];
  const a = m0 ?? L.startM, b = m1 ?? L.endM;
  const coords = m0 == null && m1 == null ? ix.coords.slice(L.a, L.b + 1) : sliceM(ix, a, b);
  const seg = { ...(segs[k] || { mode: "trail" }) };
  if (m0 != null || m1 != null) delete seg.mirror_of; // a trimmed leg is no longer a mirror
  return { coords: coords.length >= 2 ? coords : [coords[0], coords[0]], seg, old: k };
}

/** Mirrored return legs for the outbound legs of `recs` (those without mirror_of). */
function mirrorLegs(recs) {
  const out = [];
  for (let k = recs.length - 1; k >= 0; k--) {
    if (Number.isInteger(recs[k].seg.mirror_of)) continue;
    const s = recs[k].seg;
    out.push({ coords: [...recs[k].coords].reverse(), seg: { mode: s.mode, reason: s.reason, transport_kind: s.transport_kind, osm_way_ids: s.osm_way_ids ? [...s.osm_way_ids].reverse() : undefined, mirror_of: k } });
  }
  return out;
}

/**
 * How the way back relates to the way out.
 * @returns {{ firstMirror: number, linked: boolean }} firstMirror = index of
 *   the first return leg (-1: no return); linked = the return is exactly the
 *   outbound legs reversed (nothing redrawn by hand).
 */
export function returnLink(segs) {
  const firstMirror = (segs || []).findIndex((s) => Number.isInteger(s.mirror_of));
  if (firstMirror < 0) return { firstMirror, linked: false };
  const linked = segs.length === 2 * firstMirror &&
    segs.slice(firstMirror).every((s, j) => s.mirror_of === firstMirror - 1 - j);
  return { firstMirror, linked };
}

/**
 * A time stop whose stretch of line is gone: it stays where it is, off route
 * (no `attach`, no `pass`), and is reported so the UI can say so. Shared by
 * redrawLine and deleteLine; stops are never deleted.
 */
function detachStop(f, coord, campNo) {
  const p = f.properties;
  delete p.attach;
  delete p.pass;
  f.geometry = { type: "Point", coordinates: round6(coord) };
  return { id: p._id, kind: p.type, name: p.name || "", label: p.type === "camp" ? `Camp ${campNo.get(p._id) || ""}`.trim() : "A break" };
}

/**
 * The section (stretch between two adjacent hidden anchors = one leg) under
 * metre m of the line.
 * @returns {null | { leg, startM, endM, count, where: "only"|"first"|"last"|"middle" }}
 */
export function sectionAt(route, m) {
  if (!route) return null;
  const ix = lineIndex(route);
  const L = ix.legs[locateM(ix, Math.max(0, Math.min(ix.total, m))).leg];
  if (!L) return null;
  const n = ix.legs.length;
  const where = n === 1 ? "only" : L.k === 0 ? "first" : L.k === n - 1 ? "last" : "middle";
  return { leg: L.k, startM: L.startM, endM: L.endM, count: n, where };
}

/** Coordinates of a section, for highlighting. */
export function sectionCoords(route, leg) {
  const ix = lineIndex(route);
  const L = ix.legs[leg];
  return L ? ix.coords.slice(L.a, L.b + 1) : [];
}

/** The two anchors a section joins: [from, to] ([lon, lat]). */
export function sectionEnds(route, leg) {
  const c = sectionCoords(route, leg);
  return c.length ? [c[0], c.at(-1)] : null;
}

/**
 * Delete one section of the line. Mutates the trip. Built on redrawLine so
 * stops, elevation reuse and a linked way back behave exactly as they do for
 * "Redraw from here":
 *   first / last  the line is trimmed to the neighbouring anchor
 *   middle        the anchors either side are joined by `bridge` (a drawn
 *                 leg { coords, mode, reason?, wayIds? }; the caller routes it,
 *                 and a missing bridge is a straight segment)
 *   only section  the whole line goes (deleteLine)
 * @returns {null | (redrawLine result & { removed: "first"|"last"|"middle"|"line" })}
 */
export function deleteSection(trip, leg, { bridge = null } = {}) {
  const route = mainRoute(trip);
  const L = route ? lineIndex(route).legs[leg] : null;
  if (!L) return null;
  const sec = sectionAt(route, L.startM);
  if (sec.leg !== leg) return null; // a zero-length leg can't be picked by metre
  if (sec.where === "only") { const r = deleteLine(trip); return r && { ...r, removed: "line" }; }
  let res;
  if (sec.where === "last") res = redrawLine(trip, { cutM: sec.startM, newLegs: [] });
  else if (sec.where === "first") res = redrawLine(trip, { cutM: 0, rejoinM: sec.endM, newLegs: [] });
  else {
    const ends = sectionEnds(route, leg);
    res = redrawLine(trip, { cutM: sec.startM, rejoinM: sec.endM, newLegs: [bridge?.coords?.length >= 2 ? bridge : { coords: ends, mode: "manual" }] });
  }
  return res && { ...res, removed: sec.where };
}

/**
 * Replace one section with a drawn leg between the same two anchors (a straight
 * gap snapped to trails). Stops, elevation reuse and a linked way back behave
 * as they do for "Redraw from here". Mutates the trip.
 * @param {{coords, mode, reason?, wayIds?}} leg2
 */
export function replaceSection(trip, leg, leg2) {
  const route = mainRoute(trip);
  const L = route ? lineIndex(route).legs[leg] : null;
  if (!L || !(leg2?.coords?.length >= 2)) return null;
  const sec = sectionAt(route, L.startM);
  if (sec.leg !== leg) return null;
  const res = redrawLine(trip, { cutM: sec.startM, rejoinM: sec.where === "last" || sec.where === "only" ? null : sec.endM, newLegs: [leg2] });
  return res && { ...res, removed: "replaced" };
}

/**
 * Delete the whole line. Its time stops stay where they are as off-route
 * stops (no `attach`); place stops and spurs are untouched. Mutates the trip.
 * @returns {null | { lost: [{ id, kind, name, label }], removed: "line" }}
 */
export function deleteLine(trip) {
  const route = mainRoute(trip);
  if (!route) return null;
  const rp = route.properties;
  const ix = lineIndex(route);
  const campNo = new Map(buildPlan(trip).camps.map((c) => [c.id, c.n]));
  const lost = [];
  for (const f of trip.features) {
    const p = f.properties;
    if (!isTimeStop(p) || !p.attach || (p.attach.route_id && p.attach.route_id !== rp._id)) continue;
    lost.push(detachStop(f, resolveAttach(ix, p.attach)?.coord || f.geometry.coordinates, campNo));
  }
  trip.features = trip.features.filter((f) => f !== route);
  return { lost, removed: "line", extending: false, rejoined: false, regenerated: false, returnNote: null, reattached: 0, reuse: null };
}

/**
 * Replace the line from cutM to the end (or to the rejoin point) with the
 * drawn legs. Mutates the trip.
 * @param {object} trip
 * @param {{ cutM: number, rejoinM?: number|null, newLegs: Array<{coords, mode, reason?, wayIds?}>, routing?: object }} edit
 *   rejoinM: metre on the OLD line where the drawing rejoined, or null.
 * @returns {null | { extending, rejoined, regenerated, returnNote, reattached, lost, reuse }}
 *   returnNote: null | "kept" (hand-edited way back left as it is) |
 *               "removed" (hand-edited way back was after the cut and went with it)
 *   lost: [{ id, kind, name, label }] time stops now off route
 *   reuse: null | { profile, total, spans } the old elevation profile and
 *          where it still applies: spans [{ n0, n1, o0, o1 }] map metres
 *          n0..n1 of the new line onto o0..o1 of the old one (o1 < o0 on a
 *          regenerated way back), so only the drawn legs need fetching
 */
export function redrawLine(trip, { cutM, rejoinM = null, newLegs, routing, startEdit = false }) {
  const route = mainRoute(trip);
  // newLegs may be empty for a trim: drop the line from cutM on (no rejoin), or
  // up to rejoinM (cutM 0). Nothing to draw and nothing to cut is no edit.
  if (!route || !Array.isArray(newLegs)) return null;
  if (!newLegs.length && !(rejoinM != null || (cutM > 0.5 && cutM < lineIndex(route).total - 0.5))) return null;
  const rp = route.properties;
  const ix = lineIndex(route);
  const segs = rp.segments || [];
  const total = ix.total;
  const extending = cutM >= total - 0.5;
  const { firstMirror, linked } = returnLink(segs);
  const outN = firstMirror < 0 ? ix.legs.length : firstMirror; // outbound legs
  const cut = locateM(ix, Math.min(cutM, total));
  const cutLeg = extending ? ix.legs.length - 1 : cut.leg;
  const cutOff = extending ? ix.legs.at(-1).len : cut.offset_m;
  const rj = rejoinM != null ? locateM(ix, rejoinM) : null;
  const hasReturn = !!rp.return_same_way && firstMirror >= 0;
  // A start edit (move / trim the start) that rejoins right at the turnaround
  // still only changed the way out: a linked way back follows it.
  const rjOut = !rj || rj.leg < outN || (startEdit && rj.leg === outN && rj.offset_m < 0.5);
  const outboundEdit = hasReturn && !extending && cutLeg < outN && rjOut;
  const regenerate = outboundEdit && linked;
  const returnNote = outboundEdit && !linked ? (rj ? "kept" : "removed") : null;

  // Stops as they stand on the old line.
  const oldStops = trip.features
    .filter((f) => isTimeStop(f.properties) && f.properties.attach && (!f.properties.attach.route_id || f.properties.attach.route_id === rp._id))
    .map((f) => ({ f, at: { ...f.properties.attach }, coord: resolveAttach(ix, f.properties.attach)?.coord || f.geometry.coordinates, pass: f.properties.pass }));
  const campNo = new Map(buildPlan(trip).camps.map((c) => [c.id, c.n]));

  // 1. Kept legs before the cut (+ the trimmed cut leg).
  const recs = [];
  const keeps = []; // { old, leg, lo, hi }: old leg offsets [lo, hi] live on new leg `leg`
  const keep = (old, lo, hi) => keeps.push({ old, leg: recs.length, lo, hi });
  for (let k = 0; k < cutLeg; k++) { keep(k, 0, ix.legs[k].len); recs.push(oldLeg(ix, segs, k)); }
  if (cutOff >= ix.legs[cutLeg].len - 0.5) { keep(cutLeg, 0, ix.legs[cutLeg].len); recs.push(oldLeg(ix, segs, cutLeg)); }
  else if (cutOff > 0.5) { keep(cutLeg, 0, cutOff); recs.push(oldLeg(ix, segs, cutLeg, ix.legs[cutLeg].startM, cutM)); }
  const newStartM = recs.reduce((s, r) => s + len(r.coords), 0);

  // 2. The drawn legs (pinned exactly to the cut and the rejoin points).
  const cutPt = sliceM(ix, cutM, cutM)[0];
  newLegs.forEach((l, j) => {
    const c = l.coords.slice();
    // A new start begins where it was drawn, not at the old start.
    if (j === 0 && !startEdit && hav(c[0], cutPt) > 0.5) c.unshift(cutPt);
    recs.push({ coords: c, seg: { mode: l.mode, reason: l.reason, osm_way_ids: l.wayIds } });
  });

  // 3. Rejoin: the rest of the old line from there on (when the way back
  //    will be regenerated, only the rest of the way out).
  if (rj) {
    const last = recs.at(-1); // none when the start of the line is trimmed off
    const rjPt = sliceM(ix, rejoinM, rejoinM)[0];
    if (last && hav(last.coords.at(-1), rjPt) > 0.5) last.coords.push(rjPt);
    const L = ix.legs[rj.leg];
    const stop = regenerate ? outN : ix.legs.length;
    if (rj.leg >= stop) { /* rejoined at the turnaround: the way back is regenerated */ }
    else if (rj.offset_m < 0.5) { keep(rj.leg, 0, L.len); recs.push(oldLeg(ix, segs, rj.leg)); } // a joint: the whole leg, links intact
    else if (L.len - rj.offset_m > 0.5) { keep(rj.leg, rj.offset_m, L.len); recs.push(oldLeg(ix, segs, rj.leg, rejoinM, L.endM)); }
    for (let k = rj.leg + 1; k < stop; k++) { keep(k, 0, ix.legs[k].len); recs.push(oldLeg(ix, segs, k)); }
  }
  // Mirror links on kept return legs survive only while their outbound leg
  // is kept whole.
  const whole = new Map(keeps.filter((q) => q.lo === 0 && q.hi >= ix.legs[q.old].len - 1e-6).map((q) => [q.old, q.leg]));
  for (const r of recs) if (Number.isInteger(r.seg.mirror_of)) {
    if (whole.has(r.seg.mirror_of)) r.seg.mirror_of = whole.get(r.seg.mirror_of); else delete r.seg.mirror_of;
  }
  // 4. A linked way back follows the new way out.
  const nOut = recs.length;
  if (regenerate) recs.push(...mirrorLegs(recs));

  // 5. Write the new line.
  const built = assemble(recs);
  route.geometry = built.geometry;
  Object.assign(rp, built.props);
  const oldProfile = Array.isArray(rp.elevation_profile) && rp.elevation_profile.length >= 2 ? rp.elevation_profile : null;
  delete rp.elevation_profile; delete rp.elevation_gain_ft; delete rp.elevation_loss_ft; delete rp.elevation_source; delete rp._climb_ft;
  if (routing) rp.routing = routing;
  if (recs.some((r) => Number.isInteger(r.seg.mirror_of))) rp.return_same_way = true; else delete rp.return_same_way;
  const nix = lineIndex(route);
  // Where the old elevation profile still describes the new line.
  const spans = [];
  for (const q of keeps) {
    const o = ix.legs[q.old].startM, L = nix.legs[q.leg];
    spans.push({ n0: L.startM, n1: L.endM, o0: o + q.lo, o1: o + q.hi });
    if (regenerate) { const B = nix.legs[2 * nOut - 1 - q.leg]; spans.push({ n0: B.startM, n1: B.endM, o0: o + q.hi, o1: o + q.lo }); }
  }
  const reuse = oldProfile ? { profile: oldProfile, total, spans } : null;
  const newFirstMirror = rp.segments.findIndex((s) => Number.isInteger(s.mirror_of));
  const turnM = newFirstMirror >= 0 ? nix.legs[newFirstMirror].startM : Infinity;

  // 6. Stops: keep, shift, re-attach or flag.
  // 0.15 m forgives offsets saved rounded up past the leg end (older trips).
  const place = (old, off) => keeps.find((q) => q.old === old && off >= q.lo - 0.15 && off <= q.hi + 0.15);
  const lost = [];
  let reattached = 0;
  for (const s of oldStops) {
    const { leg, offset_m } = s.at;
    const p = s.f.properties;
    const wasReturn = firstMirror >= 0 && leg >= firstMirror;
    if (!(regenerate && wasReturn)) {
      const q = place(leg, offset_m);
      if (q) { p.attach = { route_id: rp._id, leg: q.leg, offset_m: floorM(Math.max(0, Math.min(q.hi, offset_m) - q.lo)) }; continue; }
    } else {
      // On the regenerated way back: the same spot on the mirror of the kept
      // outbound leg, when that stretch of the way out survived.
      const o = segs[leg].mirror_of;
      const y = ix.legs[o].len - offset_m; // offset on the outbound leg
      const q = place(o, y);
      if (q) { p.attach = { route_id: rp._id, leg: 2 * nOut - 1 - q.leg, offset_m: floorM(Math.max(0, q.hi - Math.min(q.hi, y))) }; continue; }
    }
    const near = passesNear(nix, s.coord, NEAR_M);
    if (near.length) {
      // Only passes about as close as the nearest compete (not the next switchback).
      const d0 = Math.min(...near.map((n) => n.d));
      const cands = near.filter((n) => n.d <= d0 + OVERLAP_M);
      const pick = wasReturn || s.pass === "back"
        ? (cands.filter((n) => n.m >= turnM - 1).at(-1) || cands.at(-1))
        : (cands.find((n) => n.m >= newStartM - 1 && n.m <= turnM + 1) || cands.find((n) => n.m >= newStartM - 1) || cands[0]);
      p.attach = { route_id: rp._id, ...locateM(nix, pick.m) };
      reattached++;
    } else {
      lost.push(detachStop(s.f, s.coord, campNo));
    }
  }
  return { extending, rejoined: !!rj, regenerated: regenerate, returnNote, reattached, lost, reuse };
}

/**
 * Append the way back: every outbound leg reversed, linked by mirror_of.
 * The elevation profile (evenly spaced by distance) is mirrored in full: the
 * way back climbs what the way out descended.
 * @returns {boolean} false when there is no line or it already returns
 */
export function appendReturn(trip) {
  const route = mainRoute(trip);
  if (!route || route.properties.return_same_way) return false;
  const ix = lineIndex(route);
  const rp = route.properties;
  const segs = rp.segments || [];
  const recs = ix.legs.map((L) => oldLeg(ix, segs, L.k));
  const built = assemble([...recs, ...mirrorLegs(recs)]);
  const prof = rp.elevation_profile;
  route.geometry = built.geometry;
  Object.assign(rp, built.props);
  rp.return_same_way = true;
  if (Array.isArray(prof) && prof.length >= 2) {
    const cv = climbCurve(rp); // of the way out, before the profile doubles
    rp.elevation_profile = [...prof, ...[...prof].reverse().slice(1)];
    // 3DEP figures were counted on a finer series than the stored profile:
    // the way back climbs what the way out lost, so both become their sum,
    // and the climb curve (what per-day figures are read from) continues the
    // same way: the way back gains what the way out lost, and the reverse.
    const dem = rp.elevation_source === "usgs-3dep" || rp.elevation_source === "mixed";
    if (dem && cv) {
      const gE = cv.gain.at(-1), lE = cv.loss.at(-1);
      rp.elevation_gain_ft = rp.elevation_loss_ft = gE + lE;
      rp._climb_ft = {
        gain: [...cv.gain, ...[...cv.loss].reverse().slice(1).map((v) => gE + lE - v)],
        loss: [...cv.loss, ...[...cv.gain].reverse().slice(1).map((v) => gE + lE - v)],
      };
    } else {
      // Counted on the stored profile itself: no finer data to carry over.
      const { gain, loss } = gainLoss(rp.elevation_profile);
      rp.elevation_gain_ft = gain; rp.elevation_loss_ft = loss;
      delete rp._climb_ft;
    }
  }
  return true;
}

/**
 * Move a time stop (camp or break) to metre `m` of the line, on whichever pass
 * that metre belongs to. The stop keeps its id, name and notes; its pass label
 * is recomputed by syncLineTrip. Returns false when there is nothing to move.
 */
export function moveStopAlong(trip, id, m) {
  const route = mainRoute(trip);
  const f = trip.features.find((x) => x.properties?._id === id);
  if (!route || !f || !isTimeStop(f.properties)) return false;
  const ix = lineIndex(route);
  const at = locateM(ix, Math.max(0, Math.min(ix.total, m)));
  f.properties.attach = { route_id: route.properties._id, ...at };
  f.geometry = { type: "Point", coordinates: round6(resolveAttach(ix, at).coord) };
  delete f.properties.pass;
  return true;
}

// ---------------------------------------------------------------------------
// Ranges of the line: split at exact metres, act on the legs in between
// ---------------------------------------------------------------------------

/** A cut this close to an existing anchor (or an end of the line) uses that anchor. */
export const SPLIT_SNAP_M = 1;

/** The leg under metre m and the raw offset into it (a joint belongs to the leg that starts there). */
function legAtM(ix, m) {
  const L = ix.legs.find((l) => m < l.endM - 1e-6) || ix.legs.at(-1);
  return { k: L.k, off: Math.max(0, Math.min(L.len, m - L.startM)) };
}

/**
 * Insert hidden anchors at metres `ms` of the line, so a range can be acted on
 * exactly. The geometry is unchanged (each cut adds one interpolated vertex);
 * every piece keeps its leg's segment record (mode, reason, transport kind,
 * OSM way ids: a split trail leg keeps the full list on both pieces).
 * A cut on a leg of a mirrored pair (a linked way back) is mirrored on the
 * other leg, so the link survives. Time stops keep their physical spot (offset
 * rounded down, never past the new leg's end). Elevation is kept: the line's
 * length does not change. Mutates the trip.
 * @returns {number} how many anchors were added (0: nothing changed)
 */
export function splitLine(trip, ms) {
  const route = mainRoute(trip);
  if (!route || !Array.isArray(ms) || !ms.length) return 0;
  const rp = route.properties;
  const ix = lineIndex(route);
  const segs = rp.segments || [];
  if (!segs.length) return 0;
  const cuts = ix.legs.map(() => []);
  const addCut = (k, off) => {
    const L = ix.legs[k];
    if (!L || off <= SPLIT_SNAP_M || off >= L.len - SPLIT_SNAP_M) return;
    if (cuts[k].some((o) => Math.abs(o - off) < SPLIT_SNAP_M)) return;
    cuts[k].push(off);
  };
  for (const m of ms) {
    if (!(m > SPLIT_SNAP_M && m < ix.total - SPLIT_SNAP_M)) continue;
    const at = legAtM(ix, m);
    addCut(at.k, at.off);
  }
  // Mirrored pairs are cut at the same physical spots.
  const pairs = segs.flatMap((s, r) => (Number.isInteger(s.mirror_of) && ix.legs[s.mirror_of] && Math.abs(ix.legs[s.mirror_of].len - ix.legs[r].len) < 1 ? [[s.mirror_of, r]] : []));
  const snap = cuts.map((c) => c.slice());
  for (const [o, r] of pairs) {
    for (const x of snap[o]) addCut(r, ix.legs[r].len - x);
    for (const y of snap[r]) addCut(o, ix.legs[o].len - y);
  }
  const added = cuts.reduce((a, c) => a + c.length, 0);
  if (!added) return 0;

  const recs = [];
  const pieces = ix.legs.map(() => []); // per old leg: [{ leg (new index), lo, hi }]
  for (const L of ix.legs) {
    const offs = [0, ...cuts[L.k].sort((a, b) => a - b), L.len];
    for (let j = 0; j + 1 < offs.length; j++) {
      const rec = offs.length === 2 ? oldLeg(ix, segs, L.k) : oldLeg(ix, segs, L.k, L.startM + offs[j], L.startM + offs[j + 1]);
      rec.seg = { ...(segs[L.k] || { mode: "trail" }) }; // mirror_of is re-indexed below
      pieces[L.k].push({ leg: recs.length, lo: offs[j], hi: offs[j + 1] });
      recs.push(rec);
    }
  }
  for (const L of ix.legs) {
    const o = segs[L.k]?.mirror_of;
    if (!Number.isInteger(o)) continue;
    const P = pieces[L.k], Q = pieces[o] || [];
    P.forEach((p, i) => {
      const s = recs[p.leg].seg;
      if (Q.length === P.length) s.mirror_of = Q[Q.length - 1 - i].leg; else delete s.mirror_of;
    });
  }
  const built = assemble(recs);
  route.geometry = built.geometry;
  Object.assign(rp, built.props);
  refreshHikedStats(route);
  const nix = lineIndex(route);
  // Time stops: the same spot, on the piece that holds it.
  for (const f of trip.features) {
    const p = f.properties;
    if (!isTimeStop(p) || !p.attach || (p.attach.route_id && p.attach.route_id !== rp._id)) continue;
    const P = pieces[p.attach.leg];
    if (!P) continue;
    const off = Math.max(0, Math.min(ix.legs[p.attach.leg].len, p.attach.offset_m || 0));
    const q = P.find((x) => off < x.hi - 1e-6) || P.at(-1);
    p.attach = { ...p.attach, route_id: p.attach.route_id || rp._id, leg: q.leg, offset_m: Math.min(floorM(off - q.lo), floorM(nix.legs[q.leg].len)) };
    if (p.attach.offset_m < 0) p.attach.offset_m = 0;
  }
  return added;
}

/**
 * Legs lying inside the metre ranges [[m0, m1], …] of the line (within
 * SPLIT_SNAP_M; zero-length legs ignored), in line order.
 */
export function legsInRanges(route, ranges) {
  const ix = lineIndex(route);
  return ix.legs.filter((L) => L.len > 0.05 && ranges.some(([a, b]) => L.startM >= a - SPLIT_SNAP_M && L.endM <= b + SPLIT_SNAP_M)).map((L) => L.k);
}

/** Legs touched by the ranges (at least partly inside), in line order. */
export function legsTouched(route, ranges) {
  const ix = lineIndex(route);
  return ix.legs.filter((L) => L.len > 0.05 && ranges.some(([a, b]) => Math.min(L.endM, b) - Math.max(L.startM, a) > SPLIT_SNAP_M)).map((L) => L.k);
}

/** Sorted, merged, clamped copy of metre ranges (empty ones dropped). */
export function normRanges(ranges, total) {
  const rs = (ranges || []).map(([a, b]) => [Math.max(0, Math.min(a, b)), Math.min(total, Math.max(a, b))]).filter(([a, b]) => b - a > 0.5).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const r of rs) { const last = out.at(-1); if (last && r[0] <= last[1] + SPLIT_SNAP_M) last[1] = Math.max(last[1], r[1]); else out.push([...r]); }
  return out;
}

/** Ranges plus or minus one range (the "Select more" toggle). */
export function toggleRange(ranges, [a, b], total) {
  const rs = normRanges(ranges, total);
  const covered = rs.some(([x, y]) => x <= a + SPLIT_SNAP_M && y >= b - SPLIT_SNAP_M);
  if (!covered) return normRanges([...rs, [a, b]], total);
  const out = [];
  for (const [x, y] of rs) {
    if (y <= a || x >= b) { out.push([x, y]); continue; }
    if (x < a) out.push([x, a]);
    if (y > b) out.push([b, y]);
  }
  return normRanges(out, total);
}

/**
 * Shift-click: grow the selection [s0, s1] to the section under point p, as
 * one contiguous stretch in line order. Where passes overlap (an
 * out-and-back), the pass nearest the selection in line order is meant.
 * @returns {[number, number] | null}
 */
export function extendRangeTo(route, [s0, s1], p, radius = 60) {
  const ix = lineIndex(route);
  let passes = passesNear(ix, p, radius);
  if (!passes.length) passes = [{ m: nearestOnLine(ix, p).m, d: 0 }];
  const d0 = Math.min(...passes.map((q) => q.d));
  const cands = passes.filter((q) => q.d <= d0 + OVERLAP_M);
  const gap = (m) => (m < s0 ? s0 - m : m > s1 ? m - s1 : 0);
  const pick = cands.reduce((best, q) => (gap(q.m) < gap(best.m) ? q : best), cands[0]);
  const sec = sectionAt(route, pick.m);
  return sec ? [Math.min(s0, sec.startM), Math.max(s1, sec.endM)] : null;
}

/** Mark legs (and their mirrors) as transport `kind`, or hiked again (null). Returns the changed legs. */
function applyTransport(route, legs, kind) {
  const segs = route.properties.segments;
  const all = new Set();
  for (const leg of legs) {
    if (!segs[leg]) continue;
    all.add(leg);
    segs.forEach((s, k) => { if (s.mirror_of === leg) all.add(k); });
    if (Number.isInteger(segs[leg].mirror_of)) all.add(segs[leg].mirror_of);
  }
  const changed = [];
  for (const k of all) {
    const s = segs[k];
    if (kind) {
      if (s.mode === "transport" && s.transport_kind === kind) continue;
      s.mode = "transport"; s.transport_kind = kind; delete s.reason;
    } else {
      if (s.mode !== "transport") continue;
      s.mode = Array.isArray(s.osm_way_ids) && s.osm_way_ids.length ? "trail" : "manual";
      delete s.transport_kind;
    }
    changed.push(k);
  }
  if (!changed.length) return null;
  const vs = route.properties.vertex_snapped;
  if (Array.isArray(vs)) changed.forEach((k) => { vs[k + 1] = segs[k].mode === "trail"; });
  refreshHikedStats(route, { reset: true });
  return changed.sort((a, b) => a - b);
}

/**
 * Mark exact metre ranges of the line as transport (kind) or hiked again
 * (null). The line is split at the range ends only where a leg there would
 * change (no needless anchors); a linked way back follows. Mutates the trip.
 * @returns {number[]|null} the legs changed (indices after the split)
 */
export function setRangeTransport(trip, ranges, kind) {
  const route = mainRoute(trip);
  if (!route?.properties.segments?.length || (kind != null && !TRANSPORT_KINDS.includes(kind))) return null;
  let ix = lineIndex(route);
  const rs = normRanges(ranges, ix.total);
  if (!rs.length) return null;
  const segs = route.properties.segments;
  const differs = (k) => (kind ? !(segs[k]?.mode === "transport" && segs[k]?.transport_kind === kind) : segs[k]?.mode === "transport");
  const cutAt = rs.flat().filter((m) => differs(legAtM(ix, Math.min(m, ix.total - 1e-3)).k) || differs(legAtM(ix, Math.max(0, m - 1e-3)).k));
  // Nothing would change: leave the line (and its anchors) alone.
  if (!legsTouched(route, rs).some(differs)) return null;
  splitLine(trip, cutAt);
  const changed = applyTransport(route, legsInRanges(route, rs), kind);
  return changed;
}

/** Mark section `leg` as transport (kind) or hiked again (null); see setRangeTransport. */
export function setSectionTransport(trip, leg, kind) {
  const route = mainRoute(trip);
  const segs = route?.properties.segments;
  if (!segs?.[leg] || (kind != null && !TRANSPORT_KINDS.includes(kind))) return null;
  return applyTransport(route, [leg], kind);
}

/** Compose elevation reuse: `b` maps the newest line onto the middle one, `a` the middle one onto the oldest. */
function composeReuse(a, b) {
  if (!a || !b) return a || null;
  const spans = [];
  for (const s of b.spans) {
    const dir = s.o1 >= s.o0 ? 1 : -1;
    const lo = Math.min(s.o0, s.o1), hi = Math.max(s.o0, s.o1);
    for (const t of a.spans) {
      const x0 = Math.max(lo, t.n0), x1 = Math.min(hi, t.n1);
      if (x1 - x0 < 0.5) continue;
      const toNew = (x) => s.n0 + ((dir > 0 ? x - s.o0 : s.o0 - x) / Math.max(1e-9, hi - lo)) * (s.n1 - s.n0);
      const toOld = (x) => t.o0 + ((x - t.n0) / Math.max(1e-9, t.n1 - t.n0)) * (t.o1 - t.o0);
      const n0 = toNew(dir > 0 ? x0 : x1), n1 = toNew(dir > 0 ? x1 : x0);
      spans.push({ n0, n1, o0: toOld(dir > 0 ? x0 : x1), o1: toOld(dir > 0 ? x1 : x0) });
    }
  }
  return { profile: a.profile, total: a.total, spans: spans.sort((x, y) => x.n0 - y.n0) };
}

/**
 * Delete exact metre ranges of the line, by the single-section rules: a range
 * at an end trims the line, one in the middle leaves a straight `manual` gap
 * between its ends, the whole line goes with deleteLine. Stops are never
 * deleted (re-attached within NEAR_M, else off route). Ranges are removed from
 * the far end first so the nearer ones keep their metres. Mutates the trip.
 * @returns {null | { removed, lost, reattached, regenerated, reuse, gaps: [[from, to]] }}
 */
export function deleteRanges(trip, ranges) {
  const route = mainRoute(trip);
  if (!route) return null;
  const ix = lineIndex(route);
  const rs = normRanges(ranges, ix.total);
  if (!rs.length) return null;
  const E = SPLIT_SNAP_M + 0.5;
  if (rs.length === 1 && rs[0][0] <= E && rs[0][1] >= ix.total - E) return deleteLine(trip);
  const out = { removed: null, lost: [], reattached: 0, regenerated: false, reuse: null, gaps: [] };
  const kinds = new Set();
  let first = true;
  for (const [a, b] of [...rs].reverse()) {
    const r = mainRoute(trip);
    if (!r) break;
    const total = lineIndex(r).total;
    const startIx = lineIndex(r);
    let res;
    if (a <= E && b >= total - E) { res = deleteLine(trip); kinds.add("line"); }
    else if (a <= E) { res = redrawLine(trip, { cutM: 0, rejoinM: b, newLegs: [] }); kinds.add("first"); }
    else if (b >= total - E) { res = redrawLine(trip, { cutM: a, newLegs: [] }); kinds.add("last"); }
    else {
      const ends = [sliceM(startIx, a, a)[0], sliceM(startIx, b, b)[0]].map(round6);
      res = redrawLine(trip, { cutM: a, rejoinM: b, newLegs: [{ coords: ends, mode: "manual" }] });
      if (res) out.gaps.push(ends);
      kinds.add("middle");
    }
    if (!res) continue;
    out.lost.push(...res.lost.filter((l) => !out.lost.some((x) => x.id === l.id)));
    out.reattached += res.reattached || 0;
    out.regenerated = out.regenerated || !!res.regenerated;
    out.reuse = first ? res.reuse : composeReuse(out.reuse, res.reuse);
    first = false;
    if (kinds.has("line")) break;
  }
  if (first) return null;
  out.removed = kinds.has("line") ? "line" : kinds.size === 1 ? [...kinds][0] : "several";
  return out;
}

// ---------------------------------------------------------------------------
// The start of the line: move it, trim it, draw on before it
// ---------------------------------------------------------------------------

/**
 * Move the start of the line. `leg` ({ coords, mode, reason?, wayIds? }) runs
 * from the new start to the line's first hidden anchor (the end of leg 0), or
 * to metre `joinM` of the first leg (0 = the old start: the line is extended
 * backwards); the rest of the line is untouched. Stops on the old first stretch re-attach
 * if the new one passes near them, else go off route. On a linked
 * out-and-back the finish moves with the start. Mutates the trip.
 */
export function moveStart(trip, leg, { joinM = null } = {}) {
  const route = mainRoute(trip);
  if (!route || !(leg?.coords?.length >= 2)) return null;
  const ix = lineIndex(route);
  // joinM: the new stretch joins the line there instead (a straight start
  // joins where the line is nearest, so the trail beyond it is kept).
  const rejoinM = joinM != null ? Math.max(0, Math.min(ix.legs[0].endM, joinM)) : ix.legs[0].endM;
  return redrawLine(trip, { cutM: 0, rejoinM, newLegs: [leg], startEdit: true });
}

/**
 * Where a new start off the line joins it: the nearest point of the first leg
 * (metre and coordinate). 0 means the old start (the line grows backwards).
 */
export function startJoin(route, p) {
  const ix = lineIndex(route);
  const L = ix.legs[0];
  if (!L) return null;
  const kx = Math.cos((p[1] * Math.PI) / 180) * 111320, ky = 110574;
  let best = { m: 0, coord: ix.coords[0], d: Infinity };
  for (let i = L.a + 1; i <= L.b; i++) {
    const a = ix.coords[i - 1], b = ix.coords[i];
    const ax = (a[0] - p[0]) * kx, ay = (a[1] - p[1]) * ky, bx = (b[0] - p[0]) * kx, by = (b[1] - p[1]) * ky;
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    const t = l2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0;
    const d = Math.hypot(ax + t * dx, ay + t * dy);
    if (d < best.d) {
      const m = ix.cum[i - 1] + t * (ix.cum[i] - ix.cum[i - 1]);
      best = { m, coord: [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])], d };
    }
  }
  return best;
}

/** Start the line further along, at metre m (the stretch before it goes). */
export function trimStart(trip, m) {
  const route = mainRoute(trip);
  if (!route) return null;
  const ix = lineIndex(route);
  if (!(m > SPLIT_SNAP_M && m < ix.total - SPLIT_SNAP_M)) return null;
  return redrawLine(trip, { cutM: 0, rejoinM: m, newLegs: [], startEdit: true });
}

/**
 * Draw on before the start: `newLegs` in walking order, the last ending at the
 * current start. Every existing leg keeps its geometry and segment; stops shift
 * by the number of new legs. On a linked out-and-back the way back is
 * regenerated, so the finish moves out with the start. Mutates the trip.
 * @returns {null | { added, regenerated, reuse }}
 */
export function prependLegs(trip, newLegs) {
  const route = mainRoute(trip);
  if (!route || !Array.isArray(newLegs) || !newLegs.length) return null;
  const rp = route.properties;
  const ix = lineIndex(route);
  const segs = rp.segments || [];
  const { firstMirror, linked } = returnLink(segs);
  const regenerate = linked && !!rp.return_same_way;
  const n = newLegs.length;
  const start = ix.coords[0];
  const recs = newLegs.map((l, j) => {
    const c = l.coords.slice();
    if (j === n - 1 && hav(c.at(-1), start) > 0.5) c.push(start);
    return { coords: c, seg: { mode: l.mode, reason: l.reason, osm_way_ids: l.wayIds } };
  });
  const keepN = regenerate ? firstMirror : ix.legs.length;
  for (let k = 0; k < keepN; k++) {
    const r = oldLeg(ix, segs, k);
    if (Number.isInteger(r.seg.mirror_of)) r.seg.mirror_of += n;
    recs.push(r);
  }
  if (regenerate) recs.push(...mirrorLegs(recs));
  const oldProfile = Array.isArray(rp.elevation_profile) && rp.elevation_profile.length >= 2 ? rp.elevation_profile : null;
  const built = assemble(recs);
  route.geometry = built.geometry;
  Object.assign(rp, built.props);
  delete rp.elevation_profile; delete rp.elevation_gain_ft; delete rp.elevation_loss_ft; delete rp.elevation_source; delete rp._climb_ft;
  if (recs.some((r) => Number.isInteger(r.seg.mirror_of))) rp.return_same_way = true; else delete rp.return_same_way;
  for (const f of trip.features) {
    const p = f.properties;
    if (!isTimeStop(p) || !p.attach || (p.attach.route_id && p.attach.route_id !== rp._id) || !Number.isInteger(p.attach.leg)) continue;
    p.attach = { ...p.attach, route_id: rp._id, leg: p.attach.leg + n };
  }
  const nix = lineIndex(route);
  const P = nix.legs[n].startM;
  // The old line, whole, now runs from P (a regenerated way back is the old one plus the new legs mirrored).
  const reuse = oldProfile ? { profile: oldProfile, total: ix.total, spans: [{ n0: P, n1: P + ix.total, o0: 0, o1: ix.total }] } : null;
  refreshHikedStats(route);
  return { added: n, regenerated: regenerate, reuse, lost: [], reattached: 0 };
}
