/**
 * Day time and daylight in the trip panel: the pace setting, the trip's
 * estimates for the current render, and the small pieces of markup the day
 * story and the header chips show. The numbers come from day-time.js (pure).
 *
 * trip-panel.js calls refreshEstimates() once per render; the day builders
 * (trip-panel.js buildDaySection, line-panel.js buildSection) then ask for
 * daySumHTML() and dayTimeHTML(i).
 */

import {
  tripEstimates, formatHoursRange, formatClock, approxMiles, approxFt, PACES, DEFAULT_PACE,
  START_AFTER_SUNRISE_H, ESTIMATE_NOTE, cumulativeRound,
} from "./day-time.js";
import { appStorage } from "./config.js"; // in memory in embed mode

const PACE_KEY = "outhere_pace";
const MI = 1609.344;

// The pace is a planner preference, not trip data: the trip format has no
// field for it yet (proposed for the outhere schema first). Per browser.
let pace = DEFAULT_PACE;
try { const v = appStorage.getItem(PACE_KEY); if (PACES[v]) pace = v; } catch { /* storage blocked */ }

export const getPace = () => pace;
export function setPace(p) {
  if (!PACES[p]) return;
  pace = p;
  try { appStorage.setItem(PACE_KEY, p); } catch { /* storage blocked: memory only */ }
}

let est = null;

/** Recompute for this render. `plan` is the line plan (1.2) or null. */
export function refreshEstimates(trip, plan) {
  try { est = trip ? tripEstimates(trip, { plan, pace }) : null; }
  catch (err) { console.warn("day time estimate failed", err); est = null; }
  return est;
}
export const currentEstimates = () => est;

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clock = (d) => formatClock(d, est?.timeZone || null);

let climbs = null; // per day: { gain, loss } rounded to 10 ft cumulatively

/**
 * Per-day climb for this render, from the profile model (buildItinerary):
 * each day rounded to 10 ft on the running total, so the days add up
 * exactly to the caption's ~total.
 */
export function setDayClimbs(model) {
  const days = model?.mode === "days" ? model.days : [];
  const sum = (d, k) => d.pieces.reduce((a, p) => a + (p[k] || 0), 0);
  const g = cumulativeRound(days.map((d) => sum(d, "gain")));
  const l = cumulativeRound(days.map((d) => sum(d, "loss")));
  climbs = days.map((_, i) => ({ gain: g[i], loss: l[i] }));
}

/** "~9.0 mi · ~+1,880 −1,600 ft": map figures, shown as estimates. */
export function daySumHTML(mi, gain, loss, dayIndex = null) {
  if (!(mi > 0)) return "";
  const r = dayIndex != null ? climbs?.[dayIndex] : null;
  let s = approxMiles(mi);
  if (gain > 0 || loss > 0) {
    const fg = r ? `~+${r.gain.toLocaleString("en-US")}` : approxFt(gain);
    const fl = r ? `\u2212${r.loss.toLocaleString("en-US")}` : approxFt(loss, "\u2212").slice(1);
    s += ` · ${fg}<span class="loss"> ${fl}</span> ft`;
  }
  return s;
}

/**
 * The quiet line under a day's header: moving time and sunset, then a flag
 * when the walk doesn't fit in the light, and what makes the day's figures
 * less certain. "" when there's nothing to say.
 */
