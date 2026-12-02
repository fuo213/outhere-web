/**
 * Day time and daylight: how long a day's walking takes, when the sun sets,
 * and whether the walk fits in the light. Pure (no DOM, no map, no network):
 * the trip panel hands it profiles and dates and renders what comes back.
 *
 * Moving time: Tobler's hiking function on the elevation profile.
 *   speed = 6 · exp(−3.5 · |slope + 0.05|) km/h, slope = rise / run
 * It peaks at a gentle descent (−5 %), slows on steep climbs AND steep
 * descents, and needs nothing but distance and elevation. The profile is read
 * in 50 m steps (dense enough to see a switchback grade, coarse enough that
 * DEM noise doesn't count as slope). Tobler's own numbers are for a walker
 * without a pack (5.0 km/h, 3.1 mph on the flat), so the pace setting scales
 * them for a loaded backpacker. Slope per step is clamped to ±MAX_SLOPE and
 * speed floored at MIN_KMH so no step can take unbounded time. Legs with no
 * mapped trail (a Shift leg, or the trails don't connect) are straight lines,
 * not paths: they are timed on distance alone at Tobler's flat off-path rate,
 * 3/5 of on-trail, whatever their apparent slope.
 * Transport legs (boat, shuttle, drive) take no walking time.
 *
 * The estimate is a range: the model's figure on the map's numbers, up to
 * 25 % more. Map distance runs about 7 % under GPS tracks and 3DEP climb
 * about 7 % low in total (some days 25 %), so real days run long, not short.
 *
 * Daylight: NOAA's general solar position equations (the "fractional year"
 * form from NOAA GML's solar calculation details, refined once at the event's
 * own time), good to a minute or two in the lower 48. Times are shown in the
 * trip's own time zone (rough US zones by location, below), never the
 * browser's.
 */

const RAD = Math.PI / 180, R = 6371008.8, FT = 0.3048;

// ---------------------------------------------------------------------------
// Pace
// ---------------------------------------------------------------------------

/**
 * Pace settings: a factor on Tobler's speed. Steady (the default) is 3/4 of
 * Tobler: 2.3 mph on the flat with a pack, which is about Naismith's 3 mph
 * less the usual pack allowance.
 */
export const PACES = {
  relaxed: { label: "Relaxed", factor: 0.6 },
  steady: { label: "Steady", factor: 0.75 },
  fast: { label: "Fast", factor: 0.95 },
};
export const DEFAULT_PACE = "steady";
export const paceFactor = (pace) => (typeof pace === "number" && pace > 0 ? pace : (PACES[pace] || PACES[DEFAULT_PACE]).factor);

/** The range's upper end: the model's time plus this share. */
export const RANGE_HIGH = 1.25;
/** Tobler's off-path factor (3/5 of the on-trail speed). */
export const OFF_PATH = 0.6;
/** Profile is read in steps of about this many metres. */
export const STEP_M = 50;

/**
 * Slope bound for timing a step (rise / run, either direction). Tobler's speed
 * tends to 0 as slope grows, so a single huge apparent slope (a straight leg
 * across a canyon, a DEM spike) would otherwise give an unbounded time. 0.5
 * (a 50 % grade, ~27°) is steeper than almost any walked trail; at it Tobler
 * gives 0.9 km/h up and 1.3 km/h down, already scramble pace.
 */
export const MAX_SLOPE = 0.5;
/** Floor on Tobler's speed (km/h, before pace): belt and braces behind MAX_SLOPE. */
export const MIN_KMH = 0.5;
/** A day this long is not a walking estimate we trust (bad profile or geometry): shown as unavailable. */
export const MAX_DAY_HOURS = 48;

/** Tobler's hiking function, km/h, for slope = rise / run (clamped to ±MAX_SLOPE, floored at MIN_KMH). */
export function toblerKmh(slope) {
  const s = Number.isFinite(slope) ? Math.max(-MAX_SLOPE, Math.min(MAX_SLOPE, slope)) : 0;
  return Math.max(MIN_KMH, 6 * Math.exp(-3.5 * Math.abs(s + 0.05)));
}

/**
 * Speed multiplier for one routing segment. 0 = not walked (transport legs:
 * the hook that keeps boats, shuttles and drives out of the time); OFF_PATH
 * where there is no mapped trail; 1 otherwise (trail, imported recordings,
 * and lines in areas without routing, where we can't tell).
 */
