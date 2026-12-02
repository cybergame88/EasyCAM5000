/*!
 * @file        easyshape5000/shape-layout.js
 * @description EasyShape5000 layout tools: automatic nesting on the stock
 *              sheet, drag snapping (grid, object edges/centres, vertices),
 *              align / distribute, and rectangular / circular arrays.
 *              The math half (ShapeLayout.math) is pure - no DOM, no scene -
 *              so it runs under Node for tests. The scene half turns its
 *              answers into undoable commands on the controller.
 * @license     AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const ROOT = typeof globalThis !== 'undefined' ? globalThis : window;
  const EPS = 1e-9;

  // ════════════════════════════════════════════════════════════════════
  // Pure math
  // ════════════════════════════════════════════════════════════════════

  function emptyBounds() {
    return { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  }

  function growBounds(b, x, y) {
    if (x < b.minX) b.minX = x;
    if (y < b.minY) b.minY = y;
    if (x > b.maxX) b.maxX = x;
    if (y > b.maxY) b.maxY = y;
    return b;
  }

  function unionBounds(list) {
    const b = emptyBounds();
    for (const x of list) {
      if (!x) continue;
      growBounds(b, x.minX, x.minY);
      growBounds(b, x.maxX, x.maxY);
    }
    return Number.isFinite(b.minX) ? b : null;
  }

  function boundsOfRings(rings) {
    const b = emptyBounds();
    for (const ring of rings) for (const p of ring) growBounds(b, p.x, p.y);
    return Number.isFinite(b.minX) ? b : null;
  }

  function rotatePoint(p, c, deg) {
    const r = deg * Math.PI / 180;
    const cos = Math.cos(r), sin = Math.sin(r);
    const x = p.x - c.x, y = p.y - c.y;
    return { x: c.x + x * cos - y * sin, y: c.y + x * sin + y * cos };
  }

  /** Signed area of one ring (shoelace). */
  function ringArea(ring) {
    let a = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += (ring[j].x * ring[i].y - ring[i].x * ring[j].y);
    return a / 2;
  }

  // ── Align / distribute ──────────────────────────────────────────────

  /**
   * Per-item deltas that line every item up on one edge or centre of `ref`.
   * @param {Array<{id, bounds}>} items
   * @param {'left'|'hcenter'|'right'|'top'|'vcenter'|'bottom'} mode
   * @param {{minX,minY,maxX,maxY}} ref - the selection's or the stock's box
   * @returns {Array<{id, dx, dy}>}
   */
  function alignDeltas(items, mode, ref) {
    return items.map(({ id, bounds: b }) => {
      let dx = 0, dy = 0;
      switch (mode) {
        case 'left': dx = ref.minX - b.minX; break;
        case 'right': dx = ref.maxX - b.maxX; break;
        case 'hcenter': dx = (ref.minX + ref.maxX) / 2 - (b.minX + b.maxX) / 2; break;
        case 'bottom': dy = ref.minY - b.minY; break;
        case 'top': dy = ref.maxY - b.maxY; break;
        case 'vcenter': dy = (ref.minY + ref.maxY) / 2 - (b.minY + b.maxY) / 2; break;
        default: throw new Error(`Unknown align mode ${mode}`);
      }
      return { id, dx, dy };
    });
  }

  /**
   * Equal gaps between neighbouring boxes along one axis. The two outermost
   * items stay; the rest move. Fewer than three items: nothing to do.
   * @param {'h'|'v'} axis
   */
  function distributeDeltas(items, axis) {
    if (items.length < 3) return items.map(({ id }) => ({ id, dx: 0, dy: 0 }));
    const lo = axis === 'h' ? 'minX' : 'minY';
    const hi = axis === 'h' ? 'maxX' : 'maxY';
    const sorted = [...items].sort((a, b) => (a.bounds[lo] + a.bounds[hi]) - (b.bounds[lo] + b.bounds[hi]));
    const span = sorted[sorted.length - 1].bounds[hi] - sorted[0].bounds[lo];
    const sizes = sorted.reduce((s, it) => s + (it.bounds[hi] - it.bounds[lo]), 0);
    const gap = (span - sizes) / (sorted.length - 1);
    const out = new Map();
    let cursor = sorted[0].bounds[lo];
    for (const it of sorted) {
      const d = cursor - it.bounds[lo];
      out.set(it.id, axis === 'h' ? { dx: d, dy: 0 } : { dx: 0, dy: d });
      cursor += (it.bounds[hi] - it.bounds[lo]) + gap;
    }
    return items.map(({ id }) => ({ id, ...out.get(id) }));
  }

  // ── Arrays ──────────────────────────────────────────────────────────

  /** Offsets of every copy in a rows × cols grid, the original (0,0) left out. */
  function rectArrayOffsets(rows, cols, dx, dy) {
    const out = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (r === 0 && c === 0) continue;
        out.push({ dx: c * dx, dy: r * dy, row: r, col: c });
      }
    }
    return out;
  }

  /**
   * Angles of the copies of a circular array (original at 0°). A full turn
   * spreads `count` items over 360° with no overlap at the seam; a partial
   * sweep puts the first and last item on its ends.
   */
  function circularArrayAngles(count, totalAngle) {
    if (count < 2) return [];
    const full = Math.abs(Math.abs(totalAngle) - 360) < 1e-6 || Math.abs(totalAngle) > 360;
    const step = full ? Math.sign(totalAngle || 1) * 360 / count : totalAngle / (count - 1);
    const out = [];
    for (let i = 1; i < count; i++) out.push(step * i);
    return out;
  }

  /**
   * Rigid placement of a copy turned `deg` about `center`: the translation
   * that carries the item's pivot there, and the turn about the pivot.
   * Without `rotateCopies` the copy only translates (it keeps its heading).
   */
  function circularPlacement(pivot, center, deg, rotateCopies) {
    const p = rotatePoint(pivot, center, deg);
    return { dx: p.x - pivot.x, dy: p.y - pivot.y, rotation: rotateCopies ? deg : 0 };
  }

  // ── Snapping ────────────────────────────────────────────────────────

  /**
   * Snaps a drag. Precedence: vertex-to-vertex (both axes), then per axis
   * the nearest box edge / centre line within `tol`, then the grid (hard
   * snap of the moving box's min corner, relative to `gridOrigin`).
   * @param {Object} s
   * @param {number} s.dx, s.dy               raw drag delta (world)
   * @param {Object} s.bounds                 moving box at drag start
   * @param {Array<{x,y}>} [s.points]         moving vertices at drag start
   * @param {Array<{v,min,max}>} [s.linesX]   vertical target lines
   * @param {Array<{v,min,max}>} [s.linesY]   horizontal target lines
   * @param {Array<{x,y}>} [s.targetPoints]
   * @param {number} [s.grid]                 grid pitch, 0 = off
   * @param {{x,y}} [s.gridOrigin]
   * @param {number} s.tol                    snap distance (world)
   * @returns {{dx, dy, guides: Array}}
   */
  function snapMove(s) {
    const tol = s.tol;
    const guides = [];
    // 1. Vertices.
    if (s.points?.length && s.targetPoints?.length) {
      let best = null;
      const hash = s._pointHash || buildPointHash(s.targetPoints, tol);
      for (const p of s.points) {
        const x = p.x + s.dx, y = p.y + s.dy;
        const hit = hash.nearest(x, y, tol);
        if (hit && (!best || hit.d < best.d)) best = { d: hit.d, ddx: hit.p.x - x, ddy: hit.p.y - y, p: hit.p };
      }
      if (best) {
        return { dx: s.dx + best.ddx, dy: s.dy + best.ddy, guides: [{ type: 'point', x: best.p.x, y: best.p.y }] };
      }
    }
    const b = s.bounds;
    const axis = (lines, lo, hi, raw, perpLo, perpHi) => {
      if (!lines?.length) return null;
      const cands = [b[lo] + raw, (b[lo] + b[hi]) / 2 + raw, b[hi] + raw];
      let best = null;
      for (const line of lines) {
        for (const c of cands) {
          const d = Math.abs(line.v - c);
          if (d <= tol && (!best || d < best.d)) best = { d, shift: line.v - c, line };
        }
      }
      if (!best) return null;
      return { shift: best.shift, guide: { v: best.line.v, min: Math.min(best.line.min, perpLo), max: Math.max(best.line.max, perpHi) } };
    };
    let dx = s.dx, dy = s.dy;
    const gx = axis(s.linesX, 'minX', 'maxX', s.dx, b.minY + s.dy, b.maxY + s.dy);
    const gy = axis(s.linesY, 'minY', 'maxY', s.dy, b.minX + s.dx, b.maxX + s.dx);
    const grid = s.grid > 0 ? s.grid : 0;
    const o = s.gridOrigin || { x: 0, y: 0 };
    if (gx) { dx += gx.shift; guides.push({ type: 'x', ...gx.guide }); }
    else if (grid) { const x = b.minX + s.dx; dx += (o.x + Math.round((x - o.x) / grid) * grid) - x; }
    if (gy) { dy += gy.shift; guides.push({ type: 'y', ...gy.guide }); }
    else if (grid) { const y = b.minY + s.dy; dy += (o.y + Math.round((y - o.y) / grid) * grid) - y; }
    return { dx, dy, guides };
  }

  /** Uniform hash of points for nearest-within-tolerance lookups. */
  function buildPointHash(points, tol) {
    const cell = Math.max(tol, 1e-6) * 2;
    const map = new Map();
    const key = (i, j) => i * 73856093 ^ j * 19349663;
    for (const p of points) {
      const k = key(Math.floor(p.x / cell), Math.floor(p.y / cell));
      let bucket = map.get(k);
      if (!bucket) map.set(k, bucket = []);
      bucket.push(p);
    }
    return {
      nearest(x, y, r) {
        const ci = Math.floor(x / cell), cj = Math.floor(y / cell);
        let best = null;
        for (let i = ci - 1; i <= ci + 1; i++) {
          for (let j = cj - 1; j <= cj + 1; j++) {
            for (const p of map.get(key(i, j)) || []) {
              const d = Math.hypot(p.x - x, p.y - y);
              if (d <= r && (!best || d < best.d)) best = { d, p };
            }
          }
        }
        return best;
      }
    };
  }

  // ── Nesting ─────────────────────────────────────────────────────────
  //
  // Bottom-left fill on an occupancy raster. Each part is rasterised
  // (even-odd over all its closed rings, so a hole stays free for a
  // smaller part) once per allowed rotation. A placement test asks, per
  // row of the part's mask, whether the sheet has a free run long enough
  // where the mask's run starts - O(1) with a free-run-length table. The
  // sheet marks each placed part dilated by the spacing, the test mask is
  // dilated by one cell, so a cell's worth of rasterisation error can only
  // ever widen the gap, never close it.

  /** Rasterises rings (even-odd) and open polylines into a mask on a cell grid. */
  function rasterize(rings, lines, cell, originX, originY, w, h) {
    const mask = new Uint8Array(w * h);
    // Edges once, for the scanline crossings.
    const edges = [];
    for (const ring of rings) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const a = ring[j], b = ring[i];
        if (a.y === b.y) continue;
        edges.push(a.y < b.y ? [a.x, a.y, b.x, b.y] : [b.x, b.y, a.x, a.y]);
      }
    }
    const xs = [];
    for (let row = 0; row < h; row++) {
      const y = originY + (row + 0.5) * cell;
      xs.length = 0;
      for (const e of edges) {
        if (y < e[1] || y >= e[3]) continue;
        xs.push(e[0] + (y - e[1]) * (e[2] - e[0]) / (e[3] - e[1]));
      }
      if (xs.length < 2) continue;
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        let c0 = Math.ceil((xs[k] - originX) / cell - 0.5);
        let c1 = Math.floor((xs[k + 1] - originX) / cell - 0.5);
        if (c0 < 0) c0 = 0;
        if (c1 > w - 1) c1 = w - 1;
        for (let c = c0; c <= c1; c++) mask[row * w + c] = 1;
      }
    }
    // Boundaries and open paths: every cell a segment passes through. This
    // also catches slivers thinner than a cell the centre test misses.
    const mark = (x, y) => {
      const c = Math.floor((x - originX) / cell), r = Math.floor((y - originY) / cell);
      if (c >= 0 && c < w && r >= 0 && r < h) mask[r * w + c] = 1;
    };
    const walk = (pts, closed) => {
      const n = pts.length;
      for (let i = 0; i < (closed ? n : n - 1); i++) {
        const a = pts[i], b = pts[(i + 1) % n];
        const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / (cell * 0.5)));
        for (let s = 0; s <= steps; s++) mark(a.x + (b.x - a.x) * s / steps, a.y + (b.y - a.y) * s / steps);
      }
    };
    for (const ring of rings) walk(ring, true);
    for (const line of lines) walk(line, false);
    return mask;
  }

  /** Disc dilation of a mask by `r` cells. */
  function dilate(mask, w, h, r) {
    if (r <= 0) return mask;
    const offsets = [];
    for (let dy = -r; dy <= r; dy++) {
      const span = Math.floor(Math.sqrt(r * r - dy * dy) + 1e-9);
      offsets.push([dy, span]);
    }
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (!mask[y * w + x]) continue;
        for (const [dy, span] of offsets) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          const x0 = Math.max(0, x - span), x1 = Math.min(w - 1, x + span);
          out.fill(1, yy * w + x0, yy * w + x1 + 1);
        }
      }
    }
    return out;
  }

  /** Row runs [[start, length], …] per row of a mask. */
  function rowRuns(mask, w, h) {
    const rows = [];
    for (let y = 0; y < h; y++) {
      const runs = [];
      let x = 0;
      while (x < w) {
        if (!mask[y * w + x]) { x++; continue; }
        const s = x;
        while (x < w && mask[y * w + x]) x++;
        runs.push([s, x - s]);
      }
      rows.push(runs);
    }
    return rows;
  }

  /**
   * One part at one rotation, rasterised on the sheet's cell grid.
   * Returns null for a part with no geometry.
   */
  function buildVariant(part, deg, cell, spacingCells) {
    const pivot = part.pivot;
    const rot = (p) => (deg ? rotatePoint(p, pivot, deg) : p);
    const rings = part.rings.map(r => r.map(rot));
    const lines = (part.lines || []).map(l => l.map(rot));
    const bb = boundsOfRings([...rings, ...lines]);
    if (!bb) return null;
    const pad = spacingCells + 1;
    const ox = bb.minX - pad * cell, oy = bb.minY - pad * cell;
    const w = Math.max(1, Math.ceil((bb.maxX - bb.minX) / cell) + 2 * pad);
    const h = Math.max(1, Math.ceil((bb.maxY - bb.minY) / cell) + 2 * pad);
    const raw = rasterize(rings, lines, cell, ox, oy, w, h);
    const solid = part.useHoles === false ? fillHoles(raw, w, h) : raw;
    // The solid mask already covers every cell the outline crosses. Placed
    // parts mark their mask grown by spacing + 1 cell: two masks may then
    // only sit (spacing/cell + 1) cell centres apart, which keeps the true
    // gap at or above the spacing even diagonally.
    const test = solid;
    const occ = dilate(solid, w, h, spacingCells + 1);
    const testRuns = rowRuns(test, w, h);
    // Trim empty border rows/cols of the test mask so the search starts at the part.
    let r0 = 0, r1 = h - 1;
    while (r0 < h && testRuns[r0].length === 0) r0++;
    while (r1 > r0 && testRuns[r1].length === 0) r1--;
    let c0 = w, c1 = 0;
    for (let r = r0; r <= r1; r++) for (const [s, n] of testRuns[r]) { if (s < c0) c0 = s; if (s + n - 1 > c1) c1 = s + n - 1; }
    return { deg, w, h, ox, oy, bb, test: testRuns, occ, r0, r1, c0, c1 };
  }

  /** Mask with every enclosed empty region filled (holes not reusable). */
  function fillHoles(mask, w, h) {
    const outside = new Uint8Array(w * h);
    const stack = [];
    const push = (x, y) => {
      if (x < 0 || y < 0 || x >= w || y >= h) return;
      const i = y * w + x;
      if (outside[i] || mask[i]) return;
      outside[i] = 1;
      stack.push(i);
    };
    for (let x = 0; x < w; x++) { push(x, 0); push(x, h - 1); }
    for (let y = 0; y < h; y++) { push(0, y); push(w - 1, y); }
    while (stack.length) {
      const i = stack.pop();
      const x = i % w, y = (i - x) / w;
      push(x + 1, y); push(x - 1, y); push(x, y + 1); push(x, y - 1);
    }
    const out = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) out[i] = outside[i] ? 0 : 1;
    return out;
  }

  function rotationsFor(mode) {
    switch (mode) {
      case 'none': return [0];
      case 'half': return [0, 180];
      case 'quarter': return [0, 90, 180, 270];
      case 'free15': return Array.from({ length: 24 }, (_, i) => i * 15);
      case 'free5': return Array.from({ length: 72 }, (_, i) => i * 5);
      default:
        if (Array.isArray(mode)) return mode;
        return [0, 90, 180, 270];
    }
  }

  /**
   * Nests parts on a rectangular sheet.
   * @param {Array<{id, rings: Array<Array<{x,y}>>, lines?, pivot:{x,y}, area?}>} parts - world geometry
   * @param {{minX,minY,maxX,maxY}} sheet
   * @param {Object} [opts]
   * @param {number} [opts.spacing=1]     minimum gap between parts (mm)
   * @param {string|number[]} [opts.rotations='quarter']
   * @param {boolean} [opts.useHoles=true]
   * @param {number} [opts.cell]          raster pitch; auto when omitted
   * @param {number} [opts.maxCells=250000]
   * @returns {{placements: Array<{id, rotation, dx, dy}>, unplaced: Array<id>, utilization: number, cell: number}}
   */
  function nestParts(parts, sheet, opts = {}) {
    const spacing = Math.max(0, opts.spacing ?? 1);
    const rotations = rotationsFor(opts.rotations ?? 'quarter');
    const sheetW = sheet.maxX - sheet.minX, sheetH = sheet.maxY - sheet.minY;
    if (!(sheetW > 0 && sheetH > 0)) throw new Error('Sheet has no area');
    const prepared = parts.map(p => {
      const bb = boundsOfRings([...(p.rings || []), ...(p.lines || [])]);
      const area = p.area ?? Math.abs((p.rings || []).reduce((s, r) => s + ringArea(r), 0));
      return { ...p, bb, area: area || (bb ? (bb.maxX - bb.minX) * (bb.maxY - bb.minY) : 0) };
    }).filter(p => p.bb);
    const minDim = prepared.reduce((m, p) => Math.min(m, p.bb.maxX - p.bb.minX || Infinity, p.bb.maxY - p.bb.minY || Infinity), Infinity);
    const maxDim = Math.max(sheetW, sheetH);
    const maxCells = opts.maxCells || 250000;
    let cell = opts.cell || Math.max(maxDim / 600, Math.min(maxDim / 200, (Number.isFinite(minDim) ? minDim : maxDim) / 10, spacing > 0 ? spacing / 2 : Infinity));
    cell = Math.max(cell, Math.sqrt(sheetW * sheetH / maxCells));
    const W = Math.floor(sheetW / cell), H = Math.floor(sheetH / cell);
    const spacingCells = Math.ceil(spacing / cell);
    const occ = new Uint8Array(W * H);
    // freeLen[y*W+x]: free cells from x rightwards in row y.
    const freeLen = new Int32Array(W * H);
    const refreshRow = (y) => {
      let run = 0;
      for (let x = W - 1; x >= 0; x--) {
        run = occ[y * W + x] ? 0 : run + 1;
        freeLen[y * W + x] = run;
      }
    };
    for (let y = 0; y < H; y++) refreshRow(y);

    const fits = (v, gx, gy) => {
      for (let r = v.r0; r <= v.r1; r++) {
        const runs = v.test[r];
        if (!runs.length) continue;
        const row = (gy + r) * W + gx;
        for (const [s, n] of runs) if (freeLen[row + s] < n) return false;
      }
      return true;
    };

    // Largest first: big parts settle the sheet, small ones fill gaps.
    prepared.sort((a, b) => b.area - a.area);
    const placements = [];
    const unplaced = [];
    let usedArea = 0;
    for (const part of prepared) {
      let best = null;
      for (const deg of rotations) {
        const v = buildVariant(part, deg, cell, spacingCells);
        if (!v || v.c0 > v.c1) continue;
        // Mask placed at (gx, gy) puts mask cell (i, j) on sheet cell (gx+i, gy+j).
        const gxMin = -v.c0, gxMax = W - 1 - v.c1;
        const gyMin = -v.r0, gyMax = H - 1 - v.r1;
        if (gxMax < gxMin || gyMax < gyMin) continue;
        let found = null;
        for (let gy = gyMin; gy <= gyMax && !found; gy++) {
          if (best && gy + v.r1 > best.top) break; // cannot beat the best top
          for (let gx = gxMin; gx <= gxMax; gx++) {
            if (fits(v, gx, gy)) { found = { gx, gy }; break; }
          }
        }
        if (!found) continue;
        const top = found.gy + v.r1, right = found.gx + v.c1;
        if (!best || top < best.top || (top === best.top && right < best.right)) best = { v, ...found, top, right };
      }
      if (!best) { unplaced.push(part.id); continue; }
      const { v, gx, gy } = best;
      // Mark the spacing-dilated footprint; rows touched get their runs rebuilt.
      for (let r = 0; r < v.h; r++) {
        const sy = gy + r;
        if (sy < 0 || sy >= H) continue;
        let touched = false;
        for (let c = 0; c < v.w; c++) {
          if (!v.occ[r * v.w + c]) continue;
          const sx = gx + c;
          if (sx < 0 || sx >= W) continue;
          occ[sy * W + sx] = 1;
          touched = true;
        }
        if (touched) refreshRow(sy);
      }
      // World translation: the rotated part's raster origin onto sheet cell (gx, gy).
      const dx = sheet.minX + gx * cell - v.ox;
      const dy = sheet.minY + gy * cell - v.oy;
      placements.push({ id: part.id, rotation: v.deg, dx, dy, pivot: part.pivot });
      usedArea += part.area;
    }
    return { placements, unplaced, utilization: usedArea / (sheetW * sheetH), cell };
  }

  /** Applies a placement to geometry (for tests and previews). */
  function applyPlacement(rings, placement) {
    return rings.map(r => r.map(p => {
      const q = placement.rotation ? rotatePoint(p, placement.pivot, placement.rotation) : p;
      return { x: q.x + placement.dx, y: q.y + placement.dy };
    }));
  }

  const math = {
    unionBounds, boundsOfRings, rotatePoint, ringArea,
    alignDeltas, distributeDeltas,
    rectArrayOffsets, circularArrayAngles, circularPlacement,
    snapMove, buildPointHash,
    rasterize, dilate, fillHoles, nestParts, applyPlacement, rotationsFor
  };

  // ════════════════════════════════════════════════════════════════════
  // Scene side (browser only)
  // ════════════════════════════════════════════════════════════════════

  const STORAGE_KEY = 'easyshape5000.snap';
  const SNAP_PX = 8;
  const MAX_SNAP_POINTS = 4000;

  function t(key, values) {
    return ROOT.i18n ? ROOT.i18n.t(key, values) : key;
  }

  /** World-space rigid change to a node: turn `deg` about its pivot, then move (dx, dy). */
  function rigidTransformFields(node, deg, dx, dy) {
    const tr = node.transform;
    let localDeg = deg;
    let local = { x: dx, y: dy };
    if (node.parent && node.parent.kind !== 'root') {
      const P = node.parent.getWorldMatrix();
      if (ROOT.TransformMath.det(P) < 0) localDeg = -deg;
      local = ROOT.TranslateCommand.toLocalDelta(node, dx, dy);
    }
    return { x: tr.x + local.x, y: tr.y + local.y, rotation: normDeg(tr.rotation + localDeg) };
  }

  function normDeg(d) {
    let r = d % 360;
    if (r > 180) r -= 360;
    if (r <= -180) r += 360;
    return Math.abs(r) < 1e-9 ? 0 : +r.toFixed(9);
  }

  /** World pivot a node's rotation turns about. */
  function worldPivot(node) {
    const tr = node.transform;
    const c = tr.rotationCenter || node.getLocalBoundsCentre();
    const local = { x: tr.x + c.x, y: tr.y + c.y };
    if (!node.parent || node.parent.kind === 'root') return local;
    return ROOT.TransformMath.applyToPoint(node.parent.getWorldMatrix(), local);
  }

  function snapshotTransform(node) {
    const tr = node.transform;
    return { x: tr.x, y: tr.y, rotation: tr.rotation, rotationCenter: tr.rotationCenter ? { ...tr.rotationCenter } : null };
  }

  /** Buckets that reference any shape under these nodes go stale. */
  function invalidateFor(ctrl, nodeIds) {
    const panel = ctrl.ui.opsPanel;
    if (!panel) return false;
    const shapeIds = new Set();
    for (const id of nodeIds) {
      const node = ctrl.scene.findNode(id);
      if (node) for (const sid of ctrl.scene.collectShapeIds(node)) shapeIds.add(sid);
    }
    let staled = false;
    const reason = { key: 'messages.operations.sourceChanged' };
    for (const bucket of panel.getAllBuckets()) {
      if (!bucket.shapeRefs.some(ref => shapeIds.has(ref))) continue;
      if (ctrl.core.store.invalidateOperationState(bucket.id, reason)) {
        panel.updateBucketDOM(bucket, ctrl.core);
        staled = true;
      }
    }
    return staled;
  }

  // ── Commands ────────────────────────────────────────────────────────

  const Base = ROOT.CompositeCommand ? Object.getPrototypeOf(ROOT.CompositeCommand.prototype).constructor : class {};

  /** Several nodes' x / y / rotation set at once; one history entry, one refresh. */
  class LayoutTransformCommand extends Base {
    constructor(entries, label) {
      super();
      this.entries = entries.map(e => ({ id: e.id, prev: { ...e.prev }, next: { ...e.next } }));
      this._label = label;
    }
    apply(ctrl, which) {
      for (const e of this.entries) {
        const node = ctrl.scene.findNode(e.id);
        if (!node) continue;
        Object.assign(node.transform, e[which]);
        node.markDirty();
      }
      ctrl.scene.recomputeBoardBoundsFromShapes();
      const staled = invalidateFor(ctrl, this.entries.map(e => e.id));
      ctrl.afterMutation();
      if (staled) ctrl.refresh3D?.();
    }
    execute(ctrl) { this.apply(ctrl, 'next'); }
    undo(ctrl) { this.apply(ctrl, 'prev'); }
    get label() { return ROOT.i18n ? ROOT.i18n.format(this._label) : 'Layout'; }
  }

  /** Inserts copies (made once, kept by reference so redo re-inserts the same nodes). */
  class AddNodesCommand extends Base {
    constructor(entries, label) {
      super();
      this.entries = entries; // [{ node, parentId, index }]
      this._label = label;
      this.priorSelection = null;
    }
    execute(ctrl) {
      if (this.priorSelection === null) this.priorSelection = ctrl.selection.toArray();
      for (const e of this.entries) ctrl.scene.reinsertShape(e.node, e.parentId, e.index);
      ctrl.scene.recomputeBoardBoundsFromShapes();
      ctrl.selection.replace(this.entries.map(e => e.node.id));
      ctrl.afterMutation();
    }
    undo(ctrl) {
      for (let i = this.entries.length - 1; i >= 0; i--) ctrl.scene.removeNode(this.entries[i].node.id);
      ctrl.selection.replace((this.priorSelection || []).filter(id => ctrl.scene.findNode(id)));
      ctrl.afterMutation();
    }
    get label() { return ROOT.i18n ? ROOT.i18n.format(this._label) : 'Array'; }
  }

  // ── Cloning ─────────────────────────────────────────────────────────

  function clonePrimitive(p) {
    const copy = Object.assign(Object.create(Object.getPrototypeOf(p)), p);
    if (p.properties) copy.properties = { ...p.properties };
    return copy;
  }

  /**
   * A copy of a node and its subtree. Shapes share their source geometry
   * (primitive data, mesh triangles) and keep their project source tag, so
   * a project save stores them as further uses of the same import.
   */
  function cloneNode(node) {
    let copy;
    if (node.kind === 'shape') {
      // ShapeNode is not a global: its own constructor builds the copy.
      copy = new node.constructor(clonePrimitive(node.primitive), node.sourceFile, node.label);
      if (node.mesh) copy.mesh = node.mesh;
      if (node.projectSourceKey !== undefined) copy.projectSourceKey = node.projectSourceKey;
      if (node.projectImportIndex !== undefined) copy.projectImportIndex = node.projectImportIndex;
    } else {
      copy = new node.constructor(node.label);
      copy.collapsed = true;
      for (const child of node.children || []) copy.addChild(cloneNode(child));
    }
    copy.visible = node.visible;
    copy.locked = false;
    copy.transform = JSON.parse(JSON.stringify(node.transform));
    copy.markDirty();
    return copy;
  }

  // ── Geometry extraction ─────────────────────────────────────────────

  /** World rings (closed) and polylines (open) of every visible shape under a node. */
  function nodeGeometry(scene, node) {
    const rings = [];
    const lines = [];
    const Tess = ROOT.GeometryTessellation;
    for (const sid of scene.collectShapeIds(node)) {
      const s = scene.findShape(sid);
      if (!s || !s.isVisible) continue;
      const M = s.getWorldMatrix();
      const map = (pts) => pts.map(p => ROOT.TransformMath.applyToPoint(M, p));
      const p = s.primitive;
      const boxRing = (b) => [{ x: b.minX, y: b.minY }, { x: b.maxX, y: b.minY }, { x: b.maxX, y: b.maxY }, { x: b.minX, y: b.maxY }];
      if (s.mesh) {
        // A mesh's footprint: the world box of its placed triangles.
        const wb = scene.getShapeWorldBounds(s);
        rings.push(boxRing(wb));
        continue;
      }
      if (p?.type === 'path' && p.contours?.length) {
        for (const contour of p.contours) {
          const dense = Tess?.contourArcsToPath ? Tess.contourArcsToPath(contour) : contour;
          const pts = dense.points || [];
          if (pts.length < 2) continue;
          if (p.closed !== false && pts.length >= 3) rings.push(map(pts));
          else lines.push(map(pts));
        }
      } else if (p?.type === 'circle') {
        const n = 64;
        const pts = [];
        for (let i = 0; i < n; i++) {
          const a = i / n * Math.PI * 2;
          pts.push({ x: p.center.x + p.radius * Math.cos(a), y: p.center.y + p.radius * Math.sin(a) });
        }
        rings.push(map(pts));
      } else if ((p?.type === 'rectangle' || p?.type === 'obround') && p.position) {
        const { x, y } = p.position;
        rings.push(map([{ x, y }, { x: x + p.width, y }, { x: x + p.width, y: y + p.height }, { x, y: y + p.height }]));
      } else {
        // Anything else: its local box, placed.
        rings.push(map(boxRing(s.getLocalBounds())));
      }
    }
    return { rings, lines };
  }

  function nodeWorldBounds(scene, node) {
    return unionBounds(scene.collectShapeIds(node).map(id => scene.findShape(id)).filter(Boolean).map(s => scene.getShapeWorldBounds(s)));
  }

  function samplePoints(scene, nodes, limit) {
    const out = [];
    for (const node of nodes) {
      const { rings, lines } = nodeGeometry(scene, node);
      for (const pts of [...rings, ...lines]) for (const p of pts) out.push(p);
    }
    if (out.length <= limit) return out;
    const step = out.length / limit;
    const picked = [];
    for (let i = 0; i < limit; i++) picked.push(out[Math.floor(i * step)]);
    return picked;
  }

  // ════════════════════════════════════════════════════════════════════
  // Controller integration
  // ════════════════════════════════════════════════════════════════════

  function loadSnapSettings() {
    const defaults = { enabled: true, objects: true, grid: 1 };
    try {
      const raw = ROOT.localStorage?.getItem(STORAGE_KEY);
      return raw ? { ...defaults, ...JSON.parse(raw) } : defaults;
    } catch {
      return defaults;
    }
  }

  function saveSnapSettings(s) {
    try { ROOT.localStorage?.setItem(STORAGE_KEY, JSON.stringify(s)); } catch { /* per-viewer convenience only */ }
  }

  /** The usable sheet: the stock box minus its margin, or null without stock. */
  function stockSheet(ctrl) {
    const stock = ctrl.core.stock;
    if (!(stock?.width > 0 && stock?.length > 0)) return null;
    const sp = ctrl.stockPlacement || { minX: 0, minY: 0 };
    const m = Math.max(0, Number(stock.margin) || 0);
    const sheet = { minX: sp.minX + m, minY: sp.minY + m, maxX: sp.minX + stock.width - m, maxY: sp.minY + stock.length - m };
    return sheet.maxX > sheet.minX && sheet.maxY > sheet.minY ? sheet : null;
  }

  function stockBox(ctrl) {
    const stock = ctrl.core.stock;
    if (!(stock?.width > 0 && stock?.length > 0)) return null;
    const sp = ctrl.stockPlacement || { minX: 0, minY: 0 };
    return { minX: sp.minX, minY: sp.minY, maxX: sp.minX + stock.width, maxY: sp.minY + stock.length };
  }

  /** Items the layout tools act on: the selection's top-level movable nodes. */
  function selectedItems(ctrl, ids = null) {
    return ctrl.getTopLevelActionableIds(ids).map(id => {
      const node = ctrl.scene.findNode(id);
      const bounds = node ? nodeWorldBounds(ctrl.scene, node) : null;
      return bounds ? { id, node, bounds } : null;
    }).filter(Boolean);
  }

  function translateEntries(ctrl, deltas) {
    const entries = [];
    for (const { id, dx, dy } of deltas) {
      if (Math.abs(dx) < EPS && Math.abs(dy) < EPS) continue;
      const node = ctrl.scene.findNode(id);
      if (!node) continue;
      entries.push({ id, prev: snapshotTransform(node), next: { ...snapshotTransform(node), ...rigidTransformFields(node, 0, dx, dy) } });
    }
    return entries;
  }

  function align(ctrl, mode, relativeTo = 'selection') {
    const items = selectedItems(ctrl);
    if (items.length === 0) { ctrl.ui.setStatus(t('messages.layout.selectSomething'), 'warning'); return; }
    let ref;
    if (relativeTo === 'stock') {
      ref = stockBox(ctrl);
      if (!ref) { ctrl.ui.setStatus(t('messages.layout.noStock'), 'warning'); return; }
    } else {
      if (items.length < 2) { ctrl.ui.setStatus(t('messages.layout.alignNeedsTwo'), 'warning'); return; }
      ref = unionBounds(items.map(i => i.bounds));
    }
    const entries = translateEntries(ctrl, alignDeltas(items, mode, ref));
    if (entries.length === 0) return;
    ctrl.history.executeAndRecord(new LayoutTransformCommand(entries, { key: 'history.align', values: { count: entries.length } }));
  }

  function distribute(ctrl, axis) {
    const items = selectedItems(ctrl);
    if (items.length < 3) { ctrl.ui.setStatus(t('messages.layout.distributeNeedsThree'), 'warning'); return; }
    const entries = translateEntries(ctrl, distributeDeltas(items, axis));
    if (entries.length === 0) return;
    ctrl.history.executeAndRecord(new LayoutTransformCommand(entries, { key: 'history.distribute', values: { count: entries.length } }));
  }

  /**
   * Array of the selection. Rectangular: rows × cols at a pitch (0 = the
   * selection's size plus 5 mm). Circular: `count` items over `angle`
   * about `center` (program coordinates: relative to the origin).
   */
  function makeArray(ctrl, spec) {
    const items = selectedItems(ctrl);
    if (items.length === 0) { ctrl.ui.setStatus(t('messages.layout.selectSomething'), 'warning'); return; }
    const box = unionBounds(items.map(i => i.bounds));
    const placements = [];
    if (spec.type === 'circular') {
      const count = Math.max(2, Math.min(500, Math.round(spec.count || 0)));
      const origin = ctrl.scene.transform.origin;
      const center = { x: origin.x + (Number(spec.cx) || 0), y: origin.y + (Number(spec.cy) || 0) };
      const pivot = { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 };
      const rotate = spec.rotate !== false;
      for (const deg of circularArrayAngles(count, Number(spec.angle) || 360)) {
        placements.push((node) => {
          // Rotating copies: each node turns rigidly about the array centre
          // (its pivot carried round, plus the same turn about the pivot).
          // Fixed heading: the selection moves as one body, its centre carried round.
          const from = rotate ? worldPivot(node) : pivot;
          const { dx, dy, rotation } = circularPlacement(from, center, deg, rotate);
          return { deg: rotation, dx, dy };
        });
      }
    } else {
      const rows = Math.max(1, Math.min(200, Math.round(spec.rows || 1)));
      const cols = Math.max(1, Math.min(200, Math.round(spec.cols || 1)));
      const dx = Number(spec.dx) || (box.maxX - box.minX + 5);
      const dy = Number(spec.dy) || (box.maxY - box.minY + 5);
      for (const off of rectArrayOffsets(rows, cols, dx, dy)) placements.push(() => ({ deg: 0, dx: off.dx, dy: off.dy }));
    }
    if (placements.length === 0) { ctrl.ui.setStatus(t('messages.layout.arrayNothing'), 'warning'); return; }
    if (placements.length * items.length > 2000) { ctrl.ui.setStatus(t('messages.layout.arrayTooMany'), 'warning'); return; }
    const entries = [];
    for (const place of placements) {
      for (const { node } of items) {
        const copy = cloneNode(node);
        const parent = node.parent && node.parent.kind !== 'root' ? node.parent : null;
        // Place against the original: the copy has the same frame until inserted.
        const { deg, dx, dy } = place(node);
        Object.assign(copy.transform, rigidTransformFields(node, deg, dx, dy));
        copy.markDirty();
        entries.push({ node: copy, parentId: parent ? parent.id : null, index: -1 });
      }
    }
    ctrl.history.executeAndRecord(new AddNodesCommand(entries, { key: 'history.array', values: { count: entries.length } }));
    ctrl.ui.setStatus(t('messages.layout.arrayDone', { count: entries.length }), 'success');
  }

  /** Default spacing: the largest tool on the nodes' buckets plus 1 mm. */
  function defaultSpacing(ctrl, nodes) {
    let tool = 0;
    const shapeIds = new Set(nodes.flatMap(n => ctrl.scene.collectShapeIds(n)));
    for (const bucket of ctrl.ui.opsPanel?.getAllBuckets() || []) {
      if (!bucket.shapeRefs.some(ref => shapeIds.has(ref))) continue;
      const d = Number(bucket.settings?.toolDiameter ?? ctrl.parameterStore.getAllParameters(bucket.id)?.toolDiameter);
      if (d > tool) tool = d;
    }
    return (tool || 3.175) + 1;
  }

  async function nest(ctrl, opts = {}) {
    const sheet = stockSheet(ctrl);
    if (!sheet) { ctrl.ui.setStatus(t('messages.layout.noStock'), 'warning'); return null; }
    let ids = ctrl.getTopLevelActionableIds();
    if (ids.length === 0) ids = ctrl.getTopLevelActionableIds(ctrl.scene.root.children.map(n => n.id));
    const nodes = ids.map(id => ctrl.scene.findNode(id)).filter(Boolean);
    if (nodes.length === 0) { ctrl.ui.setStatus(t('messages.layout.selectSomething'), 'warning'); return null; }
    const spacing = Number.isFinite(opts.spacing) && opts.spacing >= 0 ? opts.spacing : defaultSpacing(ctrl, nodes);
    const parts = nodes.map(node => {
      const { rings, lines } = nodeGeometry(ctrl.scene, node);
      return { id: node.id, rings, lines, pivot: worldPivot(node), useHoles: opts.useHoles !== false };
    }).filter(p => p.rings.length || p.lines.length);
    const run = () => nestParts(parts, sheet, { spacing, rotations: opts.rotations || 'quarter', useHoles: opts.useHoles !== false });
    const result = ctrl.ui.runTask ? await ctrl.ui.runTask(t('messages.layout.nesting'), async () => { await new Promise(r => setTimeout(r, 0)); return run(); }) : run();
    const entries = [];
    for (const pl of result.placements) {
      const node = ctrl.scene.findNode(pl.id);
      if (!node) continue;
      entries.push({ id: pl.id, prev: snapshotTransform(node), next: { ...snapshotTransform(node), ...rigidTransformFields(node, pl.rotation, pl.dx, pl.dy) } });
    }
    // Parts that did not fit wait in a column right of the sheet.
    let cursorY = sheet.minY;
    for (const id of result.unplaced) {
      const node = ctrl.scene.findNode(id);
      const b = node && nodeWorldBounds(ctrl.scene, node);
      if (!b) continue;
      const dx = sheet.maxX + spacing * 3 - b.minX, dy = cursorY - b.minY;
      cursorY += (b.maxY - b.minY) + spacing;
      entries.push({ id, prev: snapshotTransform(node), next: { ...snapshotTransform(node), ...rigidTransformFields(node, 0, dx, dy) } });
    }
    if (entries.length) ctrl.history.executeAndRecord(new LayoutTransformCommand(entries, { key: 'history.nest', values: { count: result.placements.length } }));
    const pct = (result.utilization * 100).toFixed(1);
    if (result.unplaced.length) {
      ctrl.ui.setStatus(t('messages.layout.nestPartial', { placed: result.placements.length, unplaced: result.unplaced.length, percent: pct }), 'warning');
    } else {
      ctrl.ui.setStatus(t('messages.layout.nestDone', { placed: result.placements.length, percent: pct }), 'success');
    }
    return result;
  }

  // ── Drag snapping ───────────────────────────────────────────────────

  /**
   * A snap session for one drag: targets are collected once, at the start.
   * snap(dx, dy, bypass) answers the snapped delta and the guides to draw.
   */
  function createSnapSession(ctrl, dragIds) {
    const settings = ctrl.snapSettings || loadSnapSettings();
    const scene = ctrl.scene;
    const topIds = ctrl.getTopLevelActionableIds(dragIds);
    const moving = topIds.map(id => scene.findNode(id)).filter(Boolean);
    const movingShapes = new Set(moving.flatMap(n => scene.collectShapeIds(n)));
    const bounds = unionBounds(moving.map(n => nodeWorldBounds(scene, n)));
    if (!bounds) return null;
    const linesX = [], linesY = [];
    const addBox = (b) => {
      if (!b) return;
      const cx = (b.minX + b.maxX) / 2, cy = (b.minY + b.maxY) / 2;
      for (const v of [b.minX, cx, b.maxX]) linesX.push({ v, min: b.minY, max: b.maxY });
      for (const v of [b.minY, cy, b.maxY]) linesY.push({ v, min: b.minX, max: b.maxX });
    };
    const others = [];
    if (settings.objects) {
      for (const sid of scene.collectShapeIds(scene.root)) {
        if (movingShapes.has(sid)) continue;
        const s = scene.findShape(sid);
        if (!s || !s.isVisible) continue;
        others.push(s);
        addBox(scene.getShapeWorldBounds(s));
      }
      addBox(stockBox(ctrl));
    }
    const origin = scene.transform.origin;
    const targetPoints = settings.objects ? samplePoints(scene, others, MAX_SNAP_POINTS) : [];
    if (settings.objects) targetPoints.push({ x: origin.x, y: origin.y });
    const points = settings.objects ? samplePoints(scene, moving, 400) : [];
    let hash = null;
    return {
      snap(dx, dy, bypass) {
        if (bypass || !settings.enabled) return { dx, dy, guides: [] };
        const r = ctrl.ui.renderer;
        const tol = SNAP_PX * (ROOT.devicePixelRatio || 1) / (r?.viewScale || 1);
        if (!hash && targetPoints.length) hash = buildPointHash(targetPoints, tol);
        return snapMove({ dx, dy, bounds, points, linesX, linesY, targetPoints, grid: Number(settings.grid) || 0, gridOrigin: origin, tol, _pointHash: hash });
      }
    };
  }

  function drawGuides(ui, ctx, core, guides) {
    if (!guides?.length) return;
    const fc = core.frameCache;
    const uiScale = core.devicePixelRatio || 1;
    ctx.save();
    ctx.strokeStyle = ui.readCSSVar('--color-interaction-snap', '#f472b6');
    ctx.fillStyle = ctx.strokeStyle;
    ctx.lineWidth = (1 * uiScale) * fc.invScale;
    ctx.setLineDash([3 * fc.invScale, 3 * fc.invScale]);
    for (const g of guides) {
      ctx.beginPath();
      if (g.type === 'x') { ctx.moveTo(g.v, g.min); ctx.lineTo(g.v, g.max); }
      else if (g.type === 'y') { ctx.moveTo(g.min, g.v); ctx.lineTo(g.max, g.v); }
      else if (g.type === 'point') {
        const r = 5 * uiScale * fc.invScale;
        ctx.setLineDash([]);
        ctx.arc(g.x, g.y, r, 0, Math.PI * 2);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  // ── Panel wiring ────────────────────────────────────────────────────

  function bind(ctrl) {
    ctrl.snapSettings = loadSnapSettings();
    const $ = (id) => document.getElementById(id);
    const on = (id, ev, fn) => $(id)?.addEventListener(ev, fn);
    const num = (id, fallback = 0) => {
      const v = parseFloat($(id)?.value);
      return Number.isFinite(v) ? v : fallback;
    };

    // Snap controls: toolbar toggle + panel fields, kept in step.
    const syncSnapUI = () => {
      const s = ctrl.snapSettings;
      const btn = $('btn-snap');
      if (btn) { btn.setAttribute('aria-pressed', String(!!s.enabled)); btn.classList.toggle('active', !!s.enabled); }
      if ($('arrange-snap-enabled')) $('arrange-snap-enabled').checked = !!s.enabled;
      if ($('arrange-snap-objects')) $('arrange-snap-objects').checked = !!s.objects;
      if ($('arrange-snap-grid') && document.activeElement !== $('arrange-snap-grid')) $('arrange-snap-grid').value = String(s.grid ?? 0);
    };
    const setSnap = (patch) => {
      Object.assign(ctrl.snapSettings, patch);
      saveSnapSettings(ctrl.snapSettings);
      syncSnapUI();
    };
    on('btn-snap', 'click', () => {
      setSnap({ enabled: !ctrl.snapSettings.enabled });
      ctrl.ui.setStatus(t(ctrl.snapSettings.enabled ? 'messages.layout.snapOn' : 'messages.layout.snapOff'));
    });
    on('arrange-snap-enabled', 'change', (e) => setSnap({ enabled: e.target.checked }));
    on('arrange-snap-objects', 'change', (e) => setSnap({ objects: e.target.checked }));
    on('arrange-snap-grid', 'change', () => setSnap({ grid: Math.max(0, num('arrange-snap-grid', 0)) }));
    syncSnapUI();

    for (const mode of ['left', 'hcenter', 'right', 'top', 'vcenter', 'bottom']) {
      on(`arrange-align-${mode}`, 'click', () => align(ctrl, mode, $('arrange-align-ref')?.value || 'selection'));
    }
    on('arrange-dist-h', 'click', () => distribute(ctrl, 'h'));
    on('arrange-dist-v', 'click', () => distribute(ctrl, 'v'));

    const syncArrayType = () => {
      const circular = $('arrange-array-type')?.value === 'circular';
      $('arrange-array-rect')?.classList.toggle('hidden', circular);
      $('arrange-array-circ')?.classList.toggle('hidden', !circular);
    };
    on('arrange-array-type', 'change', syncArrayType);
    syncArrayType();
    on('arrange-array-btn', 'click', () => {
      const type = $('arrange-array-type')?.value || 'rect';
      makeArray(ctrl, type === 'circular'
        ? { type, count: num('arrange-array-count', 6), angle: num('arrange-array-angle', 360), cx: num('arrange-array-cx', 0), cy: num('arrange-array-cy', 0), rotate: $('arrange-array-rotate')?.checked !== false }
        : { type, rows: num('arrange-array-rows', 2), cols: num('arrange-array-cols', 2), dx: num('arrange-array-dx', 0), dy: num('arrange-array-dy', 0) });
    });

    const runNest = () => {
      const raw = $('arrange-nest-spacing')?.value;
      const spacing = raw === '' || raw === undefined ? NaN : parseFloat(raw);
      return nest(ctrl, {
        spacing,
        rotations: $('arrange-nest-rotations')?.value || 'quarter',
        useHoles: $('arrange-nest-holes')?.checked !== false
      }).catch(error => {
        console.error('[ShapeLayout] Nest failed:', error);
        ctrl.ui.setStatus(t('messages.layout.nestFailed', { error: error.message || error }), 'error');
      });
    };
    on('arrange-nest-btn', 'click', runNest);
    on('toolbar-nest-parts', 'click', () => { ctrl.closeDropdown?.(); runNest(); });
  }

  ROOT.ShapeLayout = {
    math,
    LayoutTransformCommand, AddNodesCommand,
    cloneNode, nodeGeometry, worldPivot, rigidTransformFields,
    align, distribute, makeArray, nest, stockSheet,
    createSnapSession, drawGuides, bind,
    loadSnapSettings
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = ROOT.ShapeLayout;
})();