export function dayTimeHTML(i) {
  const d = est?.days?.[i];
  if (!d) return "";
  const parts = [];
  if (!d.rest && d.hi > 0) parts.push(`<span class="num">${esc(formatHoursRange(d.lo, d.hi))}</span> moving`);
  else if (!d.rest && d.pending) parts.push(`Time once elevation is in`);
  else if (!d.rest && d.unreliable) parts.push(`No time estimate for this day`);
  const dl = d.daylight;
  if (dl?.sunset) parts.push(`sunset <span class="num">${esc(clock(dl.sunset))}</span>`);
  else if (dl?.polar) parts.push(dl.polar === "day" ? "no sunset" : "no sunrise");
  if (!parts.length) return "";

  const notes = [];
  if (d.offPathM >= 100) notes.push(`${(d.offPathM / MI).toFixed(1)} mi with no mapped trail, timed slower`);
  if (d.climbLowConfidence) notes.push("climb partly from Open-Meteo (no 3DEP off trail), less certain");

  let flag = "";
  if (dl?.status === "dark" && dl.sunset) {
    flag = `<p class="itin-day-flag" role="note">Longer than the daylight. Starting at <span class="num">${esc(clock(dl.start))}</span>, ${START_AFTER_SUNRISE_H} h after sunrise, the slow end of this estimate finishes after dark (<span class="num">${esc(clock(dl.finish))}</span>), before any breaks.</p>`;
  } else if (dl?.status === "tight") {
    notes.unshift(`little light to spare: starting at ${esc(clock(dl.start))}, the slow end finishes around ${esc(clock(dl.finish))}, before breaks`);
  } else if (dl?.status === "dark" && dl.polar) {
    flag = `<p class="itin-day-flag" role="note">The sun doesn’t rise on this day here.</p>`;
  }
  return `<div class="itin-day-time${dl?.status === "tight" ? " is-tight" : ""}${dl?.status === "dark" ? " is-dark" : ""}">`
    + `<p class="itin-day-est">${parts.join(" · ")}</p>`
    + (notes.length ? `<p class="itin-day-caveat">${notes.map((n) => n.charAt(0).toUpperCase() + n.slice(1)).join(". ")}.</p>` : "")
    + flag + `</div>`;
}

const CLOCK_SVG = `<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><circle cx="6" cy="6" r="4.8"/><polyline points="6,3.4 6,6 7.8,7.2"/></svg>`;

let open = false;

/** The trip's moving-time chip (a button that opens pace + the note), or "". */
export function timeChipHTML() {
  const t = est?.total;
  if (!t || !(t.hi > 0)) return "";
  return `<button type="button" class="meta-chip meta-chip--btn" id="tripTimeChip" aria-expanded="${open}" aria-controls="tripEstimatePanel" title="Pace and how these numbers are made">${CLOCK_SVG}<span>${esc(formatHoursRange(t.lo, t.hi))} moving</span><span class="meta-chip-extra" aria-hidden="true">·</span><span class="meta-chip-extra">${esc(PACES[pace].label)}</span></button>`;
}

/** The pace choice and the honest note, under the chips while the chip is open. */
export function estimatePanelHTML() {
  if (!est?.total || !(est.total.hi > 0)) return "";
  const btns = Object.entries(PACES).map(([k, p]) =>
    `<button type="button" class="seg__btn" data-pace="${k}" aria-pressed="${k === pace}">${esc(p.label)}</button>`).join("");
  return `<div class="trip-estimate-panel" id="tripEstimatePanel"${open ? "" : " hidden"}>
    <div class="pace-row"><span class="pace-label" id="paceLabel">Pace</span><div class="seg" role="group" aria-labelledby="paceLabel">${btns}</div></div>
    <p class="estimate-note">${esc(ESTIMATE_NOTE)}${est.timeZone ? "" : " Sun times are in this device’s time zone."}</p>
  </div>`;
}

/** Wire the chip and the pace buttons inside `el` (re-rendered markup). */
export function wireEstimateChip(el, rerender) {
  if (!el || el.dataset.estWired) return;
  el.dataset.estWired = "1";
  el.addEventListener("click", (e) => {
    if (e.target.closest("#tripTimeChip")) {
      open = !open;
      el.querySelector("#tripTimeChip")?.setAttribute("aria-expanded", String(open));
      const panel = el.querySelector("#tripEstimatePanel");
      if (panel) panel.hidden = !open;
      return;
    }
    const opt = e.target.closest("[data-pace]");
    if (opt && opt.dataset.pace !== pace) { setPace(opt.dataset.pace); rerender(); }
  });
}
