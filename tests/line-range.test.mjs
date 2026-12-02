// line-edit.js: splitting the line at exact metres, range actions (transport,
// delete), contiguous selection across overlapping passes, and the start of
// the line (move, trim, draw on before it).
import { test, assert, near, pt, makeLine, makeTrip, point, drawnLegs } from "./helpers.mjs";
import * as M from "../line-model.js";
import {
  splitLine, legsInRanges, normRanges, toggleRange, extendRangeTo, setRangeTransport, deleteRanges,
  moveStart, trimStart, prependLegs, appendReturn, returnLink,
} from "../line-edit.js";

/** Metres in one "1 km" leg of the test world (hav vs. the flat grid: about 998.9). */
const K = M.lineIndex(makeLine([[0, 0], [1, 0]])).total;
const km = (x) => x * K;
const attachAt = (ix, m) => ({ route_id: "R", ...M.locateM(ix, m) });
const get = (trip, id) => trip.features.find((f) => f.properties._id === id);
/** Where a stop's attach puts it on the line now. */
const spot = (trip, id) => M.resolveAttach(M.lineIndex(M.mainRoute(trip)), get(trip, id).properties.attach);

/** 4 km east in four 1 km legs (trail, with way ids); camps at 0.5, 1.5, 2.5 (break), 3.5 km. */
function fourLegs() {
  const route = makeLine([[0, 0], [1, 0], [2, 0], [3, 0], [4, 0]]);
  route.properties.segments.forEach((s, k) => { s.osm_way_ids = [100 + k, 200 + k]; });
  const trip = makeTrip([route]);
  const ix = M.lineIndex(route);
  trip.features.push(
    point("C0", { type: "camp", attach: attachAt(ix, km(0.5)) }, pt(0.5)),
    point("C1", { type: "camp", attach: attachAt(ix, km(1.5)) }, pt(1.5)),
    point("B2", { type: "break", attach: attachAt(ix, km(2.5)) }, pt(2.5)),
    point("C3", { type: "camp", attach: attachAt(ix, km(3.5)) }, pt(3.5)),
  );
  M.syncLineTrip(trip);
  return { trip, route };
}

/** 3 km out (three legs) and the linked way back; camp at 1.2 km out and 4.5 km (1.5 km from the end of the way out, on the way back). */
function outAndBack() {
  const route = makeLine([[0, 0], [1, 0], [2, 0], [3, 0]]);
  const trip = makeTrip([route]);
  appendReturn(trip);
  const ix = M.lineIndex(route);
  trip.features.push(
    point("O", { type: "camp", attach: attachAt(ix, km(1.2)) }, pt(1.2)),
    point("K", { type: "camp", attach: attachAt(ix, km(4.5)) }, pt(1.5)),
  );
  M.syncLineTrip(trip);
  return { trip, route };
}

const coordsOf = (trip, ids) => Object.fromEntries(ids.map((id) => [id, spot(trip, id).coord]));
const sameSpots = (before, trip, tol = 0.3) => {
  for (const [id, c] of Object.entries(before)) near(M.hav(c, spot(trip, id).coord), 0, tol, `${id} stays put`);
};

// ---- splitting ---------------------------------------------------------------

