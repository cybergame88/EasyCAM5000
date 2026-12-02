/*!
 * @file        toolpath/toolpath-lead-planner.js
 * @description Lead-in / lead-out and overcut for closed 2.5D contours.
 *              Pure geometry on motion-command lists: no DOM, no plans.
 *              The MachineProcessor asks it once per contour plan and
 *              wraps every depth level with the moves it returns.
 * @license     AGPL-3.0-or-later
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const ROOT = globalThis;
  const TAU = Math.PI * 2;
  const EPS = 1e-9;

  const isArc = (c) => c.type === 'ARC_CW' || c.type === 'ARC_CCW';
  const endOf = (pos, c) => ({
    x: c.x !== null && c.x !== undefined ? c.x : pos.x,
    y: c.y !== null && c.y !== undefined ? c.y : pos.y
  });

  /** Signed sweep of an arc command starting at `from` (CCW positive). */
  function arcSweep(from, c) {
    const cx = from.x + (c.i || 0), cy = from.y + (c.j || 0);
    const to = endOf(from, c);
    const a0 = Math.atan2(from.y - cy, from.x - cx);
    const a1 = Math.atan2(to.y - cy, to.x - cx);
    let sweep = a1 - a0;
    const cw = c.type === 'ARC_CW';
    if (cw) { if (sweep >= -EPS) sweep -= TAU; } else if (sweep <= EPS) sweep += TAU;
    // A coincident start/end is a full circle, never a zero arc.
    if (Math.hypot(to.x - from.x, to.y - from.y) < 1e-7) sweep = cw ? -TAU : TAU;
    return { cx, cy, a0, sweep, r: Math.hypot(c.i || 0, c.j || 0) };
  }

  /** Length of a command starting at `from`. */
  function segLength(from, c) {
    if (isArc(c)) {
      const a = arcSweep(from, c);
      return Math.abs(a.sweep) * a.r;
    }
    const to = endOf(from, c);
    return Math.hypot(to.x - from.x, to.y - from.y);
  }

  /** Unit tangent of a command at a fraction t (0 start, 1 end). */
  function tangentAt(from, c, t) {
    if (isArc(c)) {
      const a = arcSweep(from, c);
      const ang = a.a0 + a.sweep * t;
      const s = a.sweep >= 0 ? 1 : -1;
      return { x: -Math.sin(ang) * s, y: Math.cos(ang) * s };
    }
    const to = endOf(from, c);
    const L = Math.hypot(to.x - from.x, to.y - from.y) || 1;
    return { x: (to.x - from.x) / L, y: (to.y - from.y) / L };
  }

  /** Point at arc length `len` along a command; plus the command cut there. */
  function splitAt(from, c, len) {
    const L = segLength(from, c);
    const f = L > EPS ? Math.min(1, Math.max(0, len / L)) : 1;
    if (isArc(c)) {
      const a = arcSweep(from, c);
      const ang = a.a0 + a.sweep * f;
      const p = { x: a.cx + a.r * Math.cos(ang), y: a.cy + a.r * Math.sin(ang) };
      return { point: p, head: { ...c, x: p.x, y: p.y }, tail: { ...c, i: a.cx - p.x, j: a.cy - p.y } };
    }
    const to = endOf(from, c);
    const p = { x: from.x + (to.x - from.x) * f, y: from.y + (to.y - from.y) * f };
    return { point: p, head: { ...c, x: p.x, y: p.y }, tail: { ...c } };
  }

  /** Shoelace area over command end points, with arcs sampled. Positive = CCW. */
  function signedArea(start, commands) {
    let area = 0;
    let pos = { ...start };
    const add = (a, b) => { area += a.x * b.y - b.x * a.y; };
    for (const c of commands) {
      if (isArc(c)) {
        const a = arcSweep(pos, c);
        const n = Math.max(4, Math.ceil(Math.abs(a.sweep) / (Math.PI / 8)));
        let prev = pos;
        for (let k = 1; k <= n; k++) {
          const ang = a.a0 + a.sweep * k / n;
          const p = { x: a.cx + a.r * Math.cos(ang), y: a.cy + a.r * Math.sin(ang) };
          add(prev, p);
          prev = p;
        }
        pos = endOf(pos, c);
      } else {
        const to = endOf(pos, c);
        add(pos, to);
        pos = to;
      }
    }
    return area / 2;
  }

  /**
   * Restarts a closed loop at the middle of its longest straight segment,
   * skipping tab segments, so the lead never lands on a corner, a dogbone
   * or a tab. Returns null when no straight segment exists.
   */
  function rotateToLongestLine(start, commands) {
    let best = -1, bestLen = 0, bestFrom = null;
    let pos = { ...start };
    for (let k = 0; k < commands.length; k++) {
      const c = commands[k];
      const from = pos;
      pos = endOf(pos, c);
      if (isArc(c) || c.metadata?.isTab) continue;
      const L = Math.hypot(pos.x - from.x, pos.y - from.y);
      if (L > bestLen) { bestLen = L; best = k; bestFrom = from; }
    }
    if (best < 0 || bestLen < EPS) return null;
    const c = commands[best];
    const mid = { x: (bestFrom.x + c.x) / 2, y: (bestFrom.y + c.y) / 2 };
    const out = [{ ...c }];
    for (let k = best + 1; k < commands.length; k++) out.push({ ...commands[k] });
    for (let k = 0; k < best; k++) out.push({ ...commands[k] });
    out.push({ ...c, x: mid.x, y: mid.y });
    return { start: mid, commands: out };
  }

  const rot = (v, a) => ({ x: v.x * Math.cos(a) - v.y * Math.sin(a), y: v.x * Math.sin(a) + v.y * Math.cos(a) });

  /**
   * @param {{x,y}} start  loop start (current entry point)
   * @param {Array} commands  closed loop, last command ends at start
   * @param {Object} lead  {type:'arc'|'line', radius, angle (deg), overcut (mm), freeExterior:boolean}
   * @param {number} feed  cutting feed for the lead moves
   * @returns {?{start, body, leadIn, overcut, leadOut, end}}
   */
  function plan(start, commands, lead, feed) {
    if (!lead || (lead.type !== 'arc' && lead.type !== 'line')) return null;
    if (!commands || commands.length === 0) return null;
    const r = Math.max(lead.radius || 0, 0);
    if (!(r > EPS)) return null;
    const a = Math.min(Math.max((lead.angle ?? 90) * Math.PI / 180, 1 * Math.PI / 180), Math.PI);

    let s = { x: start.x, y: start.y };
    let body = commands.map(c => ({ ...c }));
    const rotated = rotateToLongestLine(s, body);
    if (rotated) { s = rotated.start; body = rotated.commands; }

    // Orientation decides which side is free of the part.
    const ccw = signedArea(s, body) > 0;
    const freeNormal = (t) => {
      // Left normal points to the interior of a CCW loop.
      const left = { x: -t.y, y: t.x };
      const interiorIsLeft = ccw;
      const wantLeft = lead.freeExterior ? !interiorIsLeft : interiorIsLeft;
      return wantLeft ? left : { x: -left.x, y: -left.y };
    };

    // Lead-in, arriving at s along the loop's own tangent.
    const t0 = tangentAt(s, body[0], 0);
    const n0 = freeNormal(t0);
    const leadIn = [];
    let leadStart;
    if (lead.type === 'arc') {
      const C = { x: s.x + n0.x * r, y: s.y + n0.y * r };
      const arcCCW = (-n0.x) * t0.y - (-n0.y) * t0.x > 0;
      const back = rot({ x: s.x - C.x, y: s.y - C.y }, arcCCW ? -a : a);
      leadStart = { x: C.x + back.x, y: C.y + back.y };
      leadIn.push({ type: arcCCW ? 'ARC_CCW' : 'ARC_CW', x: s.x, y: s.y, z: null, i: C.x - leadStart.x, j: C.y - leadStart.y, f: feed, metadata: { isLead: true } });
    } else {
      leadStart = { x: s.x - t0.x * r * Math.cos(a) + n0.x * r * Math.sin(a), y: s.y - t0.y * r * Math.cos(a) + n0.y * r * Math.sin(a) };
      leadIn.push({ type: 'LINEAR', x: s.x, y: s.y, z: null, f: feed, metadata: { isLead: true } });
    }

    // Overcut: run past the start along the loop.
    const overcut = [];
    let e = { ...s };
    let tE = t0;
    let remaining = Math.max(lead.overcut || 0, 0);
    let pos = { ...s };
    for (let k = 0; k < body.length && remaining > EPS; k++) {
      const c = body[k];
      const L = segLength(pos, c);
      if (L <= remaining + EPS) {
        overcut.push({ ...c, metadata: { ...(c.metadata || {}), isOvercut: true } });
        tE = tangentAt(pos, c, 1);
        pos = endOf(pos, c);
        remaining -= L;
      } else {
        const sp = splitAt(pos, c, remaining);
        overcut.push({ ...sp.head, metadata: { ...(c.metadata || {}), isOvercut: true } });
        tE = tangentAt(pos, c, remaining / L);
        pos = sp.point;
        remaining = 0;
      }
    }
    e = pos;

    // Lead-out, leaving e along the tangent there.
    const nE = freeNormal(tE);
    const leadOut = [];
    let end;
    if (lead.type === 'arc') {
      const C = { x: e.x + nE.x * r, y: e.y + nE.y * r };
      const arcCCW = (-nE.x) * tE.y - (-nE.y) * tE.x > 0;
      const fwd = rot({ x: e.x - C.x, y: e.y - C.y }, arcCCW ? a : -a);
      end = { x: C.x + fwd.x, y: C.y + fwd.y };
      leadOut.push({ type: arcCCW ? 'ARC_CCW' : 'ARC_CW', x: end.x, y: end.y, z: null, i: C.x - e.x, j: C.y - e.y, f: feed, metadata: { isLead: true } });
    } else {
      end = { x: e.x + tE.x * r * Math.cos(a) + nE.x * r * Math.sin(a), y: e.y + tE.y * r * Math.cos(a) + nE.y * r * Math.sin(a) };
      leadOut.push({ type: 'LINEAR', x: end.x, y: end.y, z: null, f: feed, metadata: { isLead: true } });
    }

    return { start: leadStart, loopStart: s, body, leadIn, overcut, leadOut, end };
  }

  const LeadPlanner = { plan, signedArea, rotateToLongestLine, tangentAt, segLength, splitAt, arcSweep };
  ROOT.LeadPlanner = LeadPlanner;
  if (typeof module !== 'undefined' && module.exports) module.exports = LeadPlanner;
})();
