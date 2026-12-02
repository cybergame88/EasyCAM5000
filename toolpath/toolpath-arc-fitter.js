/*!
 * @file        toolpath/toolpath-arc-fitter.js
 * @description Arc fitting - merges runs of short G1 moves into G2/G3 arcs
 * @license     AGPL-3.0-or-later
 */

/*
 * 3D and field operations (v-carve, relief, rotary, indexed) and any other
 * dense polyline reach the post as thousands of short LINEAR moves. This
 * pass replaces each maximal run that lies on a circle in the XY plane
 * (constant Z, or a helix whose Z changes linearly with the angle) with one
 * ARC_CW / ARC_CCW command, so the file shrinks and the control streams
 * fewer blocks.
 *
 * Guarantees, for every arc it emits:
 *  - every original point AND every original segment midpoint lies within
 *    `tolerance` of the arc (helix: of its Z as well), so the cut surface
 *    moves by no more than the tolerance;
 *  - start and end radius are exactly equal (the centre sits on the
 *    perpendicular bisector of the chord), so strict controls (Grbl error
 *    33, LinuxCNC's radius check) accept it;
 *  - the sweep stays below 180 degrees, so R-format posts are unambiguous;
 *  - the run never crosses a rapid, a plunge/retract, a dwell, a canned
 *    cycle, a commented move, a feed change or a rotary (A/B) move.
 *
 * XZ / YZ (G18 / G19) arcs are not fitted: no post declares plane-select
 * support, and a raster row whose Z follows a curve is left as G1.
 */

