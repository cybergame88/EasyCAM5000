/*!
 * @file        parsers/parser-dxf.js
 * @description ASCII DXF import for EasyShape5000. Converts DXF entities into
 *              an SVG document in millimetres that the existing SVGParser +
 *              ParserPlotter pipeline turns into scene shapes, so DXF shapes
 *              behave exactly like SVG ones (analytic arcs, nesting, groups).
 * @license     AGPL-3.0-or-later
 *
 * Supported: LINE, LWPOLYLINE, POLYLINE/VERTEX (bulges → arcs), ARC, CIRCLE,
 * ELLIPSE and SPLINE (sampled within tolerance), INSERT of BLOCKS (nested,
 * scale / rotation / arrays), layers → groups, $INSUNITS → mm.
 * Binary DXF is refused. TEXT, MTEXT, HATCH, DIMENSION and other entities
 * are skipped and counted in a warning.
 *
 * Pure: no DOM. Exported on globalThis.DXFConverter and module.exports.
 */

(function() {
  'use strict';

  const ROOT = typeof globalThis !== 'undefined' ? globalThis : this;

  const SAMPLE_TOLERANCE = 0.01;   // mm, chord deviation for ellipses/splines
  const JOIN_TOLERANCE = 1e-3;     // mm, endpoints closer than this are joined
  const MAX_INSERT_DEPTH = 16;
  const MAX_ARRAY = 10000;

  // $INSUNITS → mm
  const UNIT_SCALE = {
    1: 25.4, 2: 304.8, 3: 1609344, 4: 1, 5: 10, 6: 1000, 7: 1e6, 8: 25.4e-6, 9: 0.0254,
    10: 914.4, 11: 1e-7, 12: 1e-6, 13: 1e-3, 14: 100, 15: 10000, 16: 100000
  };

  // ────────────────────────────────────────────────────────────────────
  // Affine 2D matrices: [a, b, c, d, e, f] → x' = a x + c y + e, y' = b x + d y + f
  // ────────────────────────────────────────────────────────────────────
  const I = [1, 0, 0, 1, 0, 0];
  const mul = (m, n) => [
    m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]
  ];
  const apply = (m, p) => ({ x: m[0] * p.x + m[2] * p.y + m[4], y: m[1] * p.x + m[3] * p.y + m[5] });
  const translate = (x, y) => [1, 0, 0, 1, x, y];
  const scale = (sx, sy) => [sx, 0, 0, sy, 0, 0];
  const rotate = (deg) => { const r = deg * Math.PI / 180, c = Math.cos(r), s = Math.sin(r); return [c, s, -s, c, 0, 0]; };
  const det = (m) => m[0] * m[3] - m[1] * m[2];
  /** Uniform scale (possibly mirrored) → arcs stay circular. Returns the scale, or null. */
  function similarityScale(m) {
    const sx = Math.hypot(m[0], m[1]), sy = Math.hypot(m[2], m[3]);
    const dot = m[0] * m[2] + m[1] * m[3];
    if (sx === 0 || Math.abs(sx - sy) > 1e-9 * Math.max(sx, sy) || Math.abs(dot) > 1e-9 * sx * sy) return null;
    return sx;
  }

  // ────────────────────────────────────────────────────────────────────
  // Group-code reader
  // ────────────────────────────────────────────────────────────────────
  function readPairs(text) {
    const lines = text.split(/\r\n|\r|\n/);
    const pairs = [];
    for (let i = 0; i + 1 < lines.length; i += 2) {
      const code = parseInt(lines[i].trim(), 10);
      if (Number.isNaN(code)) {
        // Tolerate a stray blank line at the very end.
        if (lines[i].trim() === '' && i + 2 >= lines.length) break;
        throw new Error(`Bad group code "${lines[i].trim().slice(0, 20)}" at line ${i + 1}`);
      }
      pairs.push([code, lines[i + 1].replace(/\s+$/, '')]);
    }
    return pairs;
  }

  /** Splits the pair stream into sections → arrays of entities ({type, codes}). */
  function readSections(pairs) {
    const sections = {};
    let i = 0;
    while (i < pairs.length) {
      const [c, v] = pairs[i];
      if (c === 0 && v === 'SECTION') {
        const name = pairs[i + 1] && pairs[i + 1][0] === 2 ? pairs[i + 1][1].toUpperCase() : '';
        i += 2;
        const items = [];
        let cur = null;
        while (i < pairs.length && !(pairs[i][0] === 0 && pairs[i][1] === 'ENDSEC')) {
          const [gc, gv] = pairs[i];
          if (gc === 0) {
            cur = { type: gv.toUpperCase(), codes: [] };
            items.push(cur);
          } else if (cur) {
            cur.codes.push([gc, gv]);
          } else {
            // HEADER variables come before any 0-code.
            items.push({ type: '__HEADER_PAIR__', codes: [[gc, gv]] });
          }
          i++;
        }
        sections[name] = items;
      }
      i++;
    }
    return sections;
  }

  const num = (v, d = 0) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };
  const first = (ent, code, d) => { for (const [c, v] of ent.codes) if (c === code) return v; return d; };
  const firstNum = (ent, code, d = 0) => num(first(ent, code, undefined), d);

  function readHeader(items) {
    const vars = {};
    if (!items) return vars;
    // Header arrives as 9 $NAME followed by value codes.
    let name = null;
    const flat = [];
    for (const it of items) {
      if (it.type === '__HEADER_PAIR__') flat.push(...it.codes);
      else flat.push(...it.codes);
    }
    for (const [c, v] of flat) {
      if (c === 9) { name = v.trim().toUpperCase(); vars[name] = {}; }
      else if (name) vars[name][c] = v;
    }
    return vars;
  }

  // ────────────────────────────────────────────────────────────────────
  // Geometry model: a path is { start:{x,y}, segs:[seg], closed }
  //   seg = { type:'L', to } | { type:'A', to, center, r, ccw }
  // Circles are kept as { circle:{cx,cy,r} } until output.
  // ────────────────────────────────────────────────────────────────────

  /** Arc from bulge: p0 → p1 with bulge b (tan of quarter sweep, + = CCW). */
  function bulgeSeg(p0, p1, b) {
    if (!b || Math.abs(b) < 1e-12) return { type: 'L', to: p1 };
    const dx = p1.x - p0.x, dy = p1.y - p0.y;
    const chord = Math.hypot(dx, dy);
    if (chord < 1e-12) return null;
    const theta = 4 * Math.atan(Math.abs(b));
    const r = chord / (2 * Math.sin(theta / 2));
    // Distance from chord midpoint to centre; cos goes negative past 180°,
    // which moves the centre to the far side of the chord on its own.
    const h = r * Math.cos(theta / 2);
    const mx = (p0.x + p1.x) / 2, my = (p0.y + p1.y) / 2;
    const nx = -dy / chord, ny = dx / chord; // left normal
    // A CCW (b > 0) minor arc has its centre left of the chord.
    const side = b > 0 ? 1 : -1;
    const center = { x: mx + nx * h * side, y: my + ny * h * side };
    return { type: 'A', to: p1, center, r: Math.abs(r), ccw: b > 0 };
  }

  function arcPath(cx, cy, r, a0deg, a1deg) {
    let a0 = a0deg * Math.PI / 180, a1 = a1deg * Math.PI / 180;
    while (a1 <= a0) a1 += 2 * Math.PI;
    const P = (a) => ({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) });
    const start = P(a0);
    const segs = [];
    // Split at ≤ 180° so every SVG arc command is unambiguous.
    const n = Math.max(1, Math.ceil((a1 - a0) / Math.PI - 1e-9));
    for (let k = 1; k <= n; k++) {
      const a = a0 + (a1 - a0) * k / n;
      segs.push({ type: 'A', to: P(a), center: { x: cx, y: cy }, r, ccw: true });
    }
    return { start, segs, closed: false };
  }

  function polylinePath(vertices, closed) {
    if (vertices.length === 0) return null;
    const start = { x: vertices[0].x, y: vertices[0].y };
    const segs = [];
    const count = closed ? vertices.length : vertices.length - 1;
    for (let i = 0; i < count; i++) {
      const a = vertices[i], b = vertices[(i + 1) % vertices.length];
      const seg = bulgeSeg(a, b, a.bulge || 0);
      if (seg) segs.push(seg);
    }
    if (segs.length === 0) return null;
    return { start, segs, closed: !!closed };
  }

  function sampledPath(fn, t0, t1, closed) {
    const pts = sampleAdaptive(fn, t0, t1, SAMPLE_TOLERANCE);
    const start = pts[0];
    const segs = pts.slice(1).map(p => ({ type: 'L', to: p }));
    return segs.length ? { start, segs, closed } : null;
  }

  /** Adaptive parametric sampling: subdivide until the midpoint lies within tol of the chord. */
  function sampleAdaptive(fn, t0, t1, tol) {
    const out = [fn(t0)];
    // Seed with 16 spans so S-curves are not missed.
    const seeds = 16;
    const rec = (ta, pa, tb, pb, depth) => {
      const tm = (ta + tb) / 2, pm = fn(tm);
      const dx = pb.x - pa.x, dy = pb.y - pa.y;
      const len = Math.hypot(dx, dy);
      const dev = len < 1e-12 ? Math.hypot(pm.x - pa.x, pm.y - pa.y) : Math.abs((pm.x - pa.x) * dy - (pm.y - pa.y) * dx) / len;
      if (depth < 14 && dev > tol) {
        rec(ta, pa, tm, pm, depth + 1);
        rec(tm, pm, tb, pb, depth + 1);
      } else {
        out.push(pb);
      }
    };
    let ta = t0, pa = out[0];
    for (let k = 1; k <= seeds; k++) {
      const tb = t0 + (t1 - t0) * k / seeds;
      const pb = fn(tb);
      rec(ta, pa, tb, pb, 0);
      ta = tb; pa = pb;
    }
    return out;
  }

  /** NURBS evaluation (de Boor) for SPLINE entities. */
  function makeSpline(degree, knots, ctrl, weights) {
    const n = ctrl.length - 1;
    const p = degree;
    const findSpan = (t) => {
      if (t >= knots[n + 1]) return n;
      if (t <= knots[p]) return p;
      let lo = p, hi = n + 1;
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (t < knots[mid]) hi = mid; else lo = mid; }
      return lo;
    };
    return (t) => {
      const k = findSpan(t);
      const d = [];
      for (let j = 0; j <= p; j++) {
        const i = k - p + j;
        const w = weights ? (weights[i] ?? 1) : 1;
        d.push([ctrl[i].x * w, ctrl[i].y * w, w]);
      }
      for (let r = 1; r <= p; r++) {
        for (let j = p; j >= r; j--) {
          const i = k - p + j;
          const den = knots[i + p - r + 1] - knots[i];
          const a = den === 0 ? 0 : (t - knots[i]) / den;
          for (let q = 0; q < 3; q++) d[j][q] = (1 - a) * d[j - 1][q] + a * d[j][q];
        }
      }
      const [x, y, w] = d[p];
      return { x: x / w, y: y / w };
    };
  }

  // ────────────────────────────────────────────────────────────────────
  // Transforming paths
  // ────────────────────────────────────────────────────────────────────

  function transformPath(path, m) {
    if (path.circle) {
      const s = similarityScale(m);
      const c = apply(m, { x: path.circle.cx, y: path.circle.cy });
      if (s !== null) return { circle: { cx: c.x, cy: c.y, r: path.circle.r * s } };
      // Non-uniform scale: sample the circle as an ellipse.
      const { cx, cy, r } = path.circle;
      return transformPath(sampledPath(t => ({ x: cx + r * Math.cos(t), y: cy + r * Math.sin(t) }), 0, 2 * Math.PI, true), m);
    }
    const s = similarityScale(m);
    const mirrored = det(m) < 0;
    const out = { start: apply(m, path.start), segs: [], closed: path.closed };
    let prev = path.start;
    for (const seg of path.segs) {
      if (seg.type === 'L') {
        out.segs.push({ type: 'L', to: apply(m, seg.to) });
      } else if (s !== null) {
        out.segs.push({ type: 'A', to: apply(m, seg.to), center: apply(m, seg.center), r: seg.r * s, ccw: mirrored ? !seg.ccw : seg.ccw });
      } else {
        // Arc under non-uniform scale → sample in local space, then map.
        const a0 = Math.atan2(prev.y - seg.center.y, prev.x - seg.center.x);
        let a1 = Math.atan2(seg.to.y - seg.center.y, seg.to.x - seg.center.x);
        if (seg.ccw) { while (a1 <= a0) a1 += 2 * Math.PI; } else { while (a1 >= a0) a1 -= 2 * Math.PI; }
        const pts = sampleAdaptive(t => ({ x: seg.center.x + seg.r * Math.cos(t), y: seg.center.y + seg.r * Math.sin(t) }), a0, a1, SAMPLE_TOLERANCE / Math.max(Math.hypot(m[0], m[1]), Math.hypot(m[2], m[3]), 1e-9));
        for (const p of pts.slice(1)) out.segs.push({ type: 'L', to: apply(m, p) });
      }
      prev = seg.to;
    }
    return out;
  }

  function reversePath(path) {
    const pts = [path.start, ...path.segs.map(s => s.to)];
    const segs = [];
    for (let i = path.segs.length - 1; i >= 0; i--) {
      const s = path.segs[i];
      const to = pts[i];
      segs.push(s.type === 'L' ? { type: 'L', to } : { type: 'A', to, center: s.center, r: s.r, ccw: !s.ccw });
    }
    return { start: pts[pts.length - 1], segs, closed: path.closed };
  }

  const endOf = (p) => p.segs[p.segs.length - 1].to;
  const near = (a, b, tol) => Math.abs(a.x - b.x) <= tol && Math.abs(a.y - b.y) <= tol;

  /** Chains open paths whose endpoints coincide; closes chains that return to their start. */
  function joinPaths(paths, tol) {
    const open = paths.filter(p => !p.closed && !p.circle);
    const done = paths.filter(p => p.closed || p.circle);
    const used = new Array(open.length).fill(false);
    for (let i = 0; i < open.length; i++) {
      if (used[i]) continue;
      used[i] = true;
      let chain = { start: open[i].start, segs: open[i].segs.slice(), closed: false };
      let grew = true;
      while (grew) {
        grew = false;
        if (near(chain.start, endOf(chain), tol) && chain.segs.length > 1) break;
        for (let j = 0; j < open.length; j++) {
          if (used[j]) continue;
          const p = open[j];
          const ce = endOf(chain);
          if (near(ce, p.start, tol)) {
            chain.segs.push(...p.segs);
          } else if (near(ce, endOf(p), tol)) {
            chain.segs.push(...reversePath(p).segs);
          } else if (near(chain.start, endOf(p), tol)) {
            chain = { start: p.start, segs: [...p.segs, ...chain.segs], closed: false };
          } else if (near(chain.start, p.start, tol)) {
            const r = reversePath(p);
            chain = { start: r.start, segs: [...r.segs, ...chain.segs], closed: false };
          } else continue;
          used[j] = true;
          grew = true;
        }
      }
      if (chain.segs.length > 0 && near(chain.start, endOf(chain), tol)) {
        // Snap the last point exactly onto the start.
        const last = chain.segs[chain.segs.length - 1];
        last.to = { x: chain.start.x, y: chain.start.y };
        // A single closing arc chain of length 1 cannot be closed meaningfully.
        chain.closed = chain.segs.length > 1 || chain.segs[0].type === 'A';
      }
      done.push(chain);
    }
    return done;
  }

  // ────────────────────────────────────────────────────────────────────
  // SVG output
  // ────────────────────────────────────────────────────────────────────

  const fmt = (v) => {
    const s = (Math.abs(v) < 1e-9 ? 0 : v).toFixed(6);
    return s.indexOf('.') >= 0 ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
  };
  // SVG y is down: emit y negated; the document's viewBox maps it back.
  const P = (p) => `${fmt(p.x)} ${fmt(-p.y)}`;

  function pathData(path) {
    let d = `M ${P(path.start)}`;
    let prev = path.start;
    const segs = path.segs.slice();
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      const isLastClosing = path.closed && i === segs.length - 1 && s.type === 'L' && near(s.to, path.start, 1e-9);
      if (s.type === 'L') {
        if (!isLastClosing) d += ` L ${P(s.to)}`;
      } else {
        // Sweep angle → large-arc flag. A CCW arc (y-up) becomes sweep-flag 0 once y is negated.
        const a0 = Math.atan2(prev.y - s.center.y, prev.x - s.center.x);
        const a1 = Math.atan2(s.to.y - s.center.y, s.to.x - s.center.x);
        let sweep = s.ccw ? a1 - a0 : a0 - a1;
        while (sweep <= 1e-12) sweep += 2 * Math.PI;
        if (sweep > Math.PI + 1e-9) {
          // Split so neither half is ambiguous (≥ 180°).
          const am = s.ccw ? a0 + sweep / 2 : a0 - sweep / 2;
          const mid = { x: s.center.x + s.r * Math.cos(am), y: s.center.y + s.r * Math.sin(am) };
          d += ` A ${fmt(s.r)} ${fmt(s.r)} 0 0 ${s.ccw ? 0 : 1} ${P(mid)}`;
        }
        d += ` A ${fmt(s.r)} ${fmt(s.r)} 0 0 ${s.ccw ? 0 : 1} ${P(s.to)}`;
      }
      prev = s.to;
    }
    if (path.closed) d += ' Z';
    return d;
  }

  const escapeXml = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

  function boundsOf(paths) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const add = (p) => { if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x; if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y; };
    for (const p of paths) {
      if (p.circle) { add({ x: p.circle.cx - p.circle.r, y: p.circle.cy - p.circle.r }); add({ x: p.circle.cx + p.circle.r, y: p.circle.cy + p.circle.r }); continue; }
      add(p.start);
      for (const s of p.segs) add(s.to);
    }
    return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
  }

  /**
   * Wraps elements in an SVG document whose user unit is 1 mm and whose
   * viewBox puts SVG (x, -y) back on world (x, y) for SVGParser.
   */
  function svgDocument(body, bounds) {
    const w = Math.max(1, bounds ? Math.abs(bounds.maxX) + Math.abs(bounds.minX) : 1);
    const h = Math.max(1, bounds ? Math.abs(bounds.maxY) + Math.abs(bounds.minY) : 1);
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${fmt(w)}mm" height="${fmt(h)}mm" viewBox="0 ${fmt(-h)} ${fmt(w)} ${fmt(h)}">\n${body}</svg>\n`;
  }

  /** Replaces arc segments by line segments within SAMPLE_TOLERANCE. */
  function linearize(path) {
    const segs = [];
    let prev = path.start;
    for (const s of path.segs) {
      if (s.type === 'L') { segs.push(s); prev = s.to; continue; }
      const a0 = Math.atan2(prev.y - s.center.y, prev.x - s.center.x);
      let a1 = Math.atan2(s.to.y - s.center.y, s.to.x - s.center.x);
      if (s.ccw) { while (a1 <= a0) a1 += 2 * Math.PI; } else { while (a1 >= a0) a1 -= 2 * Math.PI; }
      // Chord deviation r(1 - cos(step/2)) ≤ tol.
      const step = 2 * Math.acos(Math.max(-1, Math.min(1, 1 - SAMPLE_TOLERANCE / s.r)));
      const n = Math.max(2, Math.ceil(Math.abs(a1 - a0) / Math.max(step, 1e-3)));
      for (let k = 1; k < n; k++) {
        const a = a0 + (a1 - a0) * k / n;
        segs.push({ type: 'L', to: { x: s.center.x + s.r * Math.cos(a), y: s.center.y + s.r * Math.sin(a) } });
      }
      segs.push({ type: 'L', to: s.to });
      prev = s.to;
    }
    return { start: path.start, segs, closed: path.closed };
  }

  const OPEN_STYLE ='fill="none" stroke="#000" stroke-width="0.1"';
  const CLOSED_STYLE = 'fill="#000" stroke="none"';

  function elementsFor(paths, indent) {
    let out = '';
    for (const p of paths) {
      if (p.circle) {
        out += `${indent}<circle cx="${fmt(p.circle.cx)}" cy="${fmt(-p.circle.cy)}" r="${fmt(p.circle.r)}" ${CLOSED_STYLE}/>\n`;
      } else if (p.segs.length) {
        // SVGParser turns an open stroke into a centreline trace only when it
        // is all straight segments (a curved one becomes a stroked outline),
        // so open paths have their arcs sampled. Closed contours keep true arcs.
        const q = p.closed ? p : linearize(p);
        out += `${indent}<path d="${pathData(q)}" ${p.closed ? CLOSED_STYLE : OPEN_STYLE}/>\n`;
      }
    }
    return out;
  }

  // ────────────────────────────────────────────────────────────────────
  // Entity → local paths
  // ────────────────────────────────────────────────────────────────────

  /** OCS with extrusion (0,0,-1) is a mirror in X - the common case for mirrored 2D drawings. */
  function ocsMatrix(ent) {
    const nz = firstNum(ent, 230, 1);
    return nz < 0 ? scale(-1, 1) : I;
  }

  function entityPaths(ent, ctx) {
    const t = ent.type;
    switch (t) {
      case 'LINE': {
        const a = { x: firstNum(ent, 10), y: firstNum(ent, 20) };
        const b = { x: firstNum(ent, 11), y: firstNum(ent, 21) };
        if (near(a, b, 1e-12)) return [];
        return [{ start: a, segs: [{ type: 'L', to: b }], closed: false }];
      }
      case 'CIRCLE': {
        const r = firstNum(ent, 40);
        if (!(r > 0)) return [];
        return [transformPath({ circle: { cx: firstNum(ent, 10), cy: firstNum(ent, 20), r } }, ocsMatrix(ent))];
      }
      case 'ARC': {
        const r = firstNum(ent, 40);
        if (!(r > 0)) return [];
        return [transformPath(arcPath(firstNum(ent, 10), firstNum(ent, 20), r, firstNum(ent, 50), firstNum(ent, 51)), ocsMatrix(ent))];
      }
      case 'LWPOLYLINE': {
        const verts = [];
        for (const [c, v] of ent.codes) {
          if (c === 10) verts.push({ x: num(v), y: 0, bulge: 0 });
          else if (c === 20 && verts.length) verts[verts.length - 1].y = num(v);
          else if (c === 42 && verts.length) verts[verts.length - 1].bulge = num(v);
        }
        const closed = (parseInt(first(ent, 70, '0'), 10) & 1) === 1;
        const p = polylinePath(verts, closed);
        return p ? [transformPath(p, ocsMatrix(ent))] : [];
      }
      case 'POLYLINE': {
        const flags = parseInt(first(ent, 70, '0'), 10) || 0;
        if (flags & (16 | 64)) { ctx.skip('POLYLINE mesh'); return []; }
        const verts = (ent.vertices || [])
          .filter(v => !((parseInt(first(v, 70, '0'), 10) || 0) & 16)) // spline frame control points
          .map(v => ({ x: firstNum(v, 10), y: firstNum(v, 20), bulge: firstNum(v, 42, 0) }));
        const p = polylinePath(verts, (flags & 1) === 1);
        return p ? [transformPath(p, (flags & 8) ? I : ocsMatrix(ent))] : [];
      }
      case 'ELLIPSE': {
        const cx = firstNum(ent, 10), cy = firstNum(ent, 20);
        const mx = firstNum(ent, 11), my = firstNum(ent, 21);
        const ratio = firstNum(ent, 40, 1);
        let t0 = firstNum(ent, 41, 0), t1 = firstNum(ent, 42, 2 * Math.PI);
        const a = Math.hypot(mx, my);
        if (!(a > 0)) return [];
        const ux = mx / a, uy = my / a;
        const b = a * ratio;
        while (t1 <= t0) t1 += 2 * Math.PI;
        const full = Math.abs(t1 - t0 - 2 * Math.PI) < 1e-9;
        const fn = (tt) => {
          const ex = a * Math.cos(tt), ey = b * Math.sin(tt);
          return { x: cx + ex * ux - ey * uy, y: cy + ex * uy + ey * ux };
        };
        const p = sampledPath(fn, t0, t1, full);
        if (p && full) p.segs[p.segs.length - 1].to = { ...p.start };
        return p ? [transformPath(p, ocsMatrix(ent))] : [];
      }
      case 'SPLINE': {
        const flags = parseInt(first(ent, 70, '0'), 10) || 0;
        const degree = parseInt(first(ent, 71, '3'), 10) || 3;
        const knots = [], ctrl = [], weights = [], fit = [];
        for (const [c, v] of ent.codes) {
          if (c === 40) knots.push(num(v));
          else if (c === 41) weights.push(num(v));
          else if (c === 10) ctrl.push({ x: num(v), y: 0 });
          else if (c === 20 && ctrl.length) ctrl[ctrl.length - 1].y = num(v);
          else if (c === 11) fit.push({ x: num(v), y: 0 });
          else if (c === 21 && fit.length) fit[fit.length - 1].y = num(v);
        }
        const closed = (flags & 1) === 1;
        if (ctrl.length > degree && knots.length === ctrl.length + degree + 1) {
          const fn = makeSpline(degree, knots, ctrl, weights.length === ctrl.length ? weights : null);
          const p = sampledPath(fn, knots[degree], knots[ctrl.length], closed);
          if (p && closed && near(p.start, endOf(p), 1e-6)) p.segs[p.segs.length - 1].to = { ...p.start };
          return p ? [p] : [];
        }
        if (fit.length > 1) {
          ctx.warn('splineFitPoints');
          const p = polylinePath(fit, closed);
          return p ? [p] : [];
        }
        ctx.skip('SPLINE (invalid)');
        return [];
      }
      default:
        return null; // not geometry
    }
  }

  // ────────────────────────────────────────────────────────────────────
  // Main
  // ────────────────────────────────────────────────────────────────────

  /** Attaches VERTEX entities to their POLYLINE and drops SEQEND. */
  function foldPolylines(items) {
    const out = [];
    let poly = null;
    for (const it of items) {
      if (it.type === 'POLYLINE') { poly = { ...it, vertices: [] }; out.push(poly); continue; }
      if (it.type === 'VERTEX') { if (poly) poly.vertices.push(it); continue; }
      if (it.type === 'SEQEND') { poly = null; continue; }
      poly = null;
      out.push(it);
    }
    return out;
  }

  function readBlocks(items) {
    const blocks = new Map();
    if (!items) return blocks;
    let cur = null;
    for (const it of items) {
      if (it.type === 'BLOCK') {
        cur = { name: first(it, 2, ''), base: { x: firstNum(it, 10), y: firstNum(it, 20) }, entities: [], flags: parseInt(first(it, 70, '0'), 10) || 0 };
        blocks.set(cur.name.toUpperCase(), cur);
      } else if (it.type === 'ENDBLK') {
        cur = null;
      } else if (cur) {
        cur.entities.push(it);
      }
    }
    for (const b of blocks.values()) b.entities = foldPolylines(b.entities);
    return blocks;
  }

  function readLayers(items) {
    const layers = new Map();
    if (!items) return layers;
    let inLayerTable = false;
    for (const it of items) {
      if (it.type === 'TABLE') { inLayerTable = (first(it, 2, '') || '').toUpperCase() === 'LAYER'; continue; }
      if (it.type === 'ENDTAB') { inLayerTable = false; continue; }
      if (inLayerTable && it.type === 'LAYER') {
        const name = first(it, 2, '0');
        const flags = parseInt(first(it, 70, '0'), 10) || 0;
        const color = parseInt(first(it, 62, '7'), 10);
        layers.set(name, { name, frozen: (flags & 1) === 1, off: color < 0 });
      }
    }
    return layers;
  }

  /**
   * Converts ASCII DXF text to an SVG document in mm.
   * @returns {{success:boolean, svg?:string, errors:Array, warnings:Array, stats:Object}}
   */
  function toSVG(text) {
    const errors = [];
    const warnings = [];
    const stats = { entities: 0, paths: 0, layers: 0, skipped: {} };
    if (typeof text !== 'string' || text.length === 0) {
      errors.push({ key: 'messages.parser.dxf.empty' });
      return { success: false, errors, warnings, stats };
    }
    if (text.startsWith('AutoCAD Binary DXF')) {
      errors.push({ key: 'messages.parser.dxf.binary' });
      return { success: false, errors, warnings, stats };
    }
    let sections;
    try {
      sections = readSections(readPairs(text));
    } catch (e) {
      errors.push({ key: 'messages.parser.dxf.invalid', values: { error: e.message } });
      return { success: false, errors, warnings, stats };
    }
    if (!sections.ENTITIES) {
      errors.push({ key: 'messages.parser.dxf.noEntities' });
      return { success: false, errors, warnings, stats };
    }

    const header = readHeader(sections.HEADER);
    const insunits = parseInt(header.$INSUNITS?.[70] ?? '0', 10) || 0;
    let unit = UNIT_SCALE[insunits];
    if (!unit) {
      unit = 1;
      warnings.push({ key: 'messages.parser.dxf.unitless' });
    }
    const layers = readLayers(sections.TABLES);
    const blocks = readBlocks(sections.BLOCKS);
    const entities = foldPolylines(sections.ENTITIES);

    const warned = new Set();
    const ctx = {
      skip: (what) => { stats.skipped[what] = (stats.skipped[what] || 0) + 1; },
      warn: (key) => { if (!warned.has(key)) { warned.add(key); warnings.push({ key: `messages.parser.dxf.${key}` }); } }
    };

    // layer → group key → paths. Group key '' is the layer itself; an INSERT gets its own group.
    const byLayer = new Map();
    const layerOrder = [];
    const pushPaths = (layer, group, paths) => {
      if (!byLayer.has(layer)) { byLayer.set(layer, new Map()); layerOrder.push(layer); }
      const groups = byLayer.get(layer);
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(...paths);
    };
    const hiddenLayer = (name) => { const l = layers.get(name); return !!(l && (l.frozen || l.off)); };
    let insertSeq = 0;

    const walk = (list, m, inheritedLayer, groupKey, depth) => {
      for (const ent of list) {
        let layer = first(ent, 8, '0');
        // Entities on layer 0 inside a block take the INSERT's layer.
        if (inheritedLayer !== null && layer === '0') layer = inheritedLayer;
        if (hiddenLayer(layer)) { ctx.skip('hidden layer'); continue; }
        if (ent.type === 'INSERT') {
          if (depth >= MAX_INSERT_DEPTH) { ctx.warn('insertDepth'); continue; }
          const block = blocks.get(String(first(ent, 2, '')).toUpperCase());
          if (!block) { ctx.skip('INSERT (missing block)'); continue; }
          const ins = { x: firstNum(ent, 10), y: firstNum(ent, 20) };
          const sx = firstNum(ent, 41, 1) || 1, sy = firstNum(ent, 42, 1) || 1;
          const rot = firstNum(ent, 50, 0);
          const cols = Math.max(1, parseInt(first(ent, 70, '1'), 10) || 1);
          const rows = Math.max(1, parseInt(first(ent, 71, '1'), 10) || 1);
          const dc = firstNum(ent, 44, 0), dr = firstNum(ent, 45, 0);
          if (cols * rows > MAX_ARRAY) { ctx.warn('arrayTooLarge'); continue; }
          const ocs = ocsMatrix(ent);
          for (let r = 0; r < rows; r++) {
            for (let c = 0; c < cols; c++) {
              // Array offsets are along the insert's rotated axes.
              const local = mul(translate(ins.x, ins.y), mul(rotate(rot), mul(translate(c * dc, r * dr), mul(scale(sx, sy), translate(-block.base.x, -block.base.y)))));
              const bm = mul(m, mul(ocs, local));
              const key = depth === 0 ? `${block.name}#${++insertSeq}` : groupKey;
              walk(block.entities, bm, layer, key, depth + 1);
            }
          }
          continue;
        }
        const local = entityPaths(ent, ctx);
        if (local === null) {
          if (!['ATTDEF', 'ATTRIB', 'VIEWPORT', 'SEQEND', 'ENDBLK'].includes(ent.type)) ctx.skip(ent.type);
          continue;
        }
        stats.entities++;
        if (local.length === 0) continue;
        pushPaths(layer, groupKey, local.map(p => transformPath(p, m)));
      }
    };

    const root = scale(unit, unit);
    walk(entities, root, null, '', 0);

    // Join per group, then write.
    let body = '';
    const allPaths = [];
    for (const layer of layerOrder) {
      const groups = byLayer.get(layer);
      let layerBody = '';
      for (const [key, paths] of groups) {
        const joined = joinPaths(paths, JOIN_TOLERANCE);
        allPaths.push(...joined);
        stats.paths += joined.length;
        if (!key) {
          layerBody += elementsFor(joined, '    ');
        } else {
          const label = key.replace(/#\d+$/, '');
          layerBody += `    <g data-name="${escapeXml(label)}">\n${elementsFor(joined, '      ')}    </g>\n`;
        }
      }
      if (layerBody) {
        stats.layers++;
        body += `  <g data-name="${escapeXml(layer)}">\n${layerBody}  </g>\n`;
      }
    }
    const skippedNames = Object.keys(stats.skipped);
    if (skippedNames.length) {
      warnings.push({ key: 'messages.parser.dxf.skipped', values: { list: skippedNames.map(n => `${n} ×${stats.skipped[n]}`).join(', ') } });
    }
    if (stats.paths === 0) {
      errors.push({ key: 'messages.parser.dxf.noGeometry' });
      return { success: false, errors, warnings, stats };
    }
    return { success: true, svg: svgDocument(body, boundsOf(allPaths)), errors, warnings, stats, bounds: boundsOf(allPaths) };
  }

  const DXFConverter = { toSVG, svgDocument, pathData, joinPaths, bulgeSeg, makeSpline, sampleAdaptive, fmt };
  ROOT.DXFConverter = DXFConverter;
  if (typeof module !== 'undefined' && module.exports) module.exports = DXFConverter;
})();
