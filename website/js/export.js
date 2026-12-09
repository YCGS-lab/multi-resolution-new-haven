// Export of the image in view as a GeoTIFF of real values (Plan mode, mode.js),
// for ArcGIS Pro, QGIS or R (terra::rast()).
//
// exportPlan() only builds a request; nothing is fetched until download().
// What is exported depends on the product's source (catalog.sources):
//
//   - tiler: the preset's `raw` render through titiler's bbox endpoint
//     (/datasets/<preset>/raw/bbox/<box>/<w>x<h>.tif). With a `native_grid`
//     (e.g. CHIRPS: EPSG:4326, 0.05°) the box is snapped outward to the
//     dataset's own pixels, so the file has exactly the source's cells, not
//     resampled ones. Otherwise: UTM at the source's pixel size, nearest neighbor.
//   - arcgis (raw only): exportImage as float32 TIFF in UTM at the source's
//     pixel size; `exports` adds server-side functions (3DEP: slope in degrees).
//   - cog: the pre-built file itself (its whole extent).
//
// Not exported: 8-bit images (Planet, NAIP and orthophoto colors, street maps:
// pictures, not values), Planetary Computer mosaics and Zarr (not built yet).
//
// Limits: the tiler runs on Lambda, whose responses are at most 6 MB (base64),
// so tiler exports are kept to MAX_TILER_PIXELS; ImageServers to MAX_SIDE a side.
// Larger areas are exported at coarser pixels, and the plan says so.

import { env } from "./env.js";

const MAX_TILER_PIXELS = 1_000_000; // float32, one band: ~4 MB
const MAX_SIDE = 4000;
const M_PER_DEG_LAT = 110_574;
const M_PER_DEG_LON = 111_320; // at the equator

// #region export-geometry
/** Ground width and height (m) of a lon / lat box. */
export function groundSize([w, s, e, n]) {
  const lat = ((s + n) / 2) * (Math.PI / 180);
  return [(e - w) * M_PER_DEG_LON * Math.cos(lat), (n - s) * M_PER_DEG_LAT];
}

/** NAD83 / UTM zone of the box's center (EPSG:269xx in zones 1-23, else WGS 84 / UTM). */
export function utmCrs([w, s, e, n]) {
  const lon = (w + e) / 2;
  const lat = (s + n) / 2;
  const zone = Math.min(60, Math.floor((lon + 180) / 6) + 1);
  if (lat >= 0 && zone <= 23) return { epsg: 26900 + zone, label: `NAD83 / UTM zone ${zone}N` };
  return lat >= 0 ? { epsg: 32600 + zone, label: `WGS 84 / UTM zone ${zone}N` } : { epsg: 32700 + zone, label: `WGS 84 / UTM zone ${zone}S` };
}

/** The box snapped outward to a regular lon / lat grid of `res` degrees (cells aligned on multiples of res). */
export function snapToGrid([w, s, e, n], res) {
  const fl = (v) => Math.floor(v / res + 1e-9) * res;
  const cl = (v) => Math.ceil(v / res - 1e-9) * res;
  const box = [fl(w), fl(s), Math.max(cl(e), fl(w) + res), Math.max(cl(n), fl(s) + res)].map((v) => +v.toFixed(10));
  return { box, width: Math.max(1, Math.round((box[2] - box[0]) / res)), height: Math.max(1, Math.round((box[3] - box[1]) / res)) };
}

/** Pixel size and dimensions for a ground box, coarsened until both limits hold. */
function fit(groundW, groundH, pixel, { maxSide = MAX_SIDE, maxPixels = Infinity } = {}) {
  let px = pixel;
  const dims = () => [Math.max(1, Math.round(groundW / px)), Math.max(1, Math.round(groundH / px))];
  let [w, h] = dims();
  if (w > maxSide || h > maxSide || w * h > maxPixels) {
    px = Math.max(groundW / maxSide, groundH / maxSide, Math.sqrt((groundW * groundH) / maxPixels));
    px = Math.ceil(px * 100) / 100;
    [w, h] = dims();
  }
  return { pixel: px, width: w, height: h, coarsened: px > pixel * 1.001 };
}
// #endregion export-geometry

const iso = (d) => new Date(d).toISOString().replace(".000Z", "Z");
const slug = (s) => String(s).replace(/[^A-Za-z0-9.-]+/g, "-").replace(/^-|-$/g, "");
const fmtM = (m) => (m >= 1000 ? `${+(m / 1000).toPrecision(3)} km` : `${+m.toPrecision(3)} m`);

/** The first layer of the product with values that can be exported, and its source spec. */
function exportLayer(catalog, product) {
  for (const layer of product.layers ?? []) {
    const spec = catalog.sources[layer.source];
    if (!spec) continue;
    if (spec.type === "tiler" || spec.type === "cog" || (spec.type === "arcgis" && spec.raw)) return { layer, spec };
  }
  return null;
}