export function legFactor(seg) {
  if (!seg) return 1;
  if (seg.mode === "transport") return 0;
  if (seg.mode === "manual") return OFF_PATH;
  if (seg.mode === "straight" && seg.reason === "no_path") return OFF_PATH;
  return 1;
}
/** Legs whose elevation came from Open-Meteo on a "mixed" route: everything walked that isn't a routed trail leg. */
const offGraphLeg = (seg) => !!seg && seg.mode !== "trail" && seg.mode !== "transport";

/**
 * Leg intervals (metres along a route) from its segments' coord_range. Legs
 * without a usable coord_range are skipped; with no segments at all the
 * whole route is one trail-like leg.
 * @param {number[][]} coords
 * @param {object[]} segments
 * @returns {{ total: number, legs: { a: number, b: number, seg: object|null }[] }}
 */
export function legIntervals(coords, segments) {
  const cum = [0];
  for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + hav(coords[i - 1], coords[i]));
  const total = cum.at(-1) || 0;
  const out = [];
  for (const seg of segments || []) {
    const r = seg?.coord_range;
    if (!Array.isArray(r) || !(r[0] >= 0) || !(r[1] < cum.length) || r[1] < r[0]) continue;
    out.push({ a: cum[r[0]], b: cum[r[1]], seg });
  }
  if (!out.length) out.push({ a: 0, b: total, seg: null });
  return { total, legs: out };
}

/**
 * Moving hours over [from, to] metres of a profiled line, at Tobler × pace.
 * @param {object} o
 * @param {number[]} o.profile   feet, evenly spaced by distance, ends included
 * @param {number} o.total       metres the profile spans
 * @param {{a:number,b:number,seg:object|null}[]} [o.legs]  per-leg factors (legFactor); default: all trail
 * @param {number} [o.from=0] @param {number} [o.to=total]
 * @param {string|number} [o.pace]  "relaxed" | "steady" | "fast" | a factor
 * @returns {{ hours: number, walkedM: number, offPathM: number, skippedM: number }}
 */
export function movingHours({ profile, total, legs = null, from = 0, to = total, pace = DEFAULT_PACE }) {
  const res = { hours: 0, walkedM: 0, offPathM: 0, skippedM: 0 };
  if (!(total > 0) || !(to > from)) return res;
  const flat = !Array.isArray(profile) || profile.length < 2;
  const n = flat ? 0 : profile.length;
  const elevM = (m) => {
    if (flat) return 0;
    const t = Math.max(0, Math.min(1, m / total)) * (n - 1);
    const k = Math.min(n - 2, Math.floor(t));
    return (profile[k] + (t - k) * (profile[k + 1] - profile[k])) * FT;
  };
  const pf = paceFactor(pace);
  const spans = (legs?.length ? legs : [{ a: 0, b: total, seg: null }])
    .map((l) => ({ a: Math.max(from, l.a), b: Math.min(to, l.b), f: legFactor(l.seg) }))
    .filter((s) => s.b - s.a > 1e-6);
  for (const s of spans) {
    const len = s.b - s.a;
    if (s.f === 0) { res.skippedM += len; continue; }
    if (s.f < 1) res.offPathM += len;
    res.walkedM += len;
    const k = Math.max(1, Math.ceil(len / STEP_M)), dx = len / k;
    for (let j = 0; j < k; j++) {
      const m0 = s.a + j * dx;
      // A leg with no mapped trail (f < 1) is a straight line, not a path:
      // its slope is not a walked grade, so it is timed on distance alone at
      // the off-path rate (flat Tobler × OFF_PATH).
      const slope = s.f < 1 ? 0 : (elevM(m0 + dx) - elevM(m0)) / dx;
      res.hours += dx / 1000 / (toblerKmh(slope) * pf * s.f);
    }
  }
  return res;
}

/** [low, high] hours for a model time: the time itself up to RANGE_HIGH × it. */
export const timeRange = (hours) => [hours, hours * RANGE_HIGH];

// ---------------------------------------------------------------------------
// Elevation confidence
// ---------------------------------------------------------------------------

/**
 * Where a stretch's climb comes from, for the "less certain" flag.
 * "open-meteo" when the route's profile is Open-Meteo, or a mixed route
 * (3DEP on trail legs, Open-Meteo filled in elsewhere) walks at least
 * `minM` of non-trail legs in [from, to]. Otherwise the route's source
 * ("usgs-3dep", "recorded", "mixed", or null when unknown).
 */
