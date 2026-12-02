/**
 * OutHere Map Viewer — Configuration
 *
 * Tile URLs, map defaults, and layer definitions.
 * Update TILE_URL after deploying tiles to R2.
 */

import { resolveOsmApiBase } from "./osm-report.js";

// ---------------------------------------------------------------------------
// Embed mode (?embed=1): the planner as a self-contained demo inside an iframe
// on booot.org. No trips home, no import/export, nothing read from or written
// to the visitor's saved data. See "Embed mode" in CLAUDE.md.
// ---------------------------------------------------------------------------
export const EMBED = typeof location !== "undefined" && new URLSearchParams(location.search).get("embed") === "1";

/**
 * Key-value storage for the app's own state (trips, active region, catalog
 * cache, layer styles). The real localStorage normally; a throwaway in-memory
 * store in embed mode, so the embed never reads or writes saved trips.
 */
export const appStorage = EMBED
  ? (() => {
      const mem = new Map();
      return {
        getItem: (k) => (mem.has(k) ? mem.get(k) : null),
        setItem: (k, v) => { mem.set(k, String(v)); },
        removeItem: (k) => { mem.delete(k); },
      };
    })()
  : {
      getItem: (k) => localStorage.getItem(k),
      setItem: (k, v) => localStorage.setItem(k, v),
      removeItem: (k) => localStorage.removeItem(k),
    };

// ---------------------------------------------------------------------------
// Tile source
// ---------------------------------------------------------------------------
// Production tile host (R2 custom domain, see outhere/DEPLOYMENT.md).
// Rollback path: https://pub-facc37c75f49450988b436c5307ce8dd.r2.dev/utah/utah_hiking.pmtiles
export const TILE_URL = "https://tiles.booot.org/utah/utah_hiking.pmtiles";

// Machine-readable region catalog published by the tile pipeline. Fetched at
// startup by region-picker.js (cached in localStorage, ~24h TTL).
export const CATALOG_URL = "https://tiles.booot.org/catalog.json";

// ---------------------------------------------------------------------------
// OpenStreetMap Notes ("Fix the map")
// ---------------------------------------------------------------------------
// Production API by default. `?osmapi=sandbox` switches to the OSM development
// sandbox, and is honoured ONLY on localhost or a Pages preview host (never on
// outhere-web.pages.dev), so tests can't post real notes. See osm-report.js.
export const OSM_API_BASE = resolveOsmApiBase(
  typeof location !== "undefined" ? location.hostname : "",
  typeof location !== "undefined" ? location.search : ""
);

// ---------------------------------------------------------------------------
// Map defaults
// ---------------------------------------------------------------------------
export const MAP_CONFIG = {
  center: [-110.0, 38.5],   // lng, lat — central Utah
  zoom: 7,
  minZoom: 6,
  maxZoom: 17,              // tiles stop at z14; MapLibre overzooms vector tiles
  // Utah bounding box from STATE_REGISTRY (west, south, east, north)
  maxBounds: [
    [-114.1, 36.9],  // southwest
    [-108.9, 42.1],  // northeast
  ],
  attribution:
    '&copy; <a href="https://openstreetmap.org">OpenStreetMap</a> contributors, ' +
    '<a href="https://www.usgs.gov">USGS</a>',
};

// ---------------------------------------------------------------------------
// Fallback region
// ---------------------------------------------------------------------------
// Used when the catalog has never been fetched (or the fetch fails) so the
// app always boots. Mirrors the catalog's "utah-full" record but keeps the
// original Utah-specific MAP_CONFIG camera values as the defaults.
export const DEFAULT_REGION = {
  id: "utah-full",
  name: "Utah (Full State)",
  state: "utah",
  state_name: "Utah",
  category: "full_state",
  category_name: "Full State",
  type: "state",
  description: "All of Utah — trails, contours, POIs",
  url: TILE_URL,
  bounds: { west: -114.052998, south: 36.997905, east: -109.041058, north: 42.001567 },
  center: MAP_CONFIG.center,
  zoom: MAP_CONFIG.zoom,
  maxBounds: MAP_CONFIG.maxBounds,
  available: true,
};

