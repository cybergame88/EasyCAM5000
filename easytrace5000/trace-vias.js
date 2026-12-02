/*!
 * @file        easytrace5000/trace-vias.js
 * @description Via / rivet helpers and pure geometry for the extended CAM DRC:
 *              - via classification of drill holes (X2 attributes, then copper
 *                on both layers + size threshold)
 *              - copper hit tests and pad clearance (annular ring) per hole
 *              - rivet suggestion table and the via list CSV
 *              - fragment counting for "trace cut through" detection
 *              Pure math, no DOM: also loaded by node tests.
 * @license     AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const ROOT = typeof globalThis !== 'undefined' ? globalThis : this;

  /**
   * Common PCB through-hole rivets (outer diameter, mm) and the hole they go
   * into: OD plus a 0.1 mm press clearance, which is what rivet kits print.
   */
  const RIVETS = [
    { od: 0.6, hole: 0.7 },
    { od: 0.8, hole: 0.9 },
    { od: 1.0, hole: 1.1 },
    { od: 1.2, hole: 1.3 },
    { od: 1.5, hole: 1.6 }
  ];

  const VIA_DRILL = /viadrill/i;
  const COMPONENT_DRILL = /componentdrill|mechanicaldrill|castellated|pressfit/i;
  const VIA_PAD = /viapad/i;
  const COMPONENT_PAD = /componentpad|smdpad|bgapad|connectorpad|heatsinkpad|testpad|castellatedpad|fiducialpad/i;

  // ── Small geometry helpers ─────────────────────────────────────────────

  function contourPoints(contour) {
    return contour?.points || (Array.isArray(contour) ? contour : []);
  }

  function pointInPolygon(x, y, pts) {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const a = pts[i], b = pts[j];
      if ((a.y > y) !== (b.y > y) && x < (b.x - a.x) * (y - a.y) / ((b.y - a.y) || 1e-30) + a.x) inside = !inside;
    }
    return inside;
  }

  function distToSegment(x, y, a, b) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((x - a.x) * dx + (y - a.y) * dy) / len2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    return Math.hypot(x - (a.x + t * dx), y - (a.y + t * dy));
  }

  /** Distance from (x,y) to the closest edge of a closed polygon. */
  function distToPolygonEdge(x, y, pts) {
    let d = Infinity;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) d = Math.min(d, distToSegment(x, y, pts[j], pts[i]));
    return d;
  }

  function polygonArea(pts) {
    let a = 0;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += (pts[j].x + pts[i].x) * (pts[j].y - pts[i].y);
    return Math.abs(a) / 2;
  }

  function boundsOf(pts) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of pts) {
      if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
    }
    return { minX, minY, maxX, maxY };
  }

  function primBounds(prim) {
    try {
      const b = prim.bounds || prim.getBounds?.();
      if (b && Number.isFinite(b.minX)) return b;
    } catch (_) { /* fall through */ }
    return null;
  }

  /**
   * Signed clearance of a point inside a copper primitive: the distance to
   * the primitive's boundary when the point is inside, or a negative number
   * when it is outside. Handles flashes (circle / rectangle / obround /
   * polygon), filled regions and stroked traces.
   */
  function clearanceInPrimitive(prim, x, y) {
    if (!prim) return -1;
    const props = prim.properties || {};
    if (props.polarity === 'clear') return -1;
    const b = primBounds(prim);
    if (b && (x < b.minX - 1e-9 || x > b.maxX + 1e-9 || y < b.minY - 1e-9 || y > b.maxY + 1e-9)) return -1;
    switch (prim.type) {
      case 'circle': {
        const c = prim.center;
        if (!c || !(prim.radius > 0)) return -1;
        return prim.radius - Math.hypot(x - c.x, y - c.y);
      }
      case 'rectangle': {
        const p = prim.position;
        if (!p) return -1;
        const dx = Math.min(x - p.x, p.x + prim.width - x);
        const dy = Math.min(y - p.y, p.y + prim.height - y);
        return Math.min(dx, dy);
      }
      case 'obround': {
        const p = prim.position;
        if (!p) return -1;
        const w = prim.width, h = prim.height;
        const r = Math.min(w, h) / 2;
        const a = w >= h ? { x: p.x + r, y: p.y + h / 2 } : { x: p.x + w / 2, y: p.y + r };
        const bb = w >= h ? { x: p.x + w - r, y: p.y + h / 2 } : { x: p.x + w / 2, y: p.y + h - r };
        return r - distToSegment(x, y, a, bb);
      }
      case 'arc': {
        // Stroked arc trace: distance to the circle, within the sweep only.
        const w = props.strokeWidth || props.width || 0;
        if (!(w > 0) || !prim.center) return -1;
        const ang = Math.atan2(y - prim.center.y, x - prim.center.x);
        if (!angleInSweep(ang, prim.startAngle, prim.endAngle, prim.clockwise)) return -1;
        return w / 2 - Math.abs(Math.hypot(x - prim.center.x, y - prim.center.y) - prim.radius);
      }
      case 'path': {
        const contours = prim.contours || [];
        if (contours.length === 0) return -1;
        const isStroke = props.stroke && !props.fill || props.isTrace;
        if (isStroke) {
          const w = props.strokeWidth || props.width || 0;
          if (!(w > 0)) return -1;
          let best = -Infinity;
          for (const contour of contours) {
            const pts = contourPoints(contour);
            if (pts.length === 1) best = Math.max(best, w / 2 - Math.hypot(x - pts[0].x, y - pts[0].y));
            for (let i = 1; i < pts.length; i++) best = Math.max(best, w / 2 - distToSegment(x, y, pts[i - 1], pts[i]));
          }
          return best;
        }
        // Filled: inside an outer contour and not inside any of its holes.
        let inside = false, edge = Infinity;
        for (const contour of contours) {
          const pts = contourPoints(contour);
          if (pts.length < 3) continue;
          const hit = pointInPolygon(x, y, pts);
          edge = Math.min(edge, distToPolygonEdge(x, y, pts));
          if (contour.isHole) { if (hit) return -1; } else if (hit) inside = true;
        }
        return inside ? edge : -1;
      }
      default:
        return -1;
    }
  }

  function angleInSweep(a, start, end, clockwise) {
    const TAU = Math.PI * 2;
    const norm = (v) => ((v % TAU) + TAU) % TAU;
    if (!Number.isFinite(start) || !Number.isFinite(end)) return true;
    const s = norm(start), e = norm(end), t = norm(a);
    const ccwSpan = norm(e - s);
    const span = clockwise ? norm(s - e) : ccwSpan;
    const off = clockwise ? norm(s - t) : norm(t - s);
    return span < 1e-9 ? true : off <= span + 1e-9;
  }

  /**
   * Copper at one point of a layer: whether any dark primitive covers it,
   * and the best (largest) clearance among the FLASHES that contain it -
   * the pad the hole sits in.
   * @returns {{onCopper:boolean, pad:?Object, padClearance:number}}
   */
  function copperAt(primitives, x, y) {
    let onCopper = false, pad = null, padClearance = -Infinity;
    for (const prim of primitives || []) {
      const c = clearanceInPrimitive(prim, x, y);
      if (c < 0) continue;
      onCopper = true;
      if (prim.properties?.isFlash && c > padClearance) { pad = prim; padClearance = c; }
    }
    return { onCopper, pad, padClearance: pad ? padClearance : NaN };
  }

  // ── Holes ──────────────────────────────────────────────────────────────

  /** Round holes of a drill operation: {prim, x, y, diameter}. Slots are skipped. */
  function holesOf(primitives) {
    const out = [];
    for (const prim of primitives || []) {
      const props = prim.properties || {};
      if (props.role === 'drill_hole' && prim.center && props.diameter > 0) {
        out.push({ prim, x: prim.center.x, y: prim.center.y, diameter: props.diameter });
      } else if (props.role === 'drill_slot' && props.originalSlot) {
        const s = props.originalSlot;
        if (Math.hypot(s.end.x - s.start.x, s.end.y - s.start.y) < 1e-6 && props.diameter > 0) {
          out.push({ prim, x: s.start.x, y: s.start.y, diameter: props.diameter });
        }
      }
    }
    return out;
  }

  /**
   * Classifies holes as vias. Order of evidence:
   *  1. the Excellon tool's X2 attribute (ViaDrill / ComponentDrill);
   *  2. the copper flash the hole sits in (ViaPad / ComponentPad);
   *  3. size: diameter <= maxDiameter AND, when copper layers are loaded,
   *     on copper on every loaded side (top and bottom for a 2-layer board).
   * @param {Array} primitives - drill operation primitives (mutated: isVia, viaReason)
   * @param {Array<{side:string, primitives:Array}>} copperLayers
   * @param {{maxDiameter?:number}} opts
   * @returns {{vias:number, holes:number}}
   */
  function classifyVias(primitives, copperLayers = [], opts = {}) {
    const maxDiameter = Number.isFinite(opts.maxDiameter) ? opts.maxDiameter : 0.8;
    const layers = (copperLayers || []).filter(l => l?.primitives?.length);
    const sides = [...new Set(layers.map(l => l.side || 'top'))];
    let vias = 0, holes = 0;
    for (const hole of holesOf(primitives)) {
      holes++;
      const props = hole.prim.properties;
      let isVia = null, reason = null;
      const fn = props.aperFunction || '';
      if (VIA_DRILL.test(fn)) { isVia = true; reason = 'attribute'; }
      else if (COMPONENT_DRILL.test(fn)) { isVia = false; reason = 'attribute'; }
      const onSide = new Map();
      for (const layer of layers) {
        const hit = copperAt(layer.primitives, hole.x, hole.y);
        const side = layer.side || 'top';
        const prev = onSide.get(side);
        onSide.set(side, prev?.onCopper ? prev : hit);
        if (isVia === null && hit.pad) {
          const padFn = hit.pad.properties?.aperFunction || '';
          if (VIA_PAD.test(padFn)) { isVia = true; reason = 'padAttribute'; }
          else if (COMPONENT_PAD.test(padFn)) { isVia = false; reason = 'padAttribute'; }
        }
      }
      if (isVia === null) {
        const small = hole.diameter <= maxDiameter + 1e-9;
        const onAll = sides.length === 0 || sides.every(s => onSide.get(s)?.onCopper);
        isVia = small && onAll;
        reason = 'size';
      }
      props.isVia = !!isVia;
      props.viaReason = reason;
      if (props.isVia) vias++;
    }
    return { vias, holes };
  }

  /** Smallest rivet whose OD covers the via's finished hole. */
  function suggestRivet(diameter) {
    const r = RIVETS.find(x => x.od + 1e-9 >= diameter) || null;
    return r ? { od: r.od, hole: r.hole } : null;
  }

  /**
   * CSV of vias. `toMachine` maps a file point to machine coordinates
   * (board transform, mirroring, side flip); identity when absent.
   */
  function viaCSV(rows) {
    const header = 'index,x_mm,y_mm,diameter_mm,side,rivet_od_mm,rivet_hole_mm,source';
    const fmt = (v) => (Number.isFinite(v) ? v.toFixed(3) : '');
    const lines = rows.map((r, i) => [
      i + 1, fmt(r.x), fmt(r.y), fmt(r.diameter), r.side || '',
      r.rivet ? fmt(r.rivet.od) : '', r.rivet ? fmt(r.rivet.hole) : '', r.reason || ''
    ].join(','));
    return [header, ...lines].join('\n') + '\n';
  }

  /** Annular ring of one hole in one pad: pad clearance minus drilled radius. */
  function annularRing(padClearance, drilledDiameter) {
    return padClearance - drilledDiameter / 2;
  }

  /**
   * Diameter actually cut for a hole from a resolved drill row: a milled
   * hole (cutter smaller than the hole) comes out at the hole size; a peck
   * comes out at the cutter's size.
   */
  function drilledDiameter(holeDiameter, entry) {
    const tool = Number(entry?.toolDiameter) || holeDiameter;
    if (entry?.strategy === 'mill' && tool < holeDiameter - 1e-9) return holeDiameter;
    return tool;
  }

  /** Smallest cutter diameter the library offers for an operation type. */
  function smallestTool(tools) {
    let min = Infinity;
    for (const t of tools || []) {
      const d = Number(t?.geometry?.diameter);
      if (d > 0 && d < min) min = d;
    }
    return Number.isFinite(min) ? min : null;
  }

  // ── Fragment counting (trace cut through) ──────────────────────────────

  /** Outer contours of boolean results with their area and bounds. */
  function outerPieces(primitives, minArea = 1e-4) {
    const out = [];
    for (const prim of primitives || []) {
      for (const contour of prim.contours || []) {
        if (contour.isHole) continue;
        const pts = contourPoints(contour);
        if (pts.length < 3) continue;
        const area = polygonArea(pts);
        if (area < minArea) continue;
        out.push({ pts, area, bounds: boundsOf(pts) });
      }
    }
    return out;
  }

  /**
   * Maps each piece of `after` to the smallest `before` piece whose bounds
   * contain it, and returns the before pieces that ended up with 2+ pieces -
   * copper that the cut split - with a location between the two closest
   * fragments.
   */
  function splitPieces(before, after) {
    const contains = (o, i) => i.minX >= o.minX - 1e-6 && i.minY >= o.minY - 1e-6 && i.maxX <= o.maxX + 1e-6 && i.maxY <= o.maxY + 1e-6;
    const owners = new Map();
    for (const piece of after) {
      let best = -1, bestArea = Infinity;
      for (let i = 0; i < before.length; i++) {
        if (before[i].area < bestArea && contains(before[i].bounds, piece.bounds)) { best = i; bestArea = before[i].area; }
      }
      if (best < 0) continue;
      if (!owners.has(best)) owners.set(best, []);
      owners.get(best).push(piece);
    }
    const splits = [];
    const vanished = [];
    for (const [index, pieces] of owners) {
      if (pieces.length < 2) continue;
      splits.push({ index, fragments: pieces.length, at: closestGap(pieces) });
    }
    // Copper with no surviving piece at all was cut away entirely.
    for (let i = 0; i < before.length; i++) {
      if (owners.has(i)) continue;
      const b = before[i].bounds;
      vanished.push({ index: i, at: { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 } });
    }
    return { splits, vanished };
  }

  /** Midpoint of the closest vertex pair between the two largest fragments. */
  function closestGap(pieces) {
    const sorted = pieces.slice().sort((a, b) => b.area - a.area);
    const A = sample(sorted[0].pts, 400), B = sample(sorted[1].pts, 400);
    let best = Infinity, at = null;
    for (const a of A) for (const b of B) {
      const d = (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
      if (d < best) { best = d; at = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }
    }
    return at;
  }

  function sample(pts, max) {
    if (pts.length <= max) return pts;
    const step = pts.length / max;
    const out = [];
    for (let i = 0; i < pts.length; i += step) out.push(pts[Math.floor(i)]);
    return out;
  }

  const TraceVias = {
    RIVETS,
    pointInPolygon,
    distToSegment,
    polygonArea,
    clearanceInPrimitive,
    copperAt,
    holesOf,
    classifyVias,
    suggestRivet,
    viaCSV,
    annularRing,
    drilledDiameter,
    smallestTool,
    outerPieces,
    splitPieces
  };

  ROOT.TraceVias = TraceVias;
  if (typeof module !== 'undefined' && module.exports) module.exports = TraceVias;
})();