test("splitLine at an arbitrary metre: geometry, lengths, routed metadata, stops before/after", () => {
  const { trip, route } = fourLegs();
  const old = route.geometry.coordinates.map((c) => M.round6(c).join(","));
  const total0 = M.lineIndex(route).total;
  const spots = coordsOf(trip, ["C0", "C1", "B2", "C3"]);
  assert.equal(splitLine(trip, [km(1.2345)]), 1);
  const segs = route.properties.segments;
  assert.equal(segs.length, 5);
  const ix = M.lineIndex(route);
  near(ix.total, total0, 0.3, "line length unchanged");
  // Every original vertex is still there, in order; one vertex added.
  const now = route.geometry.coordinates.map((c) => c.join(","));
  assert.equal(now.length, old.length + 1);
  let j = 0; for (const c of now) if (c === old[j]) j++;
  assert.equal(j, old.length, "original vertices kept in order");
  // Both pieces keep the leg's record.
  assert.deepEqual([segs[1].mode, segs[2].mode], ["trail", "trail"]);
  assert.deepEqual(segs[1].osm_way_ids, [101, 201]);
  assert.deepEqual(segs[2].osm_way_ids, [101, 201]);
  near(ix.legs[1].len, km(0.2345), 0.3, "first piece");
  near(ix.legs[2].len, km(0.7655), 0.3, "second piece");
  near(ix.legs[1].startM, km(1), 0.3);
  assert.equal(route.properties.vertex_coords.length, 6);
  // Stops: same spot; the one after the cut moved to the second piece; later legs shifted by one.
  assert.equal(get(trip, "C0").properties.attach.leg, 0);
  assert.equal(get(trip, "C1").properties.attach.leg, 2);
  near(get(trip, "C1").properties.attach.offset_m, km(1.5) - km(1.2345), 0.3);
  assert.equal(get(trip, "B2").properties.attach.leg, 3);
  assert.equal(get(trip, "C3").properties.attach.leg, 4);
  sameSpots(spots, trip);
  for (const f of trip.features) if (f.properties.attach) assert.ok(f.properties.attach.offset_m <= ix.legs[f.properties.attach.leg].len + 1e-9, "offset within its leg");
});

test("splitLine: a cut on an anchor or an end is no cut; a stop exactly on the cut stays at the same metre", () => {
  const { trip, route } = fourLegs();
  assert.equal(splitLine(trip, [km(1) + 0.4, 0.3, M.lineIndex(route).total - 0.2]), 0);
  assert.equal(route.properties.segments.length, 4);
  const spots = coordsOf(trip, ["C1"]);
  assert.equal(splitLine(trip, [km(1.5)]), 1);
  sameSpots(spots, trip);
  const a = get(trip, "C1").properties.attach;
  assert.ok(a.offset_m >= 0 && a.offset_m <= M.lineIndex(route).legs[a.leg].len);
});

test("splitLine on a linked out-and-back mirrors the cut, so the way back stays linked", () => {
  const { trip, route } = outAndBack();
  const spots = coordsOf(trip, ["O", "K"]);
  assert.equal(returnLink(route.properties.segments).linked, true);
  assert.equal(splitLine(trip, [km(1.5)]), 2, "cut + its mirror");
  const segs = route.properties.segments;
  assert.equal(segs.length, 8);
  const link = returnLink(segs);
  assert.equal(link.linked, true, "still linked");
  assert.equal(link.firstMirror, 4);
  const ix = M.lineIndex(route);
  near(ix.legs[6].startM, km(6) - km(1.5), 0.5, "mirror cut at total - m");
  sameSpots(spots, trip);
});

// ---- ranges --------------------------------------------------------------------

test("range helpers: normalise, toggle a section in and out", () => {
  assert.deepEqual(normRanges([[300, 100], [90, 50], [400, 500]], 450), [[50, 90], [100, 300], [400, 450]], "a 10 m gap stays a gap");
  assert.deepEqual(normRanges([[300, 100], [90, 290]], 450), [[90, 300]], "overlaps merge");
  let r = toggleRange([], [1000, 2000], 4000);
  assert.deepEqual(r, [[1000, 2000]]);
  r = toggleRange(r, [2000, 3000], 4000);
  assert.deepEqual(r, [[1000, 3000]], "adjacent sections merge");
  r = toggleRange(r, [1000, 2000], 4000);
  assert.deepEqual(r, [[2000, 3000]], "a selected section toggles out");
});

