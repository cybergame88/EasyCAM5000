/*!
 * @file        geometry/geometry-utils-adaptive.js
 * @description Adaptive (bounded-engagement) pocket clearing and pocket
 *              rest machining for EasyShape5000.
 *
 *              ADAPTIVE CLEARING - why and how
 *              Concentric offset pocketing (outermost ring first) runs the
 *              first ring as a full-width slot along the wall and then
 *              spikes engagement in every convex corner, where the inward
 *              step along the bisector is s/sin(a/2), not s. Adaptive
 *              clearing here keeps the radial step bounded everywhere by
 *              GROWING the cleared region outward from the pocket's core
 *              instead of shrinking it inward from the wall:
 *
 *                1. Seed. The standard offset pass gives the innermost ring
 *                   of the pocket - the area left when the inward offsets
 *                   collapse. Its interior is the core A0 (one per
 *                   connected pocket region, the largest if several).
 *                2. Core. The core is cut with a trochoidal path along the
 *                   seed ring: small circular loops (radius rho) whose
 *                   centre advances `trochoidStep` per loop. A slot cut
 *                   this way never runs the tool at full width for more
 *                   than one step, unlike a straight slot.
 *                3. Growth. A_j = (A_{j-1} dilated by s) ∩ W, W being the
 *                   tool-centre region (the wall pass). Dilation of a
 *                   region adds round arcs at its convex corners, so the
 *                   front advances by exactly s along every normal -
 *                   corners included - and engagement stays at
 *                   acos(1 - s/r) instead of spiking. Each boundary loop of
 *                   A_j is one ring. Dilation cannot leak across material:
 *                   two tool-centre regions are at least one tool diameter
 *                   apart and s <= r.
 *                4. Wall. Growth stops when W \ A_j is empty; that last ring
 *                   is the wall itself (pass 1, so corner relief applies).
 *
 *              s comes from the engagement limit: s = r (1 - cos(maxEng)),
 *              capped by the user's stepover. Rings are welded into one
 *              staydown chain (inside-out, fixed order, climb enforced by
 *              the translator); a link longer than ~2.5 s would cross
 *              uncut stock, so it starts a new chain instead (the machine
 *              then retracts). Rings partly run along walls already
 *              reached: that is air cutting, kept for robustness.
 *
 *              REST MACHINING
 *              A larger tool of diameter D_prev clears open(M, R) - the
 *              pocket M opened by its radius. What is left for this tool
 *              is open(M, r) \ open(M, R). In terms of this tool's centre
 *              region W = M (-) r:
 *                open(M, r) = W (+) r,   open(M, R) = (W (-) (R - r)) (+) R
 *              The rest zone Z is that leftover dilated by r (where the
 *              tool centre must be to touch it). The standard rings are
 *              clipped to Z and emitted as open pieces.
 * @license     AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const ROOT = (typeof self !== 'undefined') ? self : (typeof window !== 'undefined' ? window : globalThis);

  // ────────────────────────────────────────────────────────────────────
  // Pure helpers (node-testable)
  // ────────────────────────────────────────────────────────────────────

  function signedArea(points) {
    let a = 0;
    for (let i = 0, n = points.length; i < n; i++) {
      const p = points[i], q = points[(i + 1) % n];
      a += p.x * q.y - q.x * p.y;
    }
    return a / 2;
  }

  /** Net area of a primitive list: outer contours minus holes. */
  function regionArea(prims) {
    let total = 0;
    for (const p of prims || []) {
      for (const c of p.contours || []) {
        if (!c.points || c.points.length < 3) continue;
        const a = Math.abs(signedArea(c.points));
        total += c.isHole ? -a : a;
      }
    }
    return total;
  }

  function pointInRing(pt, pts) {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const a = pts[i], b = pts[j];
      if ((a.y > pt.y) !== (b.y > pt.y) && pt.x < (b.x - a.x) * (pt.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
    }
    return inside;
  }

  /** Even-odd containment against every contour of a primitive list. */
  function pointInRegion(pt, prims) {
    let inside = false;
    for (const p of prims || []) {
      for (const c of p.contours || []) {
        if (c.points && c.points.length >= 3 && pointInRing(pt, c.points)) inside = !inside;
      }
    }
    return inside;
  }

  function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }

  function polyLength(pts) {
    let L = 0;
    for (let i = 1; i < pts.length; i++) L += dist(pts[i - 1], pts[i]);
    return L;
  }

  /** Index of the point nearest to `p`. */
  function nearestIndex(points, p) {
    let best = 0, bd = Infinity;
    for (let i = 0; i < points.length; i++) {
      const d = (points[i].x - p.x) ** 2 + (points[i].y - p.y) ** 2;
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  }

  /** Closed loop rotated so it starts at its point nearest to `p`. */
  function rotateToNearest(points, p) {
    if (!p || points.length < 2) return points.slice();
    const k = nearestIndex(points, p);
    return points.slice(k).concat(points.slice(0, k));
  }

  /** Inserts points so no segment is longer than `maxSeg`. */
  function densify(points, maxSeg, closed) {
    const out = [];
    const n = points.length;
    const last = closed ? n : n - 1;
    for (let i = 0; i < last; i++) {
      const a = points[i], b = points[(i + 1) % n];
      out.push({ x: a.x, y: a.y });
      const len = dist(a, b);
      const k = Math.floor(len / maxSeg);
      for (let s = 1; s <= k; s++) {
        const t = s / (k + 1);
        out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      }
    }
    if (!closed && n) out.push({ x: points[n - 1].x, y: points[n - 1].y });
    return out;
  }

  /**
   * Trochoid along a closed loop: tool = c(t) + rho·(cos φ, sin φ), the
   * centre c advancing `step` along the loop per full turn. The number of
   * turns is rounded up so the phase closes and the path ends where it
   * started (plus rho along +x), which keeps the swept slot continuous.
   * @returns {Array<{x,y}>} open polyline
   */
  function trochoidAlongLoop(loop, { rho, step, segmentsPerTurn = 24, direction = -1 }) {
    if (!loop || loop.length < 2 || !(rho > 0) || !(step > 0)) return loop ? loop.slice() : [];
    const pts = loop.slice();
    pts.push(pts[0]);
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + dist(pts[i - 1], pts[i]));
    const L = cum[cum.length - 1];
    if (L < 1e-9) return [];
    const turns = Math.max(1, Math.ceil(L / step));
    const total = turns * segmentsPerTurn;
    const out = [];
    let seg = 0;
    for (let k = 0; k <= total; k++) {
      const s = (k / total) * L;
      while (seg < cum.length - 2 && cum[seg + 1] < s) seg++;
      const a = pts[seg], b = pts[seg + 1];
      const segLen = cum[seg + 1] - cum[seg];
      const t = segLen > 0 ? (s - cum[seg]) / segLen : 0;
      const cx = a.x + (b.x - a.x) * t, cy = a.y + (b.y - a.y) * t;
      const phi = direction * 2 * Math.PI * (k / segmentsPerTurn);
      out.push({ x: cx + rho * Math.cos(phi), y: cy + rho * Math.sin(phi) });
    }
    return out;
  }

  /** Radial step that keeps engagement on a straight front at `maxEngDeg`. */
  function stepForEngagement(toolDiameter, maxEngDeg) {
    const r = toolDiameter / 2;
    const th = Math.min(179, Math.max(5, maxEngDeg || 90)) * Math.PI / 180;
    return r * (1 - Math.cos(th));
  }

  /**
   * Splits a polyline into the runs whose points satisfy `inside`.
   * Densified first so no run is missed between widely spaced vertices.
   * @returns {Array<Array<{x,y}>>}
   */
  function clipPolyline(points, closed, inside, maxSeg) {
    const dense = densify(points, maxSeg, closed);
    if (closed && dense.length) dense.push({ ...dense[0] });
    const runs = [];
    let cur = null;
    for (const p of dense) {
      if (inside(p)) {
        if (!cur) { cur = []; runs.push(cur); }
        cur.push(p);
      } else cur = null;
    }
    // A closed loop whose start and end are both inside wraps into one run.
    if (closed && runs.length > 1 && inside(dense[0])) {
      const first = runs.shift();
      runs[runs.length - 1] = runs[runs.length - 1].concat(first.slice(1));
    }
    return runs.filter(r => r.length >= 2);
  }

  /** Shell CW, hole CCW - the translator's climb rule, in source coordinates. */
  function orientForClimb(points, isHole) {
    if (points.length < 3) return points.slice();
    const ccw = signedArea(points) > 0;
    return ccw === !isHole ? points.slice().reverse() : points.slice();
  }

  /** Segment grid over polylines (closed), for fast near-path queries. */
  function segmentIndex(polylines, cell) {
    const grid = new Map();
    const keyOf = (i, j) => i * 73856093 ^ j * 19349663;
    for (const pl of polylines) {
      for (let k = 0; k < pl.length; k++) {
        const a = pl[k], b = pl[(k + 1) % pl.length];
        const i0 = Math.floor(Math.min(a.x, b.x) / cell) - 1, i1 = Math.floor(Math.max(a.x, b.x) / cell) + 1;
        const j0 = Math.floor(Math.min(a.y, b.y) / cell) - 1, j1 = Math.floor(Math.max(a.y, b.y) / cell) + 1;
        for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) {
          const key = keyOf(i, j);
          let list = grid.get(key);
          if (!list) grid.set(key, list = []);
          list.push(a, b);
        }
      }
    }
    return (p) => {
      const list = grid.get(keyOf(Math.floor(p.x / cell), Math.floor(p.y / cell)));
      if (!list) return Infinity;
      let best = Infinity;
      for (let k = 0; k < list.length; k += 2) {
        const a = list[k], b = list[k + 1];
        const dx = b.x - a.x, dy = b.y - a.y;
        const L2 = dx * dx + dy * dy;
        const u = L2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / L2)) : 0;
        const d = Math.hypot(p.x - a.x - u * dx, p.y - a.y - u * dy);
        if (d < best) best = d;
      }
      return best;
    };
  }

  /**
   * Runs of a closed ring that lie farther than `tol` from the paths
   * already cut, each extended by one point at both ends so the run
   * reaches the old path. A ring with no old point comes back whole,
   * as an open polyline that returns to its start.
   */
  function newFrontRuns(ringIn, prevLoops, tol, maxSeg) {
    // Densify first: a long wall segment has only its two end points, and
    // extending a run by one point would otherwise drag in the whole wall.
    const ring = maxSeg > 0 ? densify(ringIn, maxSeg, true) : ringIn;
    const n = ring.length;
    if (n < 2) return [];
    const near = segmentIndex(prevLoops, Math.max(tol * 4, 0.5));
    const isNew = ring.map(p => !(near(p) <= tol));
    if (isNew.every(Boolean)) return [ring.concat([ring[0]])];
    if (!isNew.some(Boolean)) return [];
    // Start the scan on an old point so no run wraps.
    const s0 = isNew.indexOf(false);
    const runs = [];
    let cur = null;
    for (let k = 1; k <= n; k++) {
      const i = (s0 + k) % n;
      if (isNew[i]) {
        if (!cur) cur = [ring[(i - 1 + n) % n]];
        cur.push(ring[i]);
      } else if (cur) {
        cur.push(ring[i]);
        runs.push(cur);
        cur = null;
      }
    }
    if (cur) runs.push(cur);
    return runs.filter(r => r.length >= 2);
  }

  /** A link is safe when it stays in cleared area or is short. */
  function linkIsSafe(a, b, cleared, maxLink) {
    const len = dist(a, b);
    if (len <= maxLink) return true;
    if (!cleared || !cleared.length) return false;
    const n = Math.max(2, Math.ceil(len / (maxLink / 4)));
    for (let k = 1; k < n; k++) {
      const p = { x: a.x + (b.x - a.x) * k / n, y: a.y + (b.y - a.y) * k / n };
      const nearEnd = Math.min(dist(p, a), dist(p, b)) <= maxLink / 2;
      if (!nearEnd && !pointInRegion(p, cleared)) return false;
    }
    return true;
  }

  // ────────────────────────────────────────────────────────────────────
  // Geometry-processor helpers
  // ────────────────────────────────────────────────────────────────────

  async function intersect(gp, a, b) {
    if (!a.length || !b.length) return [];
    const outside = await gp.difference(a, b);
    if (!outside.length) return a;
    return gp.difference(a, outside);
  }

  function makePath(points, props, { closed = true, isHole = false } = {}) {
    const contour = { points, isHole, nestingLevel: isHole ? 1 : 0, arcSegments: [], curveIds: [] };
    const prim = new ROOT.PathPrimitive([contour], { ...props, closed });
    prim.closed = closed;
    return prim;
  }

  function allOffsetPrims(operation) {
    return (operation.offsets || []).flatMap(o => o.primitives || []);
  }

  /** Replaces every offset record's primitives with one combined record. */
  function replaceOffsets(operation, primitives, extraMeta) {
    const first = operation.offsets?.[0] || {};
    operation.offsets = [{
      ...first,
      id: first.id || `${operation.id}_offset_combined`,
      pass: 1,
      primitives,
      metadata: { ...(first.metadata || {}), ...extraMeta, offset: { ...(first.metadata?.offset || {}), combined: true, offsetCount: primitives.length } }
    }];
  }

  // ────────────────────────────────────────────────────────────────────
  // Adaptive clearing
  // ────────────────────────────────────────────────────────────────────

  /**
   * Rebuilds a generated pocket's offsets as inside-out bounded-engagement
   * rings. Needs the standard offsets in place (wall pass + inner passes).
   * @returns {Promise<{rings:number, chains:number, step:number}>}
   */
  async function applyAdaptive(handler, operation, o) {
    const gp = handler.core.geometryProcessor;
    const D = o.toolDiameter;
    const s = Math.max(D * 0.02, o.step);
    const rho = Math.min(0.2 * D, s);
    const trochStep = Math.max(0.02 * D, (o.trochoidStepPct ?? 10) / 100 * D);
    const maxLink = 2.5 * s + 1e-6;
    const maxRings = o.maxRings || 2000;

    const prims = allOffsetPrims(operation);
    const groups = new Map();
    for (const p of prims) {
      const key = p.properties?.chainKey ?? p.properties?.shapeKey ?? -1;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(p);
    }

    const output = [];
    let ringCount = 0, chainCount = 0;
    const ringStats = [];
    let nextChainKey = 1e6;

    for (const [key, groupPrims] of groups) {
      const walls = groupPrims.filter(p => (p.properties?.pass ?? 1) === 1);
      const maxPass = Math.max(...groupPrims.map(p => p.properties?.pass ?? 1));
      if (!walls.length || maxPass <= 1) { output.push(...groupPrims); continue; }

      // Innermost rings: a ring of pass p with no pass p+1 ring inside it.
      const byPass = new Map();
      for (const p of groupPrims) {
        const k = p.properties?.pass ?? 1;
        if (!byPass.has(k)) byPass.set(k, []);
        byPass.get(k).push(p);
      }
      const firstPoint = (p) => p.contours?.[0]?.points?.[0];
      const innermost = groupPrims.filter(p => {
        const next = byPass.get((p.properties?.pass ?? 1) + 1) || [];
        return !next.some(q => firstPoint(q) && pointInRegion(firstPoint(q), [p]));
      });

      for (const wall of walls) {
        if (handler.isStale?.(operation, o.token)) return { rings: 0, chains: 0, step: s };
        const W = [wall];
        const seeds = innermost.filter(p => p !== wall && firstPoint(p) && pointInRegion(firstPoint(p), W));
        if (!seeds.length) { output.push(wall); continue; }
        const seed = seeds.reduce((a, b) => (regionArea([a]) >= regionArea([b]) ? a : b));

        // Ordered pieces: { points, closed, isHole, isWall }
        const pieces = [];
        let pos = seed.contours[0].points[0];
        for (const c of seed.contours) {
          if (!c.points || c.points.length < 2) continue;
          const loop = rotateToNearest(c.points, pos);
          const troch = trochoidAlongLoop(loop, { rho, step: trochStep });
          if (troch.length >= 2) {
            pieces.push({ points: troch, closed: false, isHole: false, isWall: false });
            pos = troch[troch.length - 1];
          }
        }

        let A = [seed];
        let areaA = regionArea(A);
        const areaW = regionArea(W);
        const tiny = Math.max(1e-6, areaW * 1e-5);
        // Already-cut tool-centre paths, for "new front only" trimming.
        let prevLoops = seed.contours.map(c => c.points).filter(p => p && p.length >= 2);
        const oldTol = 0.02 * s + 1e-3;
        let finished = false;
        for (let j = 0; j < maxRings; j++) {
          if (j % 8 === 0) {
            if (handler.yieldToEventLoop) await handler.yieldToEventLoop();
            if (handler.isStale?.(operation, o.token)) return { rings: 0, chains: 0, step: s };
          }
          const grown = await gp.offsetGeometry(A, s, { joinType: 'round' });
          const Anew = await intersect(gp, grown, W);
          const areaNew = regionArea(Anew);
          const remaining = regionArea(await gp.difference(W, Anew));
          const isWall = remaining <= tiny;
          const stalled = areaNew <= areaA + tiny;
          const last = isWall || stalled;
          // Pieces of this ring. Intermediate rings keep only their new
          // front - the runs farther than oldTol from the path already
          // cut; the parts lying on walls reached earlier would be air.
          // The last ring is the wall finish pass and stays whole.
          const runs = [];
          const piecesBefore = pieces.length;
          for (const p of Anew) for (const c of p.contours || []) {
            if (!c.points || c.points.length < 3) continue;
            const ring = orientForClimb(c.points, !!c.isHole);
            if (last) { runs.push({ points: ring, closed: true, isHole: !!c.isHole }); continue; }
            for (const run of newFrontRuns(ring, prevLoops, oldTol, s / 4)) runs.push({ points: run, closed: false, isHole: !!c.isHole });
          }
          // Nearest-neighbour order; closed loops start at their nearest point.
          while (runs.length) {
            let bi = 0, bd = Infinity;
            runs.forEach((rn, i) => {
              const d = rn.closed ? dist(rn.points[nearestIndex(rn.points, pos)], pos) : dist(rn.points[0], pos);
              if (d < bd) { bd = d; bi = i; }
            });
            const rn = runs.splice(bi, 1)[0];
            const pts = rn.closed ? rotateToNearest(rn.points, pos) : rn.points;
            pieces.push({ points: pts, closed: rn.closed, isHole: rn.isHole, isWall: last, cleared: A });
            pos = rn.closed ? pts[0] : pts[pts.length - 1];
          }
          ringCount++;
          if (o.stats) ringStats.push({ dA: +(areaNew - areaA).toFixed(2), len: +pieces.slice(piecesBefore).reduce((acc, pc) => acc + polyLength(pc.points), 0).toFixed(1) });
          prevLoops = [];
          for (const p of Anew) for (const c of p.contours || []) if (c.points && c.points.length >= 2) prevLoops.push(c.points);
          A = Anew;
          areaA = areaNew;
          if (last) { finished = true; break; }
        }
        if (!finished) pieces.push(...wall.contours.map(c => ({ points: c.points, closed: true, isHole: !!c.isHole, isWall: true, cleared: A })));

        // Weld into chains. A link stays in the chain only when it runs
        // through cleared area (inside the previous ring's region, or
        // within one step of either end); anything else would feed
        // through stock, so it starts a new chain and the machine retracts.
        let chainKey = nextChainKey++;
        let chainPass = 0;
        let prevEnd = null;
        chainCount++;
        const totalPieces = pieces.length;
        pieces.forEach((pc, i) => {
          const start = pc.points[0];
          if (prevEnd && !linkIsSafe(prevEnd, start, pc.cleared, maxLink)) {
            chainKey = nextChainKey++;
            chainPass = 0;
            chainCount++;
          }
          chainPass++;
          const props = {
            ...(wall.properties || {}),
            isOffset: true,
            offsetType: 'internal',
            pass: pc.isWall ? 1 : 1 + (totalPieces - i),
            shapeKey: key,
            staydownChain: true,
            chainKey,
            chainPass,
            adaptive: true,
            ...(pc.closed ? {} : { preserveDirection: true })
          };
          output.push(makePath(pc.points, props, { closed: pc.closed, isHole: pc.isHole }));
          prevEnd = pc.closed ? start : pc.points[pc.points.length - 1];
        });
      }
    }

    replaceOffsets(operation, output, { strategy: 'adaptive', adaptiveStep: s });
    return { rings: ringCount, chains: chainCount, step: s, ...(o.stats ? { ringStats } : {}) };
  }

  // ────────────────────────────────────────────────────────────────────
  // Rest machining (pocket)
  // ────────────────────────────────────────────────────────────────────

  /**
   * Keeps only the parts of the generated rings that can touch material a
   * previous, larger tool (diameter prevDiameter) left behind.
   * @returns {Promise<{pieces:number, restArea:number}>}
   */
  async function applyRest(handler, operation, o) {
    const gp = handler.core.geometryProcessor;
    const r = o.toolDiameter / 2;
    const R = o.prevDiameter / 2;
    if (!(R > r)) return { pieces: -1, restArea: 0 };
    const prims = allOffsetPrims(operation);
    const walls = prims.filter(p => (p.properties?.pass ?? 1) === 1);
    if (!walls.length) return { pieces: 0, restArea: 0 };

    // W = this tool's centre region (the wall pass).
    const reachable = await gp.offsetGeometry(walls, r, { joinType: 'round' });
    const prevCentre = await gp.offsetGeometry(walls, -(R - r), { joinType: 'round' });
    const prevCleared = prevCentre.length ? await gp.offsetGeometry(prevCentre, R, { joinType: 'round' }) : [];
    const leftover = prevCleared.length ? await gp.difference(reachable, prevCleared) : reachable;
    const restArea = regionArea(leftover);
    // Slivers thinner than the tolerance are numerical noise.
    const tol = Math.max(0.005, o.tolerance ?? 0.01);
    const leftoverClean = restArea > 0 ? await gp.offsetGeometry(await gp.offsetGeometry(leftover, -tol, { joinType: 'round' }), tol, { joinType: 'round' }) : [];
    if (!leftoverClean.length) {
      replaceOffsets(operation, [], { strategy: 'rest', restArea: 0 });
      return { pieces: 0, restArea: 0 };
    }
    const zone = await gp.offsetGeometry(leftoverClean, r + tol, { joinType: 'round' });

    const out = [];
    for (const p of prims) {
      for (const c of p.contours || []) {
        if (!c.points || c.points.length < 2) continue;
        // Open pieces keep their direction downstream, so orient the ring
        // for climb milling here (shell CW, hole CCW - the translator's rule).
        let ring = c.points;
        if (p.closed !== false && ring.length >= 3) {
          const ccw = signedArea(ring) > 0;
          if (ccw === !c.isHole) ring = ring.slice().reverse();
        }
        const runs = clipPolyline(ring, p.closed !== false, (pt) => pointInRegion(pt, zone), Math.max(0.05, r / 4));
        for (const run of runs) {
          out.push(makePath(run, {
            ...(p.properties || {}),
            staydownChain: false,
            chainKey: undefined,
            preserveDirection: true,
            restMachining: true
          }, { closed: false, isHole: !!c.isHole }));
        }
      }
    }
    replaceOffsets(operation, out, { strategy: 'rest', restArea: regionArea(leftoverClean) });
    return { pieces: out.length, restArea: regionArea(leftoverClean) };
  }

  const AdaptiveClearing = {
    signedArea, regionArea, pointInRing, pointInRegion, rotateToNearest, densify,
    trochoidAlongLoop, stepForEngagement, clipPolyline, orientForClimb, newFrontRuns, linkIsSafe,
    applyAdaptive, applyRest
  };

  ROOT.AdaptiveClearing = AdaptiveClearing;
  if (typeof module === 'object' && module.exports) module.exports = AdaptiveClearing;
})();