export function climbSource({ source, legs = null, from = 0, to = Infinity, minM = 100 }) {
  if (source === "open-meteo") return "open-meteo";
  if (source === "mixed" && legs) {
    let off = 0;
    for (const l of legs) if (offGraphLeg(l.seg)) off += Math.max(0, Math.min(to, l.b) - Math.max(from, l.a));
    if (off >= minM) return "open-meteo";
  }
  return source || null;
}

// ---------------------------------------------------------------------------
// Sun
// ---------------------------------------------------------------------------

const dayOfYear = (y, m, d) => (Date.UTC(y, m - 1, d) - Date.UTC(y, 0, 1)) / 864e5 + 1;
const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

/** Equation of time (minutes) and declination (radians) at fractional year γ. */
function solar(g) {
  const eqtime = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g)
    - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
  const decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g)
    - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g)
    - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
  return { eqtime, decl };
}

/**
 * Sunrise and sunset (NOAA, official zenith 90.833°: refraction + the sun's
 * radius) on a calendar date at a place.
 * @param {string} iso   "YYYY-MM-DD" (the local calendar date)
 * @param {number} lat   degrees
 * @param {number} lon   degrees, east positive
 * @returns {{ sunrise: Date, sunset: Date } | { polar: "day"|"night" } | null}
 */
export function sunTimes(iso, lat, lon) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
  if (!m || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  const doy = dayOfYear(y, mo, d), days = isLeap(y) ? 366 : 365;
  const midnight = Date.UTC(y, mo - 1, d);
  // Local solar noon is near 12:00 − lon/15 h UTC; the events straddle it.
  const event = (sign) => {
    let utcMin = 720 - 4 * lon;
    for (let it = 0; it < 2; it++) {
      const g = ((2 * Math.PI) / days) * (doy - 1 + (utcMin / 60 - 12) / 24);
      const { eqtime, decl } = solar(g);
      const c = Math.cos(90.833 * RAD) / (Math.cos(lat * RAD) * Math.cos(decl)) - Math.tan(lat * RAD) * Math.tan(decl);
      if (c > 1) return { polar: "night" };
      if (c < -1) return { polar: "day" };
      const ha = Math.acos(c) / RAD;
      utcMin = 720 - 4 * (lon + sign * ha) - eqtime;
    }
    return { t: new Date(midnight + utcMin * 60000) };
  };
  const rise = event(1), set = event(-1);
  if (rise.polar || set.polar) return { polar: rise.polar || set.polar };
  return { sunrise: rise.t, sunset: set.t };
}

/**
 * IANA time zone for a spot in the United States, roughly (boxes along the
 * zone lines; near a line it can be an hour out). Booot covers US regions
 * only; elsewhere it returns null and callers fall back to the browser's zone.
 */
export function usTimeZone(lon, lat) {
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  if (lat > 51 && lon < -129) return lon < -169 ? "America/Adak" : "America/Anchorage";
  if (lat < 23 && lon < -154 && lon > -161) return "Pacific/Honolulu";
  if (lat < 24 || lat > 50 || lon < -125 || lon > -66) return null;
  // Arizona keeps standard time all year (the Navajo Nation's DST is ignored).
  if (lat < 37 && lat > 31.3 && lon > -114.8 && lon < -109.05) return "America/Phoenix";
  if (lon < -114.05 && !(lat > 42 && lon > -117.2 && lat < 46)) return "America/Los_Angeles"; // Idaho south of the panhandle is Mountain
  if (lon < -101.5 || (lat < 32.5 && lon < -104.5)) return "America/Denver";
  if (lon < -87.5 || (lat < 31 && lon < -85)) return "America/Chicago";
  return "America/New_York";
}

/** "5:12 pm" in `timeZone` (null: the browser's own zone). */
export function formatClock(date, timeZone = null) {
  try {
    return new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", hour12: true, ...(timeZone ? { timeZone } : {}) })
      .format(date).replace(/\s?AM$/i, " am").replace(/\s?PM$/i, " pm");
  } catch {
    return new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", hour12: true }).format(date).toLowerCase();
  }
}

/** Hour the walking day starts, after sunrise. */
export const START_AFTER_SUNRISE_H = 1;
/** A finish this close to sunset (hours) is "tight". */
export const TIGHT_H = 1;

/**
 * Does a day's walk fit in its daylight? Starts START_AFTER_SUNRISE_H after
 * sunrise and walks the upper end of the time range (breaks not counted).
 * @returns {null | { sunrise: Date, sunset: Date, start: Date, finish: Date,
 *   daylightH: number, status: "ok"|"tight"|"dark", polar?: string }}
 */