test("mark an exact range as boat: split at both ends, the day's miles drop by the range, untouched legs keep their records", () => {
  const { trip, route } = fourLegs();
  // One day only: drop the camps so the range sits in one day.
  trip.features = trip.features.filter((f) => f.properties.type === "route");
  const before = M.buildPlan(trip).days[0].hikedM;
  const seg0 = JSON.stringify(route.properties.segments[0]);
  const changed = setRangeTransport(trip, [[km(1.3), km(2.7)]], "boat");
  assert.ok(changed?.length === 2, `two legs inside the range: ${changed}`);
  const segs = route.properties.segments;
  assert.equal(segs.length, 6);
  assert.deepEqual(segs.map((s) => s.mode), ["trail", "trail", "transport", "transport", "trail", "trail"]);
  assert.equal(segs[2].transport_kind, "boat");
  const { from_vertex, to_vertex, coord_range, length_m, ...rest0 } = JSON.parse(seg0);
  for (const [k, v] of Object.entries(rest0)) assert.deepEqual(segs[0][k], v, `leg 0 ${k} unchanged`);
  const plan = M.buildPlan(trip);
  near(before - plan.days[0].hikedM, km(1.4), 1, "hiked miles drop by the range length");
  near(route.properties.main_route_distance_mi * M.MI, km(4) - km(1.4), 1);
  // Back to hiked: the range is trail again (way ids kept), no further splits.
  setRangeTransport(trip, [[km(1.3), km(2.7)]], null);
  assert.deepEqual(route.properties.segments.map((s) => s.mode), ["trail", "trail", "trail", "trail", "trail", "trail"]);
  near(M.buildPlan(trip).days[0].hikedM, before, 1);
  // Marking again with the same kind splits nothing new; the same kind twice is no change.
  setRangeTransport(trip, [[km(1.3), km(2.7)]], "shuttle");
  assert.equal(route.properties.segments.length, 6);
  assert.equal(setRangeTransport(trip, [[km(1.3), km(2.7)]], "shuttle"), null);
});

test("range transport on a linked out-and-back marks the way back too and keeps the link", () => {
  const { trip, route } = outAndBack();
  const spots = coordsOf(trip, ["O", "K"]);
  setRangeTransport(trip, [[km(0.5), km(1.5)]], "boat");
  const segs = route.properties.segments;
  assert.equal(returnLink(segs).linked, true);
  const ix = M.lineIndex(route);
  const boat = normRanges(ix.legs.filter((L) => segs[L.k].mode === "transport").map((L) => [L.startM, L.endM]), ix.total).map((r) => r.map((v) => +(v / K).toFixed(2)));
  assert.deepEqual(boat, [[0.5, 1.5], [4.5, 5.5]]);
  sameSpots(spots, trip);
  near(M.buildPlan(trip).hikedM, km(4), 2);
});

test("range legs: legsInRanges picks the legs inside", () => {
  const { route } = fourLegs();
  assert.deepEqual(legsInRanges(route, [[km(1), km(3)]]), [1, 2]);
  assert.deepEqual(legsInRanges(route, [[0, km(1)], [km(3), km(4)]]), [0, 3]);
});

test("delete a middle range: a straight gap between its exact ends; stops kept (off route or re-attached)", () => {
  const { trip, route } = fourLegs();
  const res = deleteRanges(trip, [[km(1.3), km(2.7)]]);
  assert.equal(res.removed, "middle");
  const ix = M.lineIndex(route);
  const segs = route.properties.segments;
  const gap = ix.legs.find((L) => segs[L.k].mode === "manual");
  near(gap.startM, km(1.3), 1); near(gap.len, km(1.4), 2, "a straight line along the same stretch");
  assert.ok(trip.features.some((f) => f.properties._id === "C1") && trip.features.some((f) => f.properties._id === "B2"), "stops never deleted");
});

test("delete ranges at both ends trims both ends; the whole line goes with deleteLine", () => {
  const { trip, route } = fourLegs();
  const res = deleteRanges(trip, [[0, km(0.7)], [km(3.3), km(4)]]);
  assert.equal(res.removed, "several");
  near(M.lineIndex(route).total, km(2.6), 2);
  const t2 = fourLegs().trip;
  assert.equal(deleteRanges(t2, [[0, km(4)]]).removed, "line");
  assert.equal(M.mainRoute(t2), null);
});

// ---- shift-click: a contiguous range across overlapping passes ---------------------

test("extendRangeTo picks the pass nearest the selection in line order on an out-and-back", () => {
  const { route } = outAndBack(); // legs: out 0-1, 1-2, 2-3 km; back 3-4, 4-5, 5-6 km
  // Selected: the first return leg (3000..4000). Shift-click at x = 0.5 km, where both passes run.
  const r = extendRangeTo(route, [km(3), km(4)], pt(0.5));
  assert.deepEqual(r.map((v) => Math.round(v / K)), [3, 6], "the way back's pass, not the way out's");
  // Selected: the first leg out. The same click extends nothing past it (same section).
  assert.deepEqual(extendRangeTo(route, [0, km(1)], pt(0.5)).map((v) => Math.round(v / K)), [0, 1]);
  // Selected the way out's first leg; shift-click at 2.5 km goes forward on the way out.
  assert.deepEqual(extendRangeTo(route, [0, km(1)], pt(2.5)).map((v) => Math.round(v / K)), [0, 3]);
});