// ---------------------------------------------------------------------------
// Layer definitions
// ---------------------------------------------------------------------------
// Each entry maps a UI toggle to one or more MapLibre style layer IDs.
// "group" is the source-layer name from tippecanoe; "layers" lists the
// style layer IDs that should toggle together.
export const LAYER_GROUPS = [
  {
    id: "trails",
    label: "Trails",
    layers: ["trails"],
    styleLayers: ["trails"],
    defaultVisible: true,
    legend: [
      { color: "#2d7a2d", label: "Easy" },
      { color: "#d97706", label: "Moderate" },
      { color: "#dc2626", label: "Hard" },
      { color: "#666666", label: "Unknown" },
    ],
  },
  {
    id: "contours",
    label: "Contours",
    layers: ["contours-minor", "contours-major", "contour-labels"],
    styleLayers: ["contours-minor", "contours-major"],
    defaultVisible: true,
    legend: [
      { color: "#b09070", label: "Major (200ft)" },
      { color: "#c4a882", label: "Minor (40ft)" },
    ],
  },
  {
    id: "pois",
    label: "Points of Interest",
    layers: ["pois", "poi-labels"],
    styleLayers: ["pois"],
    defaultVisible: true,
    legend: [
      { color: "#8b4513", label: "Trailhead" },
      { color: "#dc2626", label: "Summit" },
      { color: "#3b82f6", label: "Water" },
      { color: "#7c3aed", label: "Accommodation" },
      { color: "#eab308", label: "Viewpoint" },
    ],
  },
  {
    id: "water",
    label: "Water",
    layers: ["water-fill", "waterways"],
    styleLayers: ["water-fill", "waterways"],
    defaultVisible: true,
    legend: [{ color: "#a5bfdd", label: "Rivers & lakes" }],
  },
  {
    id: "roads",
    label: "Roads",
    layers: ["roads"],
    styleLayers: ["roads"],
    defaultVisible: true,
    legend: [],
  },
  {
    // Runtime overlay (app.js addRoutedAreasLayers), not part of the tile style.
    id: "routed-areas",
    label: "Routed areas",
    layers: ["routed-areas-fill", "routed-areas-line", "routed-areas-label"],
    styleLayers: [],
    defaultVisible: false,
    legend: [{ color: "#B8431A", label: "Trails snap to real paths" }],
  },
  {
    // Quiet names of parks, park sections and landforms (the pipeline's
    // `places` layer). Only names OpenStreetMap has; nothing is invented.
    id: "area-labels",
    label: "Area names",
    layers: ["area-labels-park", "area-labels-district", "area-labels-area", "area-labels-local"],
    styleLayers: [],
    defaultVisible: true,
    legend: [],
  },
  {
    id: "protected-areas",
    label: "Protected Areas",
    layers: ["protected-areas-fill"],
    styleLayers: ["protected-areas-fill"],
    defaultVisible: true,
    legend: [{ color: "#d4e8d4", label: "Parks & wilderness" }],
  },
];

// ---------------------------------------------------------------------------
// Dash pattern presets
// ---------------------------------------------------------------------------
export const DASH_PRESETS = {
  solid:  [1, 0],
  dashed: [2, 1],
  dotted: [1, 1],
};

// ---------------------------------------------------------------------------
// Layer style defaults — single source of truth for reset behaviour
// ---------------------------------------------------------------------------
// Each entry mirrors the paint values from buildStyle() in app.js.
// "line-width" is the base (low zoom) value; "line-width-max" is the high
// zoom value, used to preserve the zoom-interpolation ratio when the user
// adjusts width.
export const LAYER_STYLE_DEFAULTS = {
  trails: {
    type: "line",
    "line-color": "#666666",
    "line-width": 1,
    "line-width-max": 3,
    "line-dasharray": [2, 1],
    hasDataDrivenColor: true,
  },
  "contours-minor": {
    type: "line",
    "line-color": "#c4a882",
    "line-width": 0.5,
    "line-opacity": 0.4,
    "line-dasharray": [1, 0],
  },
  "contours-major": {
    type: "line",
    "line-color": "#b09070",
    "line-width": 0.8,
    "line-width-max": 1.5,
    "line-opacity": 0.6,
    "line-dasharray": [1, 0],
  },
  waterways: {
    type: "line",
    "line-color": "#a5bfdd",
    "line-width": 0.5,
    "line-width-max": 2,
    "line-dasharray": [1, 0],
  },
  roads: {
    type: "line",
    "line-color": "#ffffff",
    "line-width": 0.5,
    "line-width-max": 3,
    "line-dasharray": [1, 0],
  },
  "water-fill": {
    type: "fill",
    "fill-color": "#a5bfdd",
    "fill-opacity": 1.0,
  },
  "protected-areas-fill": {
    type: "fill",
    "fill-color": "#d4e8d4",
    "fill-opacity": 0.3,
  },
  pois: {
    type: "circle",
    "circle-color": "#64748b",
    "circle-radius": 4,
    hasDataDrivenColor: true,
    hasDataDrivenRadius: true,
  },
};

// The one font hosted at tiles.booot.org/fonts (see buildStyle in app.js).
export const MAP_FONT = ["Open Sans Regular"];
