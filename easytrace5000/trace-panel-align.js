/*!
 * @file        easytrace5000/trace-panel-align.js
 * @description Panel separation (mouse bites / V-score) layout and
 *              fiducial best-fit alignment for double-sided Side 2.
 *              The math half (PanelLayout, FiducialFit) is pure and runs
 *              in Node for tests; the UI half wires the Board Placement
 *              panel and is skipped when there is no document.
 * @license     AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const ROOT = typeof globalThis !== 'undefined' ? globalThis : window;

  // ──────────────────────────────────────────────────────────────────────
  // Panel layout (pure)
  // ──────────────────────────────────────────────────────────────────────

  const PanelLayout = {
    /** Board copies of a cols × rows array, row-major, in file space. */
    tiles(base, cols, rows, gapX, gapY) {
      const w = base.maxX - base.minX;
      const h = base.maxY - base.minY;
      const out = [];
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const minX = base.minX + c * (w + gapX);
          const minY = base.minY + r * (h + gapY);
          out.push({ col: c, row: r, minX, minY, maxX: minX + w, maxY: minY + h });
        }
      }
      return out;
    },

    /** Outer bounds of every tile. */
    panelBounds(tiles) {
      return tiles.reduce((b, t) => ({
        minX: Math.min(b.minX, t.minX), minY: Math.min(b.minY, t.minY),
        maxX: Math.max(b.maxX, t.maxX), maxY: Math.max(b.maxY, t.maxY)
      }), { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
    },

    /** Centres of `count` holes at `pitch`, symmetric about `center`, fitting inside `span`. */
    holeRow(center, span, holeDia, pitch, minCount = 2) {
      const fit = pitch > 0 ? Math.floor(Math.max(0, span - holeDia) / pitch + 1e-9) + 1 : 1;
      const count = Math.max(minCount, fit);
      const first = center - ((count - 1) * pitch) / 2;
      return Array.from({ length: count }, (_, i) => first + i * pitch);
    },

    /**
     * Breakaway tabs between neighbouring boards and their perforation
     * holes. Each tab bridges the gap; a row of holes runs along each
     * board edge it joins, `holeOffset` inside that edge.
     * @returns {{tabs: Array<{x,y,width,axis}>, holes: Array<{x,y}>}}
     *  axis: 'x' when the gap is vertical (tab runs along Y), else 'y'.
     */
    mouseBites(tiles, opts) {
      const { cols, rows, tabWidth = 4, tabsPerEdge = 2, holeDia = 0.5, holePitch = 0.8, holeOffset = 0 } = opts;
      const at = (c, r) => tiles[r * cols + c];
      const tabs = [];
      const holes = [];
      const n = Math.max(1, Math.floor(tabsPerEdge));
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const a = at(c, r);
          // Right neighbour: vertical gap, tabs spread along Y.
          if (c + 1 < cols) {
            const b = at(c + 1, r);
            const gx = (a.maxX + b.minX) / 2;
            const h = a.maxY - a.minY;
            for (let k = 0; k < n; k++) {
              const y = a.minY + (h * (k + 0.5)) / n;
              tabs.push({ x: gx, y, width: tabWidth, axis: 'x', gap: b.minX - a.maxX });
              for (const hy of this.holeRow(y, tabWidth, holeDia, holePitch)) {
                holes.push({ x: a.maxX - holeOffset, y: hy });
                holes.push({ x: b.minX + holeOffset, y: hy });
              }
            }
          }
          // Upper neighbour: horizontal gap, tabs spread along X.
          if (r + 1 < rows) {
            const b = at(c, r + 1);
            const gy = (a.maxY + b.minY) / 2;
            const w = a.maxX - a.minX;
            for (let k = 0; k < n; k++) {
              const x = a.minX + (w * (k + 0.5)) / n;
              tabs.push({ x, y: gy, width: tabWidth, axis: 'y', gap: b.minY - a.maxY });
              for (const hx of this.holeRow(x, tabWidth, holeDia, holePitch)) {
                holes.push({ x: hx, y: a.maxY - holeOffset });
                holes.push({ x: hx, y: b.minY + holeOffset });
              }
            }
          }
        }
      }
      return { tabs, holes };
    },

    /** Straight score lines across the whole panel between every row and column. */
    vScoreLines(tiles, cols, rows, overrun = 0.5) {
      const p = this.panelBounds(tiles);
      const lines = [];
      for (let c = 0; c + 1 < cols; c++) {
        const x = (tiles[c].maxX + tiles[c + 1].minX) / 2;
        lines.push({ x1: x, y1: p.minY - overrun, x2: x, y2: p.maxY + overrun });
      }
      for (let r = 0; r + 1 < rows; r++) {
        const y = (tiles[r * cols].maxY + tiles[(r + 1) * cols].minY) / 2;
        lines.push({ x1: p.minX - overrun, y1: y, x2: p.maxX + overrun, y2: y });
      }
      return lines;
    }
  };

  // ──────────────────────────────────────────────────────────────────────
  // Fiducial best fit (pure)
  // ──────────────────────────────────────────────────────────────────────

  const FiducialFit = {
    /**
     * Rigid transform (rotation + translation, no scale or mirror) that
     * maps `nominal` onto `measured` in the least-squares sense (2D
     * Kabsch / Procrustes). Exact for two points up to their distance
     * mismatch. Returns the matrix in TransformMath form {a..f}.
     * @param {Array<{x,y}>} nominal
     * @param {Array<{x,y}>} measured
     */
    fitRigid(nominal, measured) {
      const n = Math.min(nominal.length, measured.length);
      if (n < 2) return null;
      let nx = 0, ny = 0, mx = 0, my = 0;
      for (let i = 0; i < n; i++) {
        nx += nominal[i].x; ny += nominal[i].y;
        mx += measured[i].x; my += measured[i].y;
      }
      nx /= n; ny /= n; mx /= n; my /= n;
      let sxx = 0, sxy = 0; // Σ (p·q), Σ (p×q)
      for (let i = 0; i < n; i++) {
        const px = nominal[i].x - nx, py = nominal[i].y - ny;
        const qx = measured[i].x - mx, qy = measured[i].y - my;
        sxx += px * qx + py * qy;
        sxy += px * qy - py * qx;
      }
      if (Math.abs(sxx) < 1e-12 && Math.abs(sxy) < 1e-12) return null; // coincident points
      const angle = Math.atan2(sxy, sxx);
      const cos = Math.cos(angle), sin = Math.sin(angle);
      const e = mx - (cos * nx - sin * ny);
      const f = my - (sin * nx + cos * ny);
      const matrix = { a: cos, b: sin, c: -sin, d: cos, e, f };
      const residuals = [];
      let sum = 0;
      for (let i = 0; i < n; i++) {
        const p = nominal[i];
        const tx = cos * p.x - sin * p.y + e;
        const ty = sin * p.x + cos * p.y + f;
        const dx = measured[i].x - tx, dy = measured[i].y - ty;
        const d = Math.hypot(dx, dy);
        residuals.push({ dx, dy, d });
        sum += d * d;
      }
      return {
        matrix,
        angleDeg: (angle * 180) / Math.PI,
        dx: e, dy: f,
        residuals,
        rms: Math.sqrt(sum / n),
        maxResidual: Math.max(...residuals.map(r => r.d))
      };
    },

    apply(m, p) {
      return { x: m.a * p.x + m.c * p.y + m.e, y: m.b * p.x + m.d * p.y + m.f };
    }
  };

  ROOT.PanelLayout = PanelLayout;
  ROOT.FiducialFit = FiducialFit;
  if (typeof module !== 'undefined' && module.exports) module.exports = { PanelLayout, FiducialFit };

  if (typeof document === 'undefined') return;

  // ──────────────────────────────────────────────────────────────────────
  // UI: fiducial alignment panel (Board Placement → Double-Sided)
  // ──────────────────────────────────────────────────────────────────────

  const POINTS = 3;
  const t = (key, values, fallback) => {
    try {
      const s = ROOT.i18n?.t(key, values);
      if (s && s !== key) return s;
    } catch (_) { /* fall through */ }
    return fallback;
  };

  const FiducialUI = {
    ctrl: null,
    picking: -1,

    install(ctrl) {
      if (this.ctrl || !document.getElementById('ds-fiducial-panel')) return;
      this.ctrl = ctrl;
      for (let i = 0; i < POINTS; i++) {
        document.getElementById(`fid-pick-${i}`)?.addEventListener('click', () => this.startPick(i));
        document.getElementById(`fid-feature-${i}`)?.addEventListener('change', () => this.showNominal(i));
        document.getElementById(`fid-feature-${i}`)?.addEventListener('focus', () => this.refreshCandidates());
      }
      document.getElementById('fid-apply-btn')?.addEventListener('click', () => this.apply());
      document.getElementById('fid-clear-btn')?.addEventListener('click', () => this.clear());
      document.getElementById('double-sided-toggle')?.addEventListener('change', () => setTimeout(() => this.refreshCandidates(), 0));
      this.refreshCandidates();
      this.renderResult(ctrl.core.scene.doubleSided?.fiducial || null);
      // Undo, project load and flip changes all arrive as scene changes.
      ctrl.core.scene.addTransformListener?.((change) => {
        if (change.action !== 'setDoubleSided' && change.action !== 'historyRestore') return;
        this.renderResult(ctrl.core.scene.doubleSided?.fiducial || null);
        for (let i = 0; i < POINTS; i++) this.showNominal(i);
      });
    },

    /** Drill-hole centres in file space: the features a probe or a centring jog can find. */
    candidates() {
      const out = [];
      const seen = new Set();
      for (const op of this.ctrl.core.operations) {
        if (op.type !== 'drill' || op.isPanelBites) continue;
        for (const p of op.primitives || []) {
          const c = p.center || (p.type === 'obround' && p.position ? { x: p.position.x + p.width / 2, y: p.position.y + p.height / 2 } : null);
          if (!c) continue;
          const key = `${c.x.toFixed(3)},${c.y.toFixed(3)}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({ x: c.x, y: c.y, pin: !!op.isAlignmentPin, dia: p.properties?.diameter || (p.radius ? p.radius * 2 : null) });
          if (out.length >= 500) return out;
        }
      }
      // Pins first: they are what a double-sided job is aligned on.
      return out.sort((a, b) => (b.pin ? 1 : 0) - (a.pin ? 1 : 0));
    },

    refreshCandidates() {
      const list = this.candidates();
      for (let i = 0; i < POINTS; i++) {
        const sel = document.getElementById(`fid-feature-${i}`);
        if (!sel) continue;
        const keep = sel.value;
        sel.replaceChildren(new Option(t('panels.placement.fiducial.none', null, '- feature -'), ''));
        for (const c of list) {
          const label = `${c.pin ? '⊕ ' : ''}(${c.x.toFixed(2)}, ${c.y.toFixed(2)})${c.dia ? ` Ø${(+c.dia).toFixed(2)}` : ''}`;
          sel.appendChild(new Option(label, `${c.x},${c.y}`));
        }
        if ([...sel.options].some(o => o.value === keep)) sel.value = keep;
        this.showNominal(i);
      }
    },

    /** Where the uncorrected Side 2 program puts a file-space point, in machine coordinates. */
    nominalMachine(p) {
      const tr = this.ctrl.core.pipelineContext.getTransforms({ side: 'bottom' }, { uncorrected: true });
      return TransformMath.applyToPoint(tr.machineMatrix, p);
    },

    selectedFeature(i) {
      const v = document.getElementById(`fid-feature-${i}`)?.value;
      if (!v) return null;
      const [x, y] = v.split(',').map(Number);
      return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
    },

    showNominal(i) {
      const out = document.getElementById(`fid-nominal-${i}`);
      if (!out) return;
      const f = this.selectedFeature(i);
      if (!f || !this.ctrl.core.scene.doubleSided?.enabled) { out.textContent = ''; return; }
      const m = this.nominalMachine(f);
      out.textContent = t('panels.placement.fiducial.nominal', { x: m.x.toFixed(3), y: m.y.toFixed(3) }, `Expected X ${m.x.toFixed(3)} Y ${m.y.toFixed(3)}`);
    },

    startPick(i) {
      const canvas = this.ctrl.ui?.renderer?.canvas;
      if (!canvas) return;
      this.refreshCandidates();
      this.picking = i;
      this.ctrl.ui.setStatus(t('messages.fiducial.pickHint', { n: i + 1 }, `Click near a drill hole on the canvas for point ${i + 1}…`), 'info');
      const onClick = (e) => {
        canvas.removeEventListener('click', onClick, true);
        if (this.picking !== i) return;
        this.picking = -1;
        const r = canvas.getBoundingClientRect();
        const cx = (e.clientX - r.left) * (canvas.width / r.width);
        const cy = (e.clientY - r.top) * (canvas.height / r.height);
        const world = this.ctrl.ui.renderer.canvasToWorld(cx, cy);
        const p = TransformMath.applyToPoint(this.ctrl.core.scene.getWorkspaceInverse(), world);
        let best = null, bestD = Infinity;
        for (const c of this.candidates()) {
          const d = Math.hypot(c.x - p.x, c.y - p.y);
          if (d < bestD) { bestD = d; best = c; }
        }
        if (!best) {
          this.ctrl.ui.setStatus(t('messages.fiducial.noFeatures', null, 'No drill holes to align on. Load a drill file or create alignment pins.'), 'warning');
          return;
        }
        const sel = document.getElementById(`fid-feature-${i}`);
        if (sel) { sel.value = `${best.x},${best.y}`; this.showNominal(i); }
        this.ctrl.ui.setStatus(t('messages.fiducial.picked', { n: i + 1, x: best.x.toFixed(2), y: best.y.toFixed(2) }, `Point ${i + 1} set to (${best.x.toFixed(2)}, ${best.y.toFixed(2)}).`), 'success');
      };
      canvas.addEventListener('click', onClick, true);
    },

    apply() {
      const scene = this.ctrl.core.scene;
      if (!scene.doubleSided?.enabled) {
        this.ctrl.ui.setStatus(t('messages.fiducial.needDoubleSided', null, 'Enable Double-Sided PCB first.'), 'warning');
        return;
      }
      const nominal = [], measured = [], features = [];
      for (let i = 0; i < POINTS; i++) {
        const f = this.selectedFeature(i);
        const mx = parseFloat(document.getElementById(`fid-mx-${i}`)?.value);
        const my = parseFloat(document.getElementById(`fid-my-${i}`)?.value);
        if (!f || !Number.isFinite(mx) || !Number.isFinite(my)) continue;
        features.push(f);
        nominal.push(this.nominalMachine(f));
        measured.push({ x: mx, y: my });
      }
      const fit = FiducialFit.fitRigid(nominal, measured);
      if (!fit) {
        this.ctrl.ui.setStatus(t('messages.fiducial.needPoints', null, 'Pick at least two distinct features and enter their measured machine X/Y.'), 'warning');
        return;
      }
      this.ctrl.history?.push('Fiducial correction');
      scene.setDoubleSided({
        fiducial: {
          matrix: fit.matrix, angleDeg: fit.angleDeg, dx: fit.dx, dy: fit.dy,
          rms: fit.rms, maxResidual: fit.maxResidual, residuals: fit.residuals,
          points: features.map((f, i) => ({ feature: f, measured: measured[i] }))
        }
      });
      this.afterChange();
      this.renderResult(scene.doubleSided.fiducial);
      const level = fit.maxResidual > 0.1 ? 'warning' : 'success';
      this.ctrl.ui.setStatus(t('messages.fiducial.applied',
        { angle: fit.angleDeg.toFixed(3), dx: fit.dx.toFixed(3), dy: fit.dy.toFixed(3), rms: fit.rms.toFixed(3) },
        `Side 2 correction applied: rotation ${fit.angleDeg.toFixed(3)}°, offset (${fit.dx.toFixed(3)}, ${fit.dy.toFixed(3)}) mm, RMS ${fit.rms.toFixed(3)} mm.`), level);
    },

    clear() {
      const scene = this.ctrl.core.scene;
      if (!scene.doubleSided?.fiducial) return;
      this.ctrl.history?.push('Clear fiducial correction');
      scene.setDoubleSided({ fiducial: null });
      this.afterChange();
      this.renderResult(null);
      this.ctrl.ui.setStatus(t('messages.fiducial.cleared', null, 'Side 2 fiducial correction cleared.'), 'info');
    },

    /**
     * setDoubleSided already notifies a scene change, which bumps the
     * settings revision and marks computed toolpaths stale; only the
     * views need a nudge.
     */
    afterChange() {
      this.ctrl.refresh3D?.();
    },

    renderResult(fid) {
      const out = document.getElementById('fid-result');
      if (!out) return;
      if (!fid) {
        out.textContent = t('panels.placement.fiducial.inactive', null, 'No correction applied.');
        return;
      }
      const lines = [t('panels.placement.fiducial.summary',
        { angle: fid.angleDeg.toFixed(3), dx: fid.dx.toFixed(3), dy: fid.dy.toFixed(3), rms: fid.rms.toFixed(3) },
        `Rotation ${fid.angleDeg.toFixed(3)}°, offset (${fid.dx.toFixed(3)}, ${fid.dy.toFixed(3)}) mm, RMS ${fid.rms.toFixed(3)} mm`)];
      (fid.residuals || []).forEach((r, i) => lines.push(
        t('panels.placement.fiducial.residual', { n: i + 1, d: r.d.toFixed(3) }, `Point ${i + 1}: residual ${r.d.toFixed(3)} mm`)));
      out.textContent = lines.join('\n');
    }
  };

  ROOT.FiducialUI = FiducialUI;
})();