// ---- the start of the line -----------------------------------------------------------

test("moveStart re-routes the first stretch only; later stops keep their physical spot and re-index", () => {
  const { trip, route } = fourLegs();
  const spots = coordsOf(trip, ["C1", "B2", "C3"]);
  const res = moveStart(trip, drawnLegs([[0.3, 1.5], [1, 0]])[0]);
  assert.ok(res);
  const ix = M.lineIndex(route);
  assert.equal(route.properties.segments.length, 4);
  near(M.hav(ix.coords[0], pt(0.3, 1.5)), 0, 0.5, "starts at the new spot");
  near(M.hav(ix.coords[ix.legs[0].b], pt(1, 0)), 0, 0.5, "rejoins at the first anchor");
  sameSpots(spots, trip);
  assert.equal(get(trip, "C1").properties.attach.leg, 1);
  // C0 was on the old first stretch, 0.5 km from the new one: off route, not deleted.
  assert.equal(get(trip, "C0").properties.attach, undefined);
  assert.ok(res.lost.some((l) => l.id === "C0"));
});

test("moveStart with several new legs and stops re-indexed: prependLegs shifts every attachment", () => {
  const { trip, route } = fourLegs();
  const spots = coordsOf(trip, ["C0", "C1", "B2", "C3"]);
  const res = prependLegs(trip, drawnLegs([[-2, 0], [-1, 0.5], [0, 0]]));
  assert.equal(res.added, 2);
  assert.equal(route.properties.segments.length, 6);
  assert.equal(get(trip, "C0").properties.attach.leg, 2);
  assert.equal(get(trip, "C3").properties.attach.leg, 5);
  sameSpots(spots, trip);
  near(M.hav(M.lineIndex(route).coords[0], pt(-2, 0)), 0, 0.5);
});

test("trimStart: the line starts further along; stops before it go off route", () => {
  const { trip, route } = fourLegs();
  const spots = coordsOf(trip, ["C1", "B2", "C3"]);
  const res = trimStart(trip, km(1.2));
  assert.ok(res);
  near(M.lineIndex(route).total, km(2.8), 1);
  sameSpots(spots, trip);
  assert.equal(get(trip, "C0").properties.attach, undefined);
});

test("linked out-and-back: moving the start moves the finish; the way back stays linked; camps keep their spots", () => {
  const { trip, route } = outAndBack();
  const spots = coordsOf(trip, ["O", "K"]);
  moveStart(trip, drawnLegs([[0, 1], [1, 0]])[0]);
  const ix = M.lineIndex(route);
  assert.equal(returnLink(route.properties.segments).linked, true);
  near(M.hav(ix.coords[0], pt(0, 1)), 0, 0.5);
  near(M.hav(ix.coords.at(-1), pt(0, 1)), 0, 0.5, "the finish moved with the start");
  sameSpots(spots, trip);
});

test("linked out-and-back with one leg out: moving the start still regenerates the way back", () => {
  const route = makeLine([[0, 0], [2, 0]]);
  const trip = makeTrip([route]);
  appendReturn(trip);
  moveStart(trip, drawnLegs([[0, 1], [2, 0]])[0]);
  const ix = M.lineIndex(route);
  assert.equal(returnLink(route.properties.segments).linked, true);
  near(M.hav(ix.coords.at(-1), pt(0, 1)), 0, 0.5);
});

test("linked out-and-back: drawing on before the start adds the same legs to the end of the way back", () => {
  const { trip, route } = outAndBack();
  const spots = coordsOf(trip, ["O", "K"]);
  prependLegs(trip, drawnLegs([[-1, 0], [0, 0]]));
  const ix = M.lineIndex(route);
  const segs = route.properties.segments;
  assert.equal(segs.length, 8);
  assert.equal(returnLink(segs).linked, true);
  near(ix.total, km(8), 2);
  near(M.hav(ix.coords.at(-1), pt(-1, 0)), 0, 0.5);
  sameSpots(spots, trip);
});