export function daylightCheck({ date, lat, lon, highHours = 0 }) {
  const s = sunTimes(date, lat, lon);
  if (!s) return null;
  if (s.polar) return { polar: s.polar, status: s.polar === "night" ? "dark" : "ok" };
  const start = new Date(s.sunrise.getTime() + START_AFTER_SUNRISE_H * 36e5);
  const finish = new Date(start.getTime() + highHours * 36e5);
  const spare = (s.sunset - finish) / 36e5;
  const status = !(highHours > 0) ? "ok" : spare < 0 ? "dark" : spare < TIGHT_H ? "tight" : "ok";
  return { ...s, start, finish, daylightH: (s.sunset - s.sunrise) / 36e5, status };
}

// ---------------------------------------------------------------------------
// Presenting estimates
// ---------------------------------------------------------------------------

const HALF = ["", "½"];
/** 5.5 → "5½", 6 → "6", 0.5 → "½". */
const halves = (h) => {
  const whole = Math.floor(h + 1e-9), half = h - whole > 0.25 ? 1 : 0;
  return whole === 0 && half ? "½" : `${whole}${HALF[half]}`;
};

/**
 * A time range for people: half hours, rounded outward ("5–6½ h"); under
 * an hour in 10-minute steps ("40–50 min"). Never a zero-width range.
 */
export function formatHoursRange(lo, hi) {
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || !(hi > 0) || hi > MAX_DAY_HOURS * 8) return "";
  if (hi <= 1) {
    const a = Math.max(10, Math.floor((lo * 60) / 10) * 10);
    let b = Math.ceil((hi * 60) / 10) * 10;
    if (b <= a) b = a + 10;
    return b >= 60 && a < 60 ? `${a} min–1 h` : `${a}–${b} min`;
  }
  const a = Math.max(0.5, Math.floor(lo * 2) / 2);
  let b = Math.ceil(hi * 2) / 2;
  if (b <= a) b = a + 0.5;
  return `${halves(a)}–${halves(b)} h`;
}

/** "~9.0 mi" */
export const approxMiles = (mi) => `~${mi.toFixed(1)} mi`;
/** Climb to the nearest 10 ft: "~+1,880" (no unit; callers add " ft"). */
export const approxFt = (ft, sign = "+") => `~${sign}${(Math.round(ft / 10) * 10).toLocaleString("en-US")}`;

/**
 * Round a run of per-day figures to `step` so they still add up to the
 * rounded total: round the running total at each day boundary and take
 * differences (as climbBetween does for the curve). So days shown to 10 ft
 * sum exactly to the trip's ~total.
 */
export function cumulativeRound(values, step = 10) {
  let run = 0, prev = 0;
  return values.map((v) => {
    run += Number.isFinite(v) ? v : 0;
    const r = Math.round(run / step) * step;
    const d = r - prev;
    prev = r;
    return d;
  });
}

/** The quiet note behind every estimate (kept in one place so web copy stays consistent). */
export const ESTIMATE_NOTE = "Map figures run short: routed miles measured about 7% under GPS tracks, and 3DEP climb about 7% low overall (some days 25%). Times are moving time at your pace from Tobler’s hiking function, breaks not included; legs with no mapped trail are timed slower, on distance alone.";

// ---------------------------------------------------------------------------
// A trip's days
// ---------------------------------------------------------------------------

const validProfile = (p) => Array.isArray(p) && p.length >= 2 && p.every(Number.isFinite);
const isRouteFeature = (f) => f?.properties?.type === "route" && f.geometry?.type === "LineString" && f.geometry.coordinates?.length >= 2;

function pointAlong(coords, cum, m) {
  let i = 1;
  while (i < cum.length - 1 && cum[i] < m) i++;
  const span = cum[i] - cum[i - 1], t = span > 0 ? Math.max(0, Math.min(1, (m - cum[i - 1]) / span)) : 0;
  return [coords[i - 1][0] + t * (coords[i][0] - coords[i - 1][0]), coords[i - 1][1] + t * (coords[i][1] - coords[i - 1][1])];
}

