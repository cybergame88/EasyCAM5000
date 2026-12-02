/*!
 * @file        geometry/geometry-utils-inlay.js
 * @description V-carve inlay (female pocket / male plug) math. Pure
 *              functions, no DOM and no Clipper - the handler does the
 *              boolean work and feeds the loops through here.
 *
 *              Frame: t = distance from a point to the design outline,
 *              positive inside it. A V-bit of half-angle a (k = tan a)
 *              and tip radius r carves depth (t - r) / k.
 *
 *              Female: a normal V-carve with a flat floor at the pocket
 *              depth P:  F(t) = clamp((t - r) / k, 0, P).
 *
 *              Male: the plug is the design mirrored in X. Pressed in
 *              until its walls touch the female's, its flat face must stop
 *              the glue gap g above the pocket floor. That puts the male's
 *              cut depth at  d(t) = (P - g) - (t - r) / k  (clamped to
 *              [0, M], M = plug cut depth), i.e. d + F = P - g on every
 *              wall. d is exactly a V-carve of the COMPLEMENT of the
 *              mirrored outline inset by b = k (P - g) + 2 r, bounded
 *              by a margin rectangle, with its flat floor at M.
 *
 *              Flat floors (female at P, male background at M) are wider
 *              than a V-bit's tip can sweep, so they are cleared with the
 *              same bit by a raster whose stepover keeps the V-shaped
 *              cusps under a chosen height: s = 2 k h + 2 r. Female cusps
 *              hide in the glue gap; male cusps must stay below the
 *              female face, which checkPlug reports.
 * @license     AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const ROOT = (typeof self !== 'undefined') ? self : (typeof window !== 'undefined' ? window : globalThis);

  const InlayMath = {
    /**
     * @param {Object} o
     * @param {number} o.vbitAngle   included angle, degrees
     * @param {number} [o.tipRadius=0]
     * @param {number} o.pocketDepth P, female flat depth (mm)
     * @param {number} [o.glueGap=0.1] g
     * @param {number} [o.plugDepth] M, male cut depth (mm); default P + 1
     * @param {number} [o.scallop] cusp height left by floor clearing; default g / 2
     */
    resolve(o) {
      const k = Math.tan((o.vbitAngle || 60) * Math.PI / 360);
      const r = Math.max(0, o.tipRadius || 0);
      const P = Math.max(0.01, o.pocketDepth || 3);
      const g = Math.max(0, o.glueGap ?? 0.1);
      const M = o.plugDepth > 0 ? o.plugDepth : P + 1;
      const h = o.scallop > 0 ? o.scallop : Math.max(0.01, g / 2);
      const stepover = Math.max(0.02, 2 * k * h + 2 * r);
      return {
        k, tipRadius: r, pocketDepth: P, glueGap: g, plugDepth: M, scallop: h, stepover,
        // Inset of the mirrored outline that becomes the male's V boundary.
        maleInset: k * Math.max(0, P - g) + 2 * r,
        // Rectangle margin: the male wall reaches M at k·(M - (P - g))
        // outside the outline; twice that plus the bit keeps the band clean.
        maleMargin: 2 * (k * M + r) + 1
      };
    },

    femaleDepthAt(t, p) {
      return Math.min(p.pocketDepth, Math.max(0, (t - p.tipRadius) / p.k));
    },

    maleDepthAt(t, p) {
      const d = (p.pocketDepth - p.glueGap) - (t - p.tipRadius) / p.k;
      return Math.min(p.plugDepth, Math.max(0, d));
    },

    /**
     * Plug sanity: the male background must sit deeper than the plug's
     * seated height plus its cusps, or the boards collide before the
     * walls meet.
     * @returns {?{need:number}} null when fine
     */
    checkPlug(p) {
      const need = (p.pocketDepth - p.glueGap) + p.scallop + 0.1;
      return p.plugDepth >= need ? null : { need };
    },

    /** Mirrors loops in X about cx; point order reversed to keep winding. */
    mirrorLoops(loops, cx) {
      return loops.map(l => ({
        isHole: l.isHole === true,
        points: l.points.slice().reverse().map(q => ({ x: 2 * cx - q.x, y: q.y }))
      }));
    },

    /** XY bounds over loops. */
    bounds(loops) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const l of loops) {
        for (const q of l.points) {
          if (q.x < minX) minX = q.x; if (q.x > maxX) maxX = q.x;
          if (q.y < minY) minY = q.y; if (q.y > maxY) maxY = q.y;
        }
      }
      return { minX, minY, maxX, maxY };
    },

    /**
     * Even-odd scanline raster over closed loops, at one Z.
     * @param {Array<{points}>} loops
     * @param {number} z           emitted Z (negative into material)
     * @param {number} stepover    mm between lines
     * @param {number} [trim=0]    mm taken off each segment end
     * @returns {Array<Array<{x,y,z}>>} serpentine chains: a span joins the
     *          chain ending on the previous line whenever the short link
     *          between them crosses no boundary, so most floors are one chain
     */
    rasterLoops(loops, z, stepover, trim = 0) {
      const b = this.bounds(loops);
      if (!Number.isFinite(b.minX)) return [];
      const edges = [];
      const allEdges = [];
      for (const l of loops) {
        const pts = l.points;
        for (let i = 0; i < pts.length; i++) {
          const a = pts[i], c = pts[(i + 1) % pts.length];
          allEdges.push([a, c]);
          if (a.y !== c.y) edges.push(a.y < c.y ? [a, c] : [c, a]);
        }
      }
      // Proper segment crossing.
      const side = (u, v, w) => (v.x - u.x) * (w.y - u.y) - (v.y - u.y) * (w.x - u.x);
      const cross = (p, q, a, c) => {
        const d1 = side(a, c, p), d2 = side(a, c, q), d3 = side(p, q, a), d4 = side(p, q, c);
        return ((d1 > 0) !== (d2 > 0)) && ((d3 > 0) !== (d4 > 0));
      };
      const linkClear = (p, q) => {
        const minX = Math.min(p.x, q.x), maxX = Math.max(p.x, q.x);
        const minY = Math.min(p.y, q.y), maxY = Math.max(p.y, q.y);
        for (const [a, c] of allEdges) {
          if (Math.max(a.x, c.x) < minX || Math.min(a.x, c.x) > maxX || Math.max(a.y, c.y) < minY || Math.min(a.y, c.y) > maxY) continue;
          if (cross(p, q, a, c)) return false;
        }
        return true;
      };
      const s = Math.max(1e-3, stepover);
      // Span ends kept a hair inside the boundary so the link test is exact.
      const inset = Math.max(trim, 1e-4);
      const done = [];
      let open = [];       // chains that ended on the previous line
      let flip = false;
      for (let y = b.minY + s / 2; y < b.maxY; y += s) {
        const xs = [];
        for (const [a, c] of edges) {
          if (y >= a.y && y < c.y) xs.push(a.x + (y - a.y) * (c.x - a.x) / (c.y - a.y));
        }
        xs.sort((u, v) => u - v);
        const spans = [];
        for (let i = 0; i + 1 < xs.length; i += 2) {
          const x0 = xs[i] + inset, x1 = xs[i + 1] - inset;
          if (x1 - x0 > 1e-6) spans.push([x0, x1]);
        }
        if (flip) spans.reverse();
        const next = [];
        const taken = new Set();
        for (const [x0, x1] of spans) {
          const seg = flip
            ? [{ x: x1, y, z }, { x: x0, y, z }]
            : [{ x: x0, y, z }, { x: x1, y, z }];
          let joined = null;
          for (let k = 0; k < open.length; k++) {
            if (taken.has(k)) continue;
            const end = open[k][open[k].length - 1];
            // Only a short hop to the next line: a long link would be a
            // traverse across the floor at cutting depth.
            if (Math.abs(end.x - seg[0].x) > 4 * s + 2 * inset) continue;
            if (linkClear(end, seg[0])) { joined = k; break; }
          }
          if (joined !== null) {
            taken.add(joined);
            open[joined].push(seg[0], seg[1]);
            next.push(open[joined]);
          } else {
            next.push(seg);
          }
        }
        for (let k = 0; k < open.length; k++) if (!taken.has(k)) done.push(open[k]);
        open = next;
        flip = !flip;
      }
      done.push(...open);
      return done;
    }
  };

  ROOT.InlayMath = InlayMath;
  if (typeof module !== 'undefined' && module.exports) module.exports = InlayMath;
})();
