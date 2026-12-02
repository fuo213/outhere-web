// Day time and daylight (day-time.js): Tobler moving time, NOAA sunrise and
// sunset, the daylight check, and how estimates are written.
import { test, assert, near, pt } from "./helpers.mjs";
import {
  toblerKmh, movingHours, legFactor, legIntervals, paceFactor, timeRange, climbSource,
  sunTimes, usTimeZone, formatClock, daylightCheck, formatHoursRange, approxMiles, approxFt,
  PACES, OFF_PATH,
} from "../day-time.js";

const KM = 1000;
const flat = (n = 11) => new Array(n).fill(5000);
/** A profile climbing `riseFt` evenly over the line. */
const ramp = (riseFt, n = 201, base = 5000) => Array.from({ length: n }, (_, k) => base + (riseFt * k) / (n - 1));

test("Tobler: 5.04 km/h on the flat, fastest at a -5% grade", () => {
  near(toblerKmh(0), 5.036, 0.001);
  near(toblerKmh(-0.05), 6, 1e-9);
  assert.ok(toblerKmh(-0.05) > toblerKmh(-0.2) && toblerKmh(-0.2) > toblerKmh(-0.5));
});

test("time: 10 km flat at pace factor 1 is 10 / 5.04 h", () => {
  const r = movingHours({ profile: flat(), total: 10 * KM, pace: 1 });
  near(r.hours, 10 / toblerKmh(0), 1e-6);
  near(r.walkedM, 10 * KM, 1e-6);
});

test("time: no profile reads as flat", () => {
  near(movingHours({ profile: null, total: 5 * KM, pace: 1 }).hours, 5 / toblerKmh(0), 1e-6);
});

test("time: a steep climb is much slower than the flat (20% grade)", () => {
  const total = 5 * KM, riseFt = (0.2 * total) / 0.3048;
  const up = movingHours({ profile: ramp(riseFt), total, pace: 1 }).hours;
  near(up, 5 / toblerKmh(0.2), 1e-3);
  assert.ok(up > 1.9 * movingHours({ profile: flat(), total, pace: 1 }).hours);
});

test("time: a steep descent is slower than a gentle one, but faster than the same climb", () => {
  const total = 5 * KM;
  const steepDown = movingHours({ profile: ramp(-(0.3 * total) / 0.3048), total, pace: 1 }).hours;
  const gentleDown = movingHours({ profile: ramp(-(0.05 * total) / 0.3048), total, pace: 1 }).hours;
  const steepUp = movingHours({ profile: ramp((0.3 * total) / 0.3048), total, pace: 1 }).hours;
  near(steepDown, 5 / toblerKmh(-0.3), 1e-3);
  near(gentleDown, 5 / 6, 1e-3);
  assert.ok(steepDown > gentleDown && steepDown < steepUp);
});

test("time: pace scales speed (relaxed slower than steady slower than fast)", () => {
  const base = { profile: ramp(1500), total: 12 * KM };
  const h = Object.fromEntries(Object.keys(PACES).map((k) => [k, movingHours({ ...base, pace: k }).hours]));
  assert.ok(h.relaxed > h.steady && h.steady > h.fast);
  near(h.steady * PACES.steady.factor, h.fast * PACES.fast.factor, 1e-9);
  near(movingHours({ ...base, pace: 0.5 }).hours, 2 * movingHours({ ...base, pace: 1 }).hours, 1e-9);
  assert.equal(paceFactor("nonsense"), PACES.steady.factor);
});

test("time: transport legs are skipped, off-path legs walk at 3/5", () => {
  const total = 9 * KM;
  const legs = [
    { a: 0, b: 3 * KM, seg: { mode: "trail" } },
    { a: 3 * KM, b: 6 * KM, seg: { mode: "transport", transport_kind: "boat" } },
    { a: 6 * KM, b: 9 * KM, seg: { mode: "manual" } },
  ];
  const r = movingHours({ profile: flat(), total, legs, pace: 1 });
  near(r.hours, 3 / toblerKmh(0) + 3 / (toblerKmh(0) * OFF_PATH), 1e-6);
  near(r.skippedM, 3 * KM, 1e-6);
  near(r.offPathM, 3 * KM, 1e-6);
  near(r.walkedM, 6 * KM, 1e-6);
  assert.equal(legFactor({ mode: "straight", reason: "no_graph" }), 1);
  assert.equal(legFactor({ mode: "straight", reason: "no_path" }), OFF_PATH);
  assert.equal(legFactor({ mode: "imported" }), 1);
});

test("time: a window [from, to] counts only that stretch, and windows add up", () => {
  const o = { profile: ramp(2000), total: 10 * KM, pace: 1 };
  const whole = movingHours(o).hours;
  const parts = movingHours({ ...o, to: 3.3 * KM }).hours + movingHours({ ...o, from: 3.3 * KM }).hours;
  near(parts, whole, 1e-3);
});

test("legIntervals: metres per leg from coord_range", () => {
  const coords = [pt(0), pt(1), pt(2), pt(3)];
  const { total, legs } = legIntervals(coords, [{ mode: "trail", coord_range: [0, 2] }, { mode: "manual", coord_range: [2, 3] }]);
  near(total, 3000, 5);
  near(legs[0].b, 2000, 5);
  assert.equal(legs[1].seg.mode, "manual");
  assert.equal(legIntervals(coords, []).legs.length, 1);
});

test("range: model time up to 25% more", () => {
  assert.deepEqual(timeRange(4), [4, 5]);
});

