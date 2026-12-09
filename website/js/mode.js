// Learn and Plan modes: one viewer, two audiences.
//
//   - Learn (default): for teaching. Under the viewer, what the image's
//     resolution means for the area in view: its pixel size, how many of its
//     pixels the view spans, and what that is (and isn't) enough for.
//   - Plan: for planning work in a GIS. Under the viewer, an export of the
//     image in view as a GeoTIFF of real values, with a metadata file
//     (export.js), and the service URL for layers ArcGIS can add directly.
//
// The mode is in the URL as `use=plan` (`mode` is the viewer's comparison mode)
// and on <body> as the class use-learn / use-plan, for CSS.

import { download, exportPlan, groundSize } from "./export.js";

export const MODES = ["learn", "plan"];

const STEP_WORDS = { year: "one image per year", month: "one per month", day: "one per day", hour: "one per hour", time: "one per satellite pass" };
const fmtM = (m) => (m >= 1000 ? `${+(m / 1000).toPrecision(3)} km` : `${+m.toPrecision(3)} m`);
const fmtN = (n) => (n >= 100 ? Math.round(n).toLocaleString() : +n.toPrecision(2));
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// #region mode-switch
export class ModeSwitch {
  /** `root`: the header's radio group; onChange(mode) after a change. */
  constructor(root, { onChange } = {}) {
    this.root = root;
    this.onChange = onChange;
    this.current = "learn";
    root.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => this.set(b.dataset.use)));
    // Radio group (ARIA APG): arrows move to and choose the other mode.
    root.addEventListener("keydown", (e) => {
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
      e.preventDefault();
      const next = MODES[(MODES.indexOf(this.current) + 1) % MODES.length];
      this.set(next);
      root.querySelector(`[data-use=${next}]`).focus();
    });
  }

  set(mode) {
    if (!MODES.includes(mode)) mode = "learn";
    const changed = mode !== this.current;
    this.current = mode;
    this.root.querySelectorAll("button").forEach((b) => {
      const on = b.dataset.use === mode;
      b.setAttribute("aria-checked", on);
      b.tabIndex = on ? 0 : -1;
    });
    for (const m of MODES) document.body.classList.toggle(`use-${m}`, m === mode);
    if (changed) this.onChange?.(mode);
  }
}
// #endregion mode-switch

// #region mode-panel
/** The panel under the viewer: Learn's resolution notes or Plan's export, for image A. */
export class ModePanel {
  constructor(root, catalog, viewer, modes) {
    this.root = root;
    this.catalog = catalog;
    this.viewer = viewer;
    this.modes = modes;
    this.variant = null; // id of a source's `exports` entry (e.g. 3DEP slope), or null for the values
    this.busy = false;
    this.key = "";
    this.timer = null;
    root.addEventListener("click", (e) => this.click(e));
    root.addEventListener("change", (e) => {
      if (e.target.matches(".export-variant")) {
        this.variant = e.target.value || null;
        this.render(true);
      }
    });
  }