test("linked out-and-back: trimming the start trims the finish", () => {
  const { trip, route } = outAndBack();
  const spots = coordsOf(trip, ["O", "K"]);
  trimStart(trip, km(0.8));
  const ix = M.lineIndex(route);
  near(ix.total, km(6) - km(1.6), 2);
  assert.equal(returnLink(route.properties.segments).linked, true);
  sameSpots(spots, trip);
});

test("moveStart joining mid-way along the first leg keeps the rest of it; stops after the join keep their legs", () => {
  const { trip, route } = fourLegs();
  const spots = coordsOf(trip, ["C0", "C1", "B2", "C3"]);
  // A straight start from 0.6 km north of x = 0.6, joining the line at 0.6 km (C0 at 0.5 km is before the join, 100 m from the new stretch).
  const res = moveStart(trip, drawnLegs([[0.6, 0.6], [0.6, 0]])[0], { joinM: km(0.6) });
  assert.ok(res);
  const ix = M.lineIndex(route);
  assert.equal(route.properties.segments.length, 5, "new leg + the rest of leg 0 + legs 1..3");
  near(M.hav(ix.coords[0], pt(0.6, 0.6)), 0, 0.5);
  near(ix.total, 600 + km(3.4), 6, "0.6 km straight (north) + the 3.4 km kept");
  sameSpots({ C1: spots.C1, B2: spots.B2, C3: spots.C3 }, trip);
  assert.deepEqual(["C1", "B2", "C3"].map((id) => get(trip, id).properties.attach.leg), [2, 3, 4], "leg indices shifted by the inserted leg");
  assert.ok(get(trip, "C0").properties.attach === undefined || res.reattached >= 1, "C0 re-attached or off route, never deleted");
  assert.ok(trip.features.some((f) => f.properties._id === "C0"));
  assert.deepEqual(route.properties.segments.slice(2).map((s) => s.osm_way_ids), [[101, 201], [102, 202], [103, 203]], "kept legs keep their routed metadata");
});

test("moveStart joining at metre 0 extends the line backwards (nothing of the line is lost)", () => {
  const { trip, route } = fourLegs();
  const spots = coordsOf(trip, ["C0", "C1", "B2", "C3"]);
  const t0 = M.lineIndex(route).total;
  moveStart(trip, drawnLegs([[-1, 0], [0, 0]])[0], { joinM: 0 });
  const ix = M.lineIndex(route);
  near(ix.total, t0 + km(1), 2);
  assert.equal(route.properties.segments.length, 5);
  sameSpots(spots, trip);
  assert.deepEqual(["C0", "C1", "B2", "C3"].map((id) => get(trip, id).properties.attach.leg), [1, 2, 3, 4]);
});

test("linked out-and-back: a start joined mid-leg moves the finish too and stays linked", () => {
  const { trip, route } = outAndBack();
  const spots = coordsOf(trip, ["O", "K"]);
  moveStart(trip, drawnLegs([[0.4, 0.5], [0.4, 0]])[0], { joinM: km(0.4) });
  const ix = M.lineIndex(route);
  assert.equal(returnLink(route.properties.segments).linked, true);
  near(M.hav(ix.coords.at(-1), pt(0.4, 0.5)), 0, 0.5, "the finish is the new start");
  near(ix.total, 2 * (500 + km(2.6)), 10);
  sameSpots(spots, trip);
});

import { pressEndAction } from "../itinerary-profile.js";
test("a press that lost its pointer: commit only a move in progress with a known position", () => {
  const at = { clientX: 120, clientY: 40 };
  assert.equal(pressEndAction({ moved: true, id: "c1" }, at), "commit");
  assert.equal(pressEndAction({ moved: true, range: true }, at), "commit");
  assert.equal(pressEndAction({ moved: true, id: "c1" }, null), "cancel", "position unknown");
  assert.equal(pressEndAction({ moved: true }, { clientX: NaN, clientY: 1 }), "cancel");
  assert.equal(pressEndAction({ moved: false, id: "c1" }, at), "cancel", "an unmoved press is not a tap");
  assert.equal(pressEndAction(null, at), "cancel");
});