test("climb source: Open-Meteo days are flagged, 3DEP and mixed trail-only days are not", () => {
  const legs = [{ a: 0, b: 5000, seg: { mode: "trail" } }, { a: 5000, b: 6000, seg: { mode: "manual" } }, { a: 6000, b: 9000, seg: { mode: "transport" } }];
  assert.equal(climbSource({ source: "open-meteo" }), "open-meteo");
  assert.equal(climbSource({ source: "usgs-3dep", legs }), "usgs-3dep");
  assert.equal(climbSource({ source: "mixed", legs, from: 0, to: 5000 }), "mixed");
  assert.equal(climbSource({ source: "mixed", legs, from: 0, to: 6000 }), "open-meteo");
  assert.equal(climbSource({ source: "mixed", legs, from: 6000, to: 9000 }), "mixed"); // transport: nothing walked
  assert.equal(climbSource({ source: undefined }), null);
});

// Moab, UT (38.5733 N, 109.5498 W). Reference: timeanddate.com's Moab
// table (NOAA-equivalent algorithm), fetched 2026-12-01. Tolerance 2 min.
const MOAB = [38.5733, -109.5498];
const clock = (d) => formatClock(d, "America/Denver");
const minutes = (s) => { const [, h, m, ap] = /(\d+):(\d+) (am|pm)/.exec(s); return ((+h % 12) + (ap === "pm" ? 12 : 0)) * 60 + +m; };
const within2 = (got, want, what) => assert.ok(Math.abs(minutes(got) - minutes(want)) <= 2, `${what}: ${got}, expected ${want}`);
for (const [date, rise, set] of [
  ["2026-12-01", "7:17 am", "4:57 pm"],
  ["2026-12-21", "7:32 am", "5:00 pm"],
  ["2026-06-21", "5:54 am", "8:45 pm"],
  ["2026-03-07", "6:41 am", "6:17 pm"],
  ["2026-03-08", "7:39 am", "7:18 pm"], // first day of daylight time
]) {
  test(`sun: Moab ${date} sunrise ${rise}, sunset ${set}`, () => {
    const s = sunTimes(date, ...MOAB);
    within2(clock(s.sunrise), rise, "sunrise");
    within2(clock(s.sunset), set, "sunset");
  });
}

test("sun: polar day and night, bad input", () => {
  assert.equal(sunTimes("2026-06-21", 78, 15).polar, "day");
  assert.equal(sunTimes("2026-12-21", 78, 15).polar, "night");
  assert.equal(sunTimes("", 38, -109), null);
  assert.equal(sunTimes("2026-06-21", NaN, -109), null);
});

test("time zones: rough US zones by place", () => {
  assert.equal(usTimeZone(-109.55, 38.57), "America/Denver"); // Moab
  assert.equal(usTimeZone(-113.0, 37.3), "America/Denver"); // Zion
  assert.equal(usTimeZone(-119.55, 37.75), "America/Los_Angeles"); // Yosemite
  assert.equal(usTimeZone(-112.1, 36.1), "America/Phoenix"); // Grand Canyon
  assert.equal(usTimeZone(-116.2, 43.6), "America/Denver"); // Boise
  assert.equal(usTimeZone(-84.4, 33.7), "America/New_York");
  assert.equal(usTimeZone(-97.7, 30.3), "America/Chicago");
  assert.equal(usTimeZone(2.35, 48.85), null);
  assert.equal(formatClock(new Date("2026-05-03T02:21:00Z"), "America/Denver"), "8:21 pm");
});

test("daylight: a long winter day runs past sunset, a short one fits", () => {
  // Moab, Dec 21: sunrise 7:32, start 8:32, sunset 5:00 (8.5 h of walking light).
  const long = daylightCheck({ date: "2026-12-21", lat: MOAB[0], lon: MOAB[1], highHours: 9 });
  assert.equal(long.status, "dark");
  const tight = daylightCheck({ date: "2026-12-21", lat: MOAB[0], lon: MOAB[1], highHours: 8 });
  assert.equal(tight.status, "tight");
  const ok = daylightCheck({ date: "2026-12-21", lat: MOAB[0], lon: MOAB[1], highHours: 6 });
  assert.equal(ok.status, "ok");
  near(ok.daylightH, 9.47, 0.05);
  within2(clock(ok.start), "8:32 am", "start");
  // Same 9 h in June fits easily.
  assert.equal(daylightCheck({ date: "2026-06-21", lat: MOAB[0], lon: MOAB[1], highHours: 9 }).status, "ok");
  assert.equal(daylightCheck({ date: null, lat: MOAB[0], lon: MOAB[1], highHours: 9 }), null);
});

test("format: time ranges in half hours, rounded outward", () => {
  assert.equal(formatHoursRange(5.1, 6.4), "5–6½ h");
  assert.equal(formatHoursRange(4, 5), "4–5 h");
  assert.equal(formatHoursRange(4.6, 4.7), "4½–5 h");
  assert.equal(formatHoursRange(1.2, 1.5), "1–1½ h");
  assert.equal(formatHoursRange(0.6, 0.75), "30–50 min");
  assert.equal(formatHoursRange(0.8, 1.0), "40 min–1 h");
  assert.equal(formatHoursRange(0.02, 0.03), "10–20 min");
  assert.equal(formatHoursRange(0, 0), "");
});

test("format: distance and climb as estimates", () => {
  assert.equal(approxMiles(8.97), "~9.0 mi");
  assert.equal(approxFt(1883), "~+1,880");
  assert.equal(approxFt(1576, "−"), "~−1,580");
  assert.equal(approxFt(4), "~+0");
});