(function() {
  'use strict';

  const ROOT = globalThis;

  const DEFAULTS = {
    tolerance: 0.005, // mm
    minPoints: 4, // including the run's start point
    maxSweep: Math.PI * (179 / 180), // radians, < 180 degrees
    minRadius: 0.05, // mm
    maxRadius: 1000, // mm
    maxRunPoints: 4096, // bound on the search per arc
  };

  const isNum = (v) => v !== null && v !== undefined && Number.isFinite(v);

  const ArcFitter = {
    DEFAULTS,

    /**
     * Fits arcs into one plan's command list.
     * @param {Array} commands MotionCommand list (not modified)
     * @param {{x:number,y:number,z:number}} startPos position before the first command
     * @param {Object} [options] see DEFAULTS
     * @returns {{commands: Array, arcs: number, replaced: number}}
     */
    fitCommands(commands, startPos, options = {}) {
      const opts = { ...DEFAULTS, ...options };
      if (!(opts.tolerance > 0) || !Array.isArray(commands) || commands.length < opts.minPoints - 1) {
        return { commands, arcs: 0, replaced: 0 };
      }
      const out = [];
      let arcs = 0;
      let replaced = 0;
      // Absolute end position of every command, null coordinates resolved.
      const ends = new Array(commands.length);
      const pos = { x: startPos?.x ?? 0, y: startPos?.y ?? 0, z: startPos?.z ?? 0 };
      for (let i = 0; i < commands.length; i++) {
        const c = commands[i];
        if (isNum(c.x)) pos.x = c.x;
        if (isNum(c.y)) pos.y = c.y;
        if (isNum(c.z)) pos.z = c.z;
        ends[i] = { x: pos.x, y: pos.y, z: pos.z };
      }
      const fittable = (c) => c.type === 'LINEAR' && !isNum(c.a) && !c.comment && !c.dwell;
      // Effective feed per command: a LINEAR without F runs at the last one.
      const feeds = new Array(commands.length);
      let lastF;
      for (let i = 0; i < commands.length; i++) {
        if (isNum(commands[i].f)) lastF = commands[i].f;
        feeds[i] = lastF;
      }

      let prev = { x: startPos?.x ?? 0, y: startPos?.y ?? 0, z: startPos?.z ?? 0 };
      let i = 0;
      while (i < commands.length) {
        const cmd = commands[i];
        if (!fittable(cmd)) {
          out.push(cmd);
          prev = ends[i];
          i++;
          continue;
        }
        // Longest run of fittable moves at one feed, starting at i.
        let runEnd = i;
        const limit = Math.min(commands.length - 1, i + opts.maxRunPoints - 2);
        while (runEnd + 1 <= limit && fittable(commands[runEnd + 1]) && feeds[runEnd + 1] === feeds[i]) runEnd++;
        // points = prev + ends[i..k]; k - i + 2 points.
        const pointsOf = (k) => {
          const pts = [prev];
          for (let m = i; m <= k; m++) pts.push(ends[m]);
          return pts;
        };
        const minK = i + opts.minPoints - 2;
        let best = null;
        if (minK <= runEnd) {
          const first = this.fitPoints(pointsOf(minK), opts);
          if (first) {
            best = { k: minK, fit: first };
            // Exponential growth, then binary search for the longest fit.
            let lo = minK;
            let hi = null;
            let step = 1;
            while (true) {
              const k = Math.min(runEnd, lo + step);
              if (k === lo) break;
              const fit = this.fitPoints(pointsOf(k), opts);
              if (fit) {
                best = { k, fit };
                lo = k;
                if (k === runEnd) break;
                step *= 2;
              } else {
                hi = k;
                break;
              }
            }
            if (hi !== null) {
              while (hi - lo > 1) {
                const mid = (lo + hi) >> 1;
                const fit = this.fitPoints(pointsOf(mid), opts);
                if (fit) {
                  best = { k: mid, fit };
                  lo = mid;
                } else {
                  hi = mid;
                }
              }
            }
          }
        }
        if (!best || best.fit.sagitta <= opts.tolerance) {
          out.push(cmd);
          prev = ends[i];
          i++;
          continue;
        }
        const { fit, k } = best;
        const end = ends[k];
        const MC = ROOT.MotionCommand;
        const type = fit.sweep < 0 ? 'ARC_CW' : 'ARC_CCW';
        const coords = { x: end.x, y: end.y, z: Math.abs(end.z - prev.z) > 1e-9 ? end.z : null };
        const params = { feed: commands[i].f, i: fit.cx - prev.x, j: fit.cy - prev.y };
        let arc;
        if (MC) {
          arc = new MC(type, coords, params);
        } else {
          arc = { type, x: coords.x, y: coords.y, z: coords.z, f: params.feed, i: params.i, j: params.j };
        }
        out.push(arc);
        arcs++;
        replaced += k - i + 1;
        prev = end;
        i = k + 1;
      }
      return { commands: out, arcs, replaced };
    },

    /**
     * Fits one circle (or helix) to a point run, or returns null.
     * @param {Array<{x,y,z}>} pts at least opts.minPoints
     * @returns {?{cx:number, cy:number, r:number, sweep:number, sagitta:number}}
     */
    fitPoints(pts, opts = DEFAULTS) {
      const n = pts.length;
      if (n < opts.minPoints) return null;
      const tol = opts.tolerance;
      const p0 = pts[0];
      const pn = pts[n - 1];
      const chord = Math.hypot(pn.x - p0.x, pn.y - p0.y);
      if (chord < tol) return null; // closed loops are left to the caller's runs
      // The centre lies on the chord's perpendicular bisector, so start and
      // end radii are identical; where on it is a least-squares fit over
      // every point, which noisy input needs (three points alone swing the
      // centre on a short run).
      const center = bisectorCenter(pts) || circumcenter(p0, pts[n >> 1], pn);
      if (!center) return null;
      const { x: cx, y: cy } = center;
      const r = Math.hypot(p0.x - cx, p0.y - cy);
      if (!(r >= opts.minRadius && r <= opts.maxRadius)) return null;

      // Every step turns the same way; the total stays below the limit.
      let sweep = 0;
      let dir = 0;
      const cum = new Array(n);
      cum[0] = 0;
      let ax = p0.x - cx;
      let ay = p0.y - cy;
      for (let m = 1; m < n; m++) {
        const p = pts[m];
        const bx = p.x - cx;
        const by = p.y - cy;
        // Point on the circle.
        if (Math.abs(Math.hypot(bx, by) - r) > tol) return null;
        // Segment midpoint on the circle (the chord's sagitta).
        const q = pts[m - 1];
        const mx = (p.x + q.x) / 2 - cx;
        const my = (p.y + q.y) / 2 - cy;
        if (Math.abs(Math.hypot(mx, my) - r) > tol) return null;
        const step = Math.atan2(ax * by - ay * bx, ax * bx + ay * by);
        if (Math.abs(step) < 1e-9) return null; // a repeated point or a reversal
        const s = Math.sign(step);
        if (dir === 0) dir = s;
        else if (s !== dir) return null;
        sweep += step;
        if (Math.abs(sweep) > opts.maxSweep) return null;
        cum[m] = sweep;
        ax = bx;
        ay = by;
      }
      // Z: constant, or linear in the angle (helix).
      const dz = pn.z - p0.z;
      for (let m = 1; m < n - 1; m++) {
        const expected = p0.z + dz * (cum[m] / sweep);
        if (Math.abs(pts[m].z - expected) > tol) return null;
      }
      // How far the arc bulges from its chord. The caller rejects a run
      // the chord already explains: noise on a straight line otherwise
      // fits huge-radius arcs. Not rejected here - a short prefix of a
      // real arc has a small sagitta too, and the search grows from it.
      const sagitta = r - Math.sqrt(Math.max(0, r * r - (chord / 2) ** 2));
      return { cx, cy, r, sweep, sagitta };
    },
  };

  /**
   * Centre c = M + t·n on the bisector of the first and last point, with t
   * minimising Σ(|p−c|² − |p0−c|²)². That residual is linear in t:
   * |p|² − |p0|² − 2M·(p−p0) − 2t·n·(p−p0).
   */
  function bisectorCenter(pts) {
    const p0 = pts[0];
    const pn = pts[pts.length - 1];
    const mx = (p0.x + pn.x) / 2;
    const my = (p0.y + pn.y) / 2;
    const len = Math.hypot(pn.x - p0.x, pn.y - p0.y);
    if (len < 1e-12) return null;
    const nx = -(pn.y - p0.y) / len;
    const ny = (pn.x - p0.x) / len;
    const p02 = p0.x * p0.x + p0.y * p0.y;
    let num = 0;
    let den = 0;
    for (let k = 1; k < pts.length - 1; k++) {
      const p = pts[k];
      const dx = p.x - p0.x;
      const dy = p.y - p0.y;
      const a = p.x * p.x + p.y * p.y - p02 - 2 * (mx * dx + my * dy);
      const b = 2 * (nx * dx + ny * dy);
      num += a * b;
      den += b * b;
    }
    if (den < 1e-18) return null;
    const t = num / den;
    if (!Number.isFinite(t)) return null;
    return { x: mx + t * nx, y: my + t * ny };
  }

  function circumcenter(a, b, c) {
    const d = 2 * (a.x * (b.y - c.y) + b.x * (c.y - a.y) + c.x * (a.y - b.y));
    if (Math.abs(d) < 1e-12) return null;
    const a2 = a.x * a.x + a.y * a.y;
    const b2 = b.x * b.x + b.y * b.y;
    const c2 = c.x * c.x + c.y * c.y;
    const x = (a2 * (b.y - c.y) + b2 * (c.y - a.y) + c2 * (a.y - b.y)) / d;
    const y = (a2 * (c.x - b.x) + b2 * (a.x - c.x) + c2 * (b.x - a.x)) / d;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { x, y };
  }

  ROOT.ArcFitter = ArcFitter;
})();