/** Why a product can't be exported (for the Plan panel). */
function whyNot(catalog, product) {
  const types = new Set((product.layers ?? []).map((l) => catalog.sources[l.source]?.type));
  if (types.has("xyz")) return "Map tiles are pictures, not data values, so there is nothing to analyze in a GIS.";
  if (types.has("arcgis")) return "This service sends 8-bit colors, not measurements. Add the service to ArcGIS directly instead (copy its URL below).";
  if (types.has("pc-mosaic")) return "Export of Planetary Computer mosaics (Landsat, NAIP) is not built yet.";
  if (types.has("zarr")) return "Export of ERA5-Land (Zarr) is not built yet.";
  if (types.has("titiler-cmr")) return "Export of NISAR through titiler-cmr is not built yet.";
  return "This image can't be exported yet.";
}

// #region export-plan
/**
 * What download() would fetch for `product` at time `ctx` (Slot.ctx()) over the lon / lat
 * `bounds`, with `variant` the id of one of the source's `exports` (or null for the values):
 * {ok: true, url, filename, crs, pixel, width, height, notes[], metadata, variants[], serviceUrl}
 * or {ok: false, reason, serviceUrl}.
 */
export function exportPlan(catalog, product, ctx, bounds, variant = null) {
  const found = product && exportLayer(catalog, product);
  const serviceUrl = (product?.layers ?? []).map((l) => catalog.sources[l.source]).find((s) => s?.type === "arcgis")?.url ?? null;
  if (!found) return { ok: false, reason: product ? whyNot(catalog, product) : "No image selected.", serviceUrl };
  const { spec } = found;
  const notes = [];
  const base = {
    dataset: product.dataset,
    product: product.id,
    title: product.title || product.menu_title || product.id,
    source: product.source ?? "",
    native: product.native ?? "",
    time: ctx ? (ctx.t2 ? `${ctx.t} to ${ctx.t2}` : ctx.t) : "static",
    bounds_lonlat: bounds.map((v) => +v.toFixed(5)),
  };
  const variants = Object.entries(spec.exports ?? {}).map(([id, v]) => ({ id, label: v.label }));
  let plan;
  if (spec.type === "tiler") plan = tilerPlan(spec, ctx, bounds, notes);
  else if (spec.type === "arcgis") plan = arcgisPlan(spec, bounds, notes, spec.exports?.[variant] ?? null);
  else plan = cogPlan(spec, notes);
  if (!plan.ok) return { ...plan, serviceUrl };
  const what = variant && spec.exports?.[variant] ? slug(variant) : slug(product.id.split("/").pop());
  const when = ctx?.t ? `_${slug(ctx.t)}${ctx.t2 ? `-${slug(ctx.t2)}` : ""}` : "";
  const filename = `${slug(product.dataset)}_${what}${when}_${slug(plan.pixelLabel)}_EPSG${plan.crs.epsg}.tif`;
  const metadata = {
    ...base,
    values: variant && spec.exports?.[variant] ? spec.exports[variant].label : plan.values,
    crs: `EPSG:${plan.crs.epsg} (${plan.crs.label})`,
    pixel_size: plan.pixelLabel,
    size_px: [plan.width, plan.height],
    request: plan.url,
    exported: new Date().toISOString(),
    notes,
  };
  return { ok: true, ...plan, filename, notes, metadata, variants, serviceUrl };
}

function tilerPlan(spec, ctx, bounds, notes) {
  const root = env.services[spec.service];
  if (!root) return { ok: false, reason: `Export needs the "${spec.service}" service (cloud only).` };
  const p = new URLSearchParams();
  if (ctx && spec.time_param === "interval") p.set("datetime", `${iso(ctx.start)}/${iso(Date.parse(ctx.end) - 1000)}`);
  else if (ctx && spec.time_param) p.set("datetime", iso(ctx.start));
  const g = spec.native_grid;
  let box, width, height, crs, pixelLabel;
  if (g?.crs === "EPSG:4326") {
    // The dataset's own cells: snap out to its grid, one output pixel per cell, no resampling.
    ({ box, width, height } = snapToGrid(bounds, g.res));
    if (width * height > MAX_TILER_PIXELS) return { ok: false, reason: `Too large an area at ${g.res}° (${width} × ${height} cells); zoom in.` };
    crs = { epsg: 4326, label: "WGS 84, longitude / latitude (the dataset's own grid)" };
    pixelLabel = `${g.res}deg`;
    notes.push(`Area snapped outward to the dataset's ${g.res}° cells: the file covers ${box.join(", ")} (W, S, E, N).`);
    if (width * height <= 4) notes.push(`Your area falls in only ${width * height} cell${width * height > 1 ? "s" : ""} of this dataset.`);
  } else {
    crs = utmCrs(bounds);
    const [gw, gh] = groundSize(bounds);
    const f = fit(gw, gh, spec.pixel_m, { maxPixels: MAX_TILER_PIXELS });
    ({ width, height } = f);
    box = bounds.map((v) => +v.toFixed(6));
    pixelLabel = `${f.pixel}m`;
    p.set("dst_crs", `epsg:${crs.epsg}`);
    if (f.coarsened) notes.push(`Exported at ${fmtM(f.pixel)} pixels (native ${fmtM(spec.pixel_m)}) to stay under the tiler's size limit; zoom in for native pixels.`);
  }
  p.set("resampling", "nearest");
  p.set("reproject", "nearest");
  if (spec.derive) notes.push(`Raw bands (${spec.variables.join(", ")}); the website derives ${Object.keys(spec.derive).join(", ")} from them.`);
  const url = `${root}/datasets/${spec.preset}/raw/bbox/${box.join(",")}/${width}x${height}.tif?${p}`;
  return { ok: true, url, crs, width, height, pixelLabel, values: spec.variables.join(", ") };
}