function dayResult({ date, loc, parts, rest = false }) {
  // parts: [{ hours, walkedM, offPathM, skippedM, profiled, climb }]
  const walked = parts.filter((p) => p.walkedM > 0);
  const pending = walked.some((p) => !p.profiled);
  let hours = walked.reduce((a, p) => a + p.hours, 0);
  // An untrustworthy figure (non-finite or absurd) is withheld, not shown.
  const unreliable = !pending && !(Number.isFinite(hours) && hours >= 0 && hours <= MAX_DAY_HOURS);
  if (unreliable) hours = 0;
  const [lo, hi] = timeRange(hours);
  const hide = pending || unreliable;
  const out = {
    rest, date: date || null, loc: loc || null, pending, unreliable, hours: hide ? 0 : hours, lo: hide ? 0 : lo, hi: hide ? 0 : hi,
    walkedM: walked.reduce((a, p) => a + p.walkedM, 0),
    offPathM: walked.reduce((a, p) => a + p.offPathM, 0),
    skippedM: parts.reduce((a, p) => a + p.skippedM, 0),
    climbLowConfidence: walked.some((p) => p.climb === "open-meteo"),
    daylight: null,
  };
  if (date && loc) out.daylight = daylightCheck({ date, lat: loc[1], lon: loc[0], highHours: out.hi });
  return out;
}

/**
 * Moving time and daylight for every day of a trip, in trip.days order.
 * Line + stops trips (1.2) pass their plan (line-model.js buildPlan): days
 * are stretches [fromM, toM] of the one line. Day-assignment trips (1.0 /
 * 1.1) time each route in the day whole.
 * @returns {{ days: object[], total: { hours, lo, hi, pending }, timeZone: string|null }}
 *   day: { rest, date, loc, pending, hours, lo, hi, walkedM, offPathM,
 *          skippedM, climbLowConfidence, daylight (daylightCheck or null) }
 *   pending: walked, but its elevation hasn't arrived (no time yet).
 */
export function tripEstimates(trip, { plan = null, pace = DEFAULT_PACE } = {}) {
  const days = [];
  let first = null;
  if (plan?.route && plan.ix) {
    const rp = plan.route.properties, ix = plan.ix;
    const legs = ix.legs.map((l) => ({ a: l.startM, b: l.endM, seg: rp.segments?.[l.k] || null }));
    const profiled = validProfile(rp.elevation_profile);
    first = ix.coords[0];
    for (const d of plan.days) {
      const loc = pointAlong(ix.coords, ix.cum, d.fromM);
      if (d.kind !== "move") { days.push(dayResult({ date: d.date, loc, parts: [], rest: true })); continue; }
      const mh = movingHours({ profile: profiled ? rp.elevation_profile : null, total: ix.total, legs, from: d.fromM, to: d.toM, pace });
      const climb = climbSource({ source: rp.elevation_source, legs, from: d.fromM, to: d.toM });
      days.push(dayResult({ date: d.date, loc, parts: [{ ...mh, profiled, climb }] }));
    }
  } else {
    const byId = new Map((trip?.features || []).map((f) => [f.properties?._id, f]));
    let lastLoc = null;
    (trip?.days || []).forEach((day) => {
      const routes = (day.features || []).map((id) => byId.get(id)).filter(isRouteFeature);
      if (!first && routes.length) first = routes[0].geometry.coordinates[0];
      const parts = routes.map((f) => {
        const p = f.properties, { total, legs } = legIntervals(f.geometry.coordinates, p.segments);
        const profiled = validProfile(p.elevation_profile);
        const mh = movingHours({ profile: profiled ? p.elevation_profile : null, total, legs, pace });
        return { ...mh, profiled, climb: climbSource({ source: p.elevation_source, legs }) };
      });
      const loc = routes.length ? routes[0].geometry.coordinates[0] : lastLoc;
      if (routes.length) lastLoc = routes.at(-1).geometry.coordinates.at(-1);
      days.push(dayResult({ date: day.date, loc, parts, rest: !routes.length }));
    });
    // Days before the first route take its start for their sun times.
    if (first) for (const d of days) if (!d.loc) { d.loc = first; if (d.date) d.daylight = daylightCheck({ date: d.date, lat: first[1], lon: first[0], highHours: 0 }); }
  }
  const walked = days.filter((d) => d.walkedM > 0);
  const hours = walked.reduce((a, d) => a + d.hours, 0);
  const [lo, hi] = timeRange(hours);
  return {
    days,
    total: { hours, lo, hi, pending: walked.some((d) => d.pending), unreliable: walked.some((d) => d.unreliable) },
    timeZone: first ? usTimeZone(first[0], first[1]) : null,
  };
}

// ---------------------------------------------------------------------------

function hav(a, b) {
  const dLat = (b[1] - a[1]) * RAD, dLon = (b[0] - a[0]) * RAD;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
