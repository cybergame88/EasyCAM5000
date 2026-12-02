/*!
 * @file        geometry/geometry-utils-cornerrelief.js
 * @description Dogbone / T-bone corner relief for tool-centre contours
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * A round cutter cannot reach a sharp corner that points away from the
 * tool: it leaves a fillet of the tool's radius, so a square tenon will not
 * seat in the slot. Corner relief adds a short excursion to the tool-centre
 * path at each such corner so the cutter's edge touches the true corner.
 *
 *  dogbone - out along the corner bisector by r(1/sin(θ/2) - 1) and back.
 *  tbone   - out along the extension of the longer adjacent edge by
 *            r·cot(θ/2) and back (r for a square corner).
 *
 * θ is the interior angle of the region the tool centre may occupy. Only
 * vertices between two straight segments are relieved: a vertex on an arc
 * is already smooth, and reflex corners of that region (θ > 180°) are
 * reached by the tool anyway.
 */

(function() {
  'use strict';

  const ROOT = (typeof self !== 'undefined') ? self : (typeof window !== 'undefined' ? window : globalThis);

  const EPS = 1e-9;

  /** Shoelace signed area; positive = CCW in Y-up. */
  function signedArea(points) {
    let a = 0;
    for (let i = 0, n = points.length; i < n; i++) {
      const p = points[i];
      const q = points[(i + 1) % n];
      a += p.x * q.y - q.x * p.y;
    }
    return a / 2;
  }

  /** Indices that are an endpoint of, or inside, any arc segment. */
  function arcTouchedIndices(contour, n) {
    const touched = new Set();
    for (const seg of contour.arcSegments || []) {
      const s = seg.startIndex;
      const e = seg.endIndex;
      if (!Number.isInteger(s) || !Number.isInteger(e)) continue;
      touched.add(s);
      touched.add(e);
      // Walk forward from start to end (wrapping) to cover interior points.
      if (s !== e) {
        let k = (s + 1) % n;
        let guard = 0;
        while (k !== e && guard++ < n) {
          touched.add(k);
          k = (k + 1) % n;
        }
      }
    }
    return touched;
  }

  /**
   * The relief excursion for one corner, or null when the corner needs
   * none. Pure: no contour context, used directly by tests.
   * @param {{x,y}} prev previous vertex
   * @param {{x,y}} v the corner vertex
   * @param {{x,y}} next next vertex
   * @param {number} radius tool radius
   * @param {Object} opts {mode:'dogbone'|'tbone', freeSide:+1|-1, minAngleDeg}
   *  freeSide: +1 when the tool-centre region lies to the LEFT of the
   *  direction of travel, -1 when to the right.
   * @returns {?{x:number,y:number,angleDeg:number}} excursion apex
   */
  function cornerExcursion(prev, v, next, radius, opts) {
    const mode = opts.mode;
    if (mode !== 'dogbone' && mode !== 'tbone') return null;
    if (!(radius > 0)) return null;

    const ax = v.x - prev.x, ay = v.y - prev.y;
    const bx = next.x - v.x, by = next.y - v.y;
    const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
    if (la < EPS || lb < EPS) return null;
    const d1x = ax / la, d1y = ay / la;
    const d2x = bx / lb, d2y = by / lb;

    const cross = d1x * d2y - d1y * d2x;
    const dot = d1x * d2x + d1y * d2y;
    const turn = Math.atan2(Math.abs(cross), dot); // 0..π
    // Interior angle of the free region at v: convex only when the path
    // turns toward the free side.
    if (cross * opts.freeSide <= 0) return null;
    const theta = Math.PI - turn;
    const angleDeg = theta * 180 / Math.PI;
    const minAngle = Number.isFinite(opts.minAngleDeg) ? opts.minAngleDeg : 170;
    if (angleDeg >= minAngle - 1e-9) return null;
    if (theta < 1e-3) return null; // degenerate spike

    if (mode === 'dogbone') {
      // Outward bisector (away from the free region): d1 - d2.
      let ox = d1x - d2x, oy = d1y - d2y;
      const lo = Math.hypot(ox, oy);
      if (lo < EPS) return null;
      ox /= lo; oy /= lo;
      const dist = radius * (1 / Math.sin(theta / 2) - 1);
      if (dist < EPS) return null;
      return { x: v.x + ox * dist, y: v.y + oy * dist, angleDeg };
    }

    // T-bone: extend the longer adjacent edge past the corner until the
    // tool, still r from that edge's wall, is r from the corner: r·cot(θ/2).
    const useIncoming = la >= lb;
    const ex = useIncoming ? d1x : -d2x;
    const ey = useIncoming ? d1y : -d2y;
    const reach = radius / Math.tan(theta / 2);
    return { x: v.x + ex * reach, y: v.y + ey * reach, angleDeg };
  }

  /**
   * Adds relief excursions to one closed contour. Returns a new contour
   * object (points and arcSegments remapped), or the input when nothing
   * changed.
   * @param {Object} contour {points, arcSegments, isHole, ...}
   * @param {number} radius tool radius
   * @param {Object} opts {mode, minAngleDeg, internal}
   *  internal: true when the tool centre runs inside the contour's filled
   *  region (inside / pocket offsets), false for outside offsets.
   * @returns {{contour:Object, count:number}}
   */
  function reliefContour(contour, radius, opts) {
    const pts = contour?.points;
    if (!pts || pts.length < 3 || contour.isFullCircle) return { contour, count: 0 };

    // Drop a closing duplicate so indices wrap cleanly.
    let n = pts.length;
    const closes = Math.hypot(pts[0].x - pts[n - 1].x, pts[0].y - pts[n - 1].y) < 1e-9;
    if (closes) n -= 1;
    if (n < 3) return { contour, count: 0 };

    const area = signedArea(pts.slice(0, n));
    if (Math.abs(area) < EPS) return { contour, count: 0 };
    // Side of travel the contour's filled region lies on: left for CCW.
    let filledSide = area > 0 ? 1 : -1;
    if (contour.isHole) filledSide = -filledSide;
    const freeSide = opts.internal ? filledSide : -filledSide;

    const touched = arcTouchedIndices(contour, n);
    const out = [];
    const remap = new Array(pts.length);
    let count = 0;

    for (let i = 0; i < n; i++) {
      const v = pts[i];
      remap[i] = out.length;
      out.push(v);
      if (touched.has(i) || (v.curveId && v.curveId > 0)) continue;
      const prev = pts[(i - 1 + n) % n];
      const next = pts[(i + 1) % n];
      const apex = cornerExcursion(prev, v, next, radius, {
        mode: opts.mode,
        freeSide,
        minAngleDeg: opts.minAngleDeg
      });
      if (!apex) continue;
      out.push({ x: apex.x, y: apex.y, isCornerRelief: true });
      out.push({ x: v.x, y: v.y, isCornerRelief: true });
      count++;
    }
    if (count === 0) return { contour, count: 0 };
    if (closes) {
      remap[pts.length - 1] = out.length;
      out.push(pts[pts.length - 1]);
    }

    const arcSegments = (contour.arcSegments || []).map(seg => ({
      ...seg,
      startIndex: remap[seg.startIndex] ?? seg.startIndex,
      endIndex: remap[seg.endIndex] ?? seg.endIndex
    }));

    return { contour: { ...contour, points: out, arcSegments }, count };
  }

  /**
   * Applies relief to every path primitive's contours in place.
   * @param {Array} primitives offset primitives (PathPrimitive-like)
   * @param {number} radius tool radius
   * @param {Object} opts {mode, minAngleDeg, internal}
   * @returns {number} corners relieved
   */
  function reliefPrimitives(primitives, radius, opts) {
    let total = 0;
    for (const prim of primitives || []) {
      if (!prim || prim.type !== 'path' || !Array.isArray(prim.contours)) continue;
      let changed = false;
      prim.contours = prim.contours.map(c => {
        const r = reliefContour(c, radius, opts);
        if (r.count > 0) { changed = true; total += r.count; }
        return r.contour;
      });
      if (changed) {
        prim.properties = prim.properties || {};
        prim.properties.hasCornerRelief = true;
        // Cached bounds may predate the excursions.
        if ('bounds' in prim) prim.bounds = null;
        if (typeof prim.calculateBounds === 'function') {
          try { prim.calculateBounds(); } catch (_) { /* keep going */ }
        }
      }
    }
    return total;
  }

  /**
   * Applies relief to an operation's offset records (operation.offsets).
   * Only the pass that runs along the walls is relieved: pass 1.
   * @param {Array} offsets operation.offsets
   * @param {Object} opts {mode, minAngleDeg, internal}
   * @returns {number} corners relieved
   */
  function reliefOffsets(offsets, opts) {
    if (opts.mode !== 'dogbone' && opts.mode !== 'tbone') return 0;
    let total = 0;
    for (const record of offsets || []) {
      const toolDiameter = record.settings?.toolDiameter ?? record.metadata?.toolDiameter;
      if (!(toolDiameter > 0)) continue;
      const wallPass = (record.primitives || []).filter(p => (p.properties?.pass ?? record.pass) === 1);
      total += reliefPrimitives(wallPass, toolDiameter / 2, opts);
    }
    return total;
  }

  const CornerRelief = { signedArea, cornerExcursion, reliefContour, reliefPrimitives, reliefOffsets };

  ROOT.CornerRelief = CornerRelief;
  if (typeof module === 'object' && module.exports) module.exports = CornerRelief;
})();