function arcgisPlan(spec, bounds, notes, fn) {
  const crs = utmCrs(bounds);
  const [gw, gh] = groundSize(bounds);
  const f = fit(gw, gh, spec.pixel_m, { maxSide: Math.min(MAX_SIDE, spec.max_image ?? MAX_SIDE) });
  const p = new URLSearchParams({
    bbox: bounds.map((v) => v.toFixed(6)).join(","),
    bboxSR: 4326,
    imageSR: crs.epsg,
    size: `${f.width},${f.height}`,
    format: "tiff",
    pixelType: "F32",
    interpolation: "RSP_NearestNeighbor",
    renderingRule: JSON.stringify({ rasterFunction: fn?.raster_function ?? "None" }),
    f: "image",
  });
  if (spec.nodata != null) p.set("noData", spec.nodata);
  if (f.coarsened) notes.push(`Exported at ${fmtM(f.pixel)} pixels (native ${fmtM(spec.pixel_m)}) to stay under ${MAX_SIDE} pixels a side; zoom in for native pixels.`);
  if (!fn && spec.scale && spec.scale !== 1) notes.push(`Values are in the service's units; the website multiplies them by ${spec.scale} (e.g. feet to meters).`);
  return {
    ok: true,
    url: `${spec.url}/exportImage?${p}`,
    crs,
    width: f.width,
    height: f.height,
    pixelLabel: `${f.pixel}m`,
    values: (spec.bands ?? ["value"]).join(", "),
  };
}

function cogPlan(spec, notes) {
  notes.push("A pre-built snapshot: the whole file is downloaded (its own extent, not the area in view).");
  return {
    ok: true,
    url: new URL(spec.url, document.baseURI).href,
    crs: { epsg: 3857, label: "WGS 84 / Pseudo-Mercator" },
    width: spec.width,
    height: spec.height,
    pixelLabel: `${+spec.pixel_m.toPrecision(3)}m`,
    values: (spec.bands ?? []).join(", "),
  };
}
// #endregion export-plan

// #region export-download
/** Text of the metadata file saved next to the GeoTIFF. */
export function metadataText(plan) {
  const m = plan.metadata;
  const lines = [
    `${m.title}`,
    "",
    `Dataset / product: ${m.dataset} / ${m.product}`,
    `Source: ${m.source}`,
    `Native resolution: ${m.native}`,
    `Time: ${m.time}`,
    `Values: ${m.values}`,
    `CRS: ${m.crs}`,
    `Pixel size: ${m.pixel_size}; ${m.size_px[0]} x ${m.size_px[1]} pixels`,
    `Area requested (lon/lat W, S, E, N): ${m.bounds_lonlat.join(", ")}`,
    `Exported: ${m.exported} from Bowerbird (Yale Center for Geospatial Solutions)`,
    "",
    ...m.notes.map((n) => `Note: ${n}`),
    "",
    `Request: ${m.request}`,
    "",
    "Open in ArcGIS Pro: Map > Add Data > the .tif. Values are measurements, not colors:",
    "set Symbology to Stretch or Classify. In R: terra::rast(\"<file>.tif\").",
  ];
  return lines.join("\n");
}

/** Fetch the plan's GeoTIFF and save it (and its metadata .txt) under the plan's file names. */
export async function download(plan, { signal } = {}) {
  const res = await fetch(plan.url, { signal });
  const type = res.headers.get("content-type") || "";
  if (!res.ok || type.startsWith("application/json") || type.startsWith("text/")) {
    const msg = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`HTTP ${res.status}${msg ? `: ${msg}` : ""}`);
  }
  save(await res.blob(), plan.filename);
  save(new Blob([metadataText(plan)], { type: "text/plain" }), plan.filename.replace(/\.tif$/, ".txt"));
}

function save(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
// #endregion export-download