  /** Re-render soon (the viewer calls this on every frame while panning). */
  update() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.render(), 200);
  }

  context() {
    const slot = this.viewer.slots.a;
    const product = this.viewer.drawable("a");
    const bounds = this.viewer.bounds;
    return { slot, product, bounds, ctx: product ? slot.ctx() : null };
  }

  render(force = false) {
    const { product, bounds, ctx } = this.context();
    const key = JSON.stringify([this.modes.current, product?.id, ctx?.key, bounds?.map((v) => v.toFixed(4)), this.variant, this.busy]);
    if (!force && key === this.key) return;
    this.key = key;
    if (!product || !bounds) {
      this.root.innerHTML = "";
      return;
    }
    this.root.innerHTML = this.modes.current === "plan" ? this.planHTML(product, ctx, bounds) : this.learnHTML(product, bounds);
  }

  /** The finest pixel size (m) among the product's layers, or null. */
  pixelM(product) {
    const px = product.layers.map((l) => this.catalog.sources[l.source]?.pixel_m).filter((v) => v > 0);
    return px.length ? Math.min(...px) : null;
  }

  // Learn ---------------------------------------------------------------------

  learnHTML(product, bounds) {
    const [gw, gh] = groundSize(bounds);
    const px = this.pixelM(product);
    const step = product.time?.step;
    let fit = "";
    if (px) {
      const nx = gw / px;
      const ny = gh / px;
      const verdict =
        nx * ny < 4
          ? "The whole view is about one pixel of this dataset. It can describe the area as a whole (was it a wet day here? how warm was the region?), not differences inside it. A dataset with finer pixels is needed to compare places within this view."
          : Math.min(nx, ny) < 20
            ? "Coarse for this view: broad gradients across it, but streets, fields or small watersheds fall inside single pixels."
            : "Enough pixels to map patterns inside the view. Zoom in until pixels show as blocks to see the limit of what this dataset resolves.";
      fit = `<p class="learn-fit"><strong>${fmtN(nx)} × ${fmtN(ny)} pixels</strong> of this dataset span the view
        (${fmtM(gw)} × ${fmtM(gh)}). ${verdict}</p>`;
    }
    return `<section class="learn-panel" aria-label="About this image's resolution">
      <h2>Resolution</h2>
      <dl class="mode-facts">
        <div><dt>Pixel size</dt><dd>${esc(product.native || (px ? fmtM(px) : "not given"))}</dd></div>
        ${step ? `<div><dt>How often</dt><dd>${esc(STEP_WORDS[step] ?? step)}</dd></div>` : ""}
        <div><dt>Source</dt><dd>${esc(product.source || this.catalog.attributions(product).join("; "))}</dd></div>
      </dl>
      ${fit}
      <details>
        <summary>What does "resolution" mean?</summary>
        <p><strong>Spatial resolution</strong> is the size of the ground area one pixel stands for. Everything inside a pixel is
        averaged into one value, so features smaller than a pixel can't be told apart. <strong>Temporal resolution</strong> is
        how often a new image is made. Fine pixels usually come less often (aerial photos every few years), coarse
        pixels more often (weather satellites every few minutes). Use <em>Compare</em> or <em>Grid</em> to see one place
        through datasets of different resolutions.</p>
      </details>
    </section>`;
  }

  // Plan ----------------------------------------------------------------------

  planHTML(product, ctx, bounds) {
    const plan = exportPlan(this.catalog, product, ctx, bounds, this.variant);
    const service = plan.serviceUrl
      ? `<p class="export-service">Or add the live service in ArcGIS Pro (<em>Add Data &gt; Data From Path</em>):
          <code>${esc(plan.serviceUrl)}</code> <button type="button" class="btn subtle" data-act="copy" data-text="${esc(plan.serviceUrl)}">Copy URL</button></p>`
      : "";
    if (!plan.ok) {
      return `<section class="plan-panel" aria-label="Export"><h2>Export</h2><p>${esc(plan.reason)}</p>${service}</section>`;
    }
    const variants = plan.variants.length
      ? `<label class="field">Values <select class="export-variant">
          <option value="">${esc(plan.metadata.values)}</option>
          ${plan.variants.map((v) => `<option value="${esc(v.id)}"${v.id === this.variant ? " selected" : ""}>${esc(v.label)}</option>`).join("")}
        </select></label>`
      : "";
    const mb = (plan.width * plan.height * 4) / 1e6;
    return `<section class="plan-panel" aria-label="Export">
      <h2>Export the area in view</h2>
      ${variants}
      <dl class="mode-facts">
        <div><dt>File</dt><dd><code>${esc(plan.filename)}</code> (GeoTIFF, about ${mb < 0.1 ? "<0.1" : mb.toFixed(1)} MB)</dd></div>
        <div><dt>Values</dt><dd>${esc(plan.metadata.values)}</dd></div>
        <div><dt>Coordinates</dt><dd>${esc(plan.metadata.crs)}</dd></div>
        <div><dt>Pixels</dt><dd>${esc(plan.metadata.pixel_size)}, ${plan.width} × ${plan.height}</dd></div>
        ${ctx ? `<div><dt>Time</dt><dd>${esc(plan.metadata.time)}</dd></div>` : ""}
      </dl>
      ${plan.notes.length ? `<ul class="export-notes">${plan.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}
      <p><button type="button" class="btn primary" data-act="export"${this.busy ? " disabled" : ""}>${this.busy ? "Downloading…" : "Download GeoTIFF + metadata"}</button>
        <span class="export-status" role="status"></span></p>
      <p class="export-help">In ArcGIS Pro: <em>Map &gt; Add Data</em>, pick the .tif, then set <em>Symbology</em> to Stretch or
        Classify (the file holds measurements, not colors). In R: <code>terra::rast()</code>.</p>
      ${service}
    </section>`;
  }

  async click(e) {
    const b = e.target.closest("button[data-act]");
    if (!b) return;
    if (b.dataset.act === "copy") {
      await navigator.clipboard?.writeText(b.dataset.text);
      b.textContent = "Copied";
      return;
    }
    if (b.dataset.act !== "export" || this.busy) return;
    const { product, bounds, ctx } = this.context();
    const plan = exportPlan(this.catalog, product, ctx, bounds, this.variant);
    if (!plan.ok) return;
    this.busy = true;
    this.render(true);
    let msg = "Saved.";
    try {
      await download(plan);
    } catch (err) {
      msg = `Export failed: ${err.message}`;
      console.error(err);
    }
    this.busy = false;
    this.render(true);
    const status = this.root.querySelector(".export-status");
    if (status) status.textContent = msg;
  }
}
// #endregion mode-panel
