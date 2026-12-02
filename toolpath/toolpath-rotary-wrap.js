/*!
 * @file        toolpath/toolpath-rotary-wrap.js
 * @description Rotary 2.5D: wraps flat profile / pocket / engrave plans
 *              around the 4th axis by handing them to the existing
 *              developed-space pipeline.
 * @license     AGPL-3.0-or-later
 *
 * The rotary relief handler already emits plans in DEVELOPED coordinates
 * (x = axial, y = arc length at refRadius, z = r - refRadius) and
 * MachineProcessor.convertDevelopedToRotary turns them into X/A/Z (or
 * Y/B/Z) at the export boundary. A flat 2D design laid out on the
 * developed strip is exactly that frame, so wrapping needs no new
 * kinematics - only:
 *
 *  1. Frame: for a rotary axis about X the machine X is axial and the
 *     design Y is the arc. For a rotary axis about Y the developed x must
 *     be the machine Y (axial) and the developed y the machine X (arc),
 *     so x and y are swapped here; convertDevelopedToRotary swaps them
 *     back onto Y and B.
 *  2. Depth: z already reads "below the surface" for 2.5D plans when the
 *     surface sits at Z0 (PipelineContext forces surfaceZ = 0 for a
 *     wrapped operation), which IS the developed z = r - refRadius.
 *  3. Arcs: G2/G3 cannot carry an A word (the circle would be traced in
 *     the X/Y plane, not on the cylinder), so every arc is linearised.
 *
 * Why straight lines are NOT subdivided: on the A-word routes a G1 that
 * moves X and A together interpolates both linearly, which on the
 * cylinder is a helix - and a helix IS the straight line of the developed
 * strip. On axis replacement ('wrapped-linear') the Y motor is the
 * rotary, calibrated in arc millimetres, so the same holds trivially.
 * The radius changes only with Z, and a 2.5D plan holds Z constant while
 * it moves in XY (ramps excepted, which stay linear in r as well). So
 * the G-code is exact without subdivision. Only the 3D preview, which
 * draws chords between wrapped points, needs extra points: its seg()
 * (renderer3d-toolpath.js) splits developed moves into pieces ≤3°.
 */

(function() {
  'use strict';

  const ROOT = globalThis;

  /** Max chord deviation when an arc is linearised (mm). */
  const ARC_TOLERANCE = 0.005;
  const MAX_SEGMENT_DEG = 5; // never coarser than this, even on huge radii
  const EPS = 1e-9;

  const RotaryWrap = {
    ARC_TOLERANCE,

    /**
     * Points along an arc from (sx,sy,sz) to (ex,ey,ez) about (cx,cy),
     * excluding the start, including the end. Z ramps linearly with the
     * swept angle (helical entries).
     */
    arcPoints(sx, sy, sz, ex, ey, ez, cx, cy, clockwise, tol = ARC_TOLERANCE) {
      const r = Math.hypot(sx - cx, sy - cy);
      if (r < EPS) return [{ x: ex, y: ey, z: ez }];
      const a0 = Math.atan2(sy - cy, sx - cx);
      const a1 = Math.atan2(ey - cy, ex - cx);
      let sweep = a1 - a0;
      const closed = Math.hypot(ex - sx, ey - sy) < 1e-7;
      if (clockwise) {
        if (sweep >= -EPS) sweep -= 2 * Math.PI;
        if (closed) sweep = -2 * Math.PI;
      } else {
        if (sweep <= EPS) sweep += 2 * Math.PI;
        if (closed) sweep = 2 * Math.PI;
      }
      const maxStep = Math.min(
        tol < r ? 2 * Math.acos(1 - tol / r) : Math.PI / 2,
        MAX_SEGMENT_DEG * Math.PI / 180
      );
      const n = Math.max(1, Math.ceil(Math.abs(sweep) / maxStep));
      const pts = [];
      for (let k = 1; k <= n; k++) {
        const f = k / n;
        if (k === n) { pts.push({ x: ex, y: ey, z: ez }); break; }
        const a = a0 + sweep * f;
        pts.push({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a), z: sz + (ez - sz) * f });
      }
      return pts;
    },

    /**
     * Replaces every ARC_CW / ARC_CCW in the plans by LINEAR moves, in
     * place. `cursor` is the position before the first command and is
     * carried across plans (a plan with a known entryPoint restarts it
     * there when `resetAtEntry`). An arc whose start is unknown is left
     * as it is.
     * @returns {number} arcs replaced
     */
    linearizeArcs(plans, cursor = null, { resetAtEntry = false, tol = ARC_TOLERANCE } = {}) {
      const MC = ROOT.MotionCommand;
      let pos = cursor ? { x: cursor.x ?? null, y: cursor.y ?? null, z: cursor.z ?? null } : { x: null, y: null, z: null };
      let replaced = 0;
      for (const plan of plans || []) {
        if (resetAtEntry && plan.metadata?.entryPoint) {
          const e = plan.metadata.entryPoint;
          pos = { x: e.x ?? pos.x, y: e.y ?? pos.y, z: e.z ?? pos.z };
        }
        if (!plan.commands?.some((c) => c.type === 'ARC_CW' || c.type === 'ARC_CCW')) {
          for (const c of plan.commands || []) {
            if (c.x != null) pos.x = c.x;
            if (c.y != null) pos.y = c.y;
            if (c.z != null) pos.z = c.z;
          }
          continue;
        }
        const out = [];
        for (const c of plan.commands) {
          const isArc = c.type === 'ARC_CW' || c.type === 'ARC_CCW';
          const ex = c.x ?? pos.x, ey = c.y ?? pos.y, ez = c.z ?? pos.z;
          if (isArc && pos.x != null && pos.y != null && ex != null && ey != null) {
            const cx = pos.x + (c.i || 0), cy = pos.y + (c.j || 0);
            const pts = this.arcPoints(pos.x, pos.y, pos.z ?? ez ?? 0, ex, ey, ez ?? pos.z ?? 0, cx, cy, c.type === 'ARC_CW', tol);
            for (const p of pts) {
              const cmd = new MC('LINEAR', { x: p.x, y: p.y, z: (ez == null && pos.z == null) ? null : p.z, a: c.a }, { feed: c.f });
              if (c.comment) cmd.comment = c.comment;
              out.push(cmd);
            }
            replaced++;
          } else {
            out.push(c);
          }
          pos = { x: ex, y: ey, z: ez };
        }
        plan.commands = out;
      }
      if (cursor) Object.assign(cursor, pos);
      return replaced;
    },

    /** Swaps x and y on a point in place (null-safe). */
    swapPoint(p) {
      if (!p) return;
      const t = p.x; p.x = p.y; p.y = t;
    },

    /**
     * Turns translated 2.5D plans (machine X/Y, Z below the surface) into
     * developed-space plans the rotary pipeline converts at export.
     * @param {Array<ToolpathPlan>} plans
     * @param {{refRadius:number, axisKind:'x'|'y'}} wrap
     */
    toDeveloped(plans, wrap) {
      if (!plans?.length || !(wrap?.refRadius > 0)) return plans;
      this.linearizeArcs(plans, null, { resetAtEntry: true });
      const swap = wrap.axisKind === 'y';
      for (const plan of plans) {
        if (swap) {
          for (const c of plan.commands) {
            const t = c.x; c.x = c.y; c.y = t;
            if (c.type === 'ARC_CW' || c.type === 'ARC_CCW') {
              // A reflection: swap the centre offsets and the turning sense.
              const ti = c.i; c.i = c.j; c.j = ti;
              c.type = c.type === 'ARC_CW' ? 'ARC_CCW' : 'ARC_CW';
            }
          }
          const m = plan.metadata || {};
          const seen = new Set();
          for (const p of [m.entryPoint, m.exitPoint, m.center, m.optimization?.optimizedEntryPoint]) {
            if (p && !seen.has(p)) { seen.add(p); this.swapPoint(p); }
          }
          if (m.boundingBox) {
            const b = m.boundingBox;
            m.boundingBox = { minX: b.minY, maxX: b.maxY, minY: b.minX, maxY: b.maxX };
          }
        }
        plan.metadata.developedSpace = true;
        plan.metadata.refRadius = wrap.refRadius;
        plan.metadata.stockStartRadius = wrap.refRadius;
        plan.metadata.rotaryAxisKind = swap ? 'y' : 'x';
        plan.metadata.rotaryWrapped = true;
        // A circle is no longer a circle on the developed strip once its
        // arcs are segments; keep the helix-entry logic from treating it
        // as one.
        plan.metadata.isSimpleCircle = false;
      }
      return plans;
    },

    /** Developed arc extent (max y - min y) of the plans' moves, in mm. */
    arcSpan(plans) {
      let lo = Infinity, hi = -Infinity;
      for (const plan of plans || []) {
        for (const c of plan.commands || []) {
          if (c.y == null) continue;
          if (c.y < lo) lo = c.y;
          if (c.y > hi) hi = c.y;
        }
        const e = plan.metadata?.entryPoint;
        if (e && e.y != null) { if (e.y < lo) lo = e.y; if (e.y > hi) hi = e.y; }
      }
      return hi >= lo ? hi - lo : 0;
    },

    /**
     * Rotary angle in degrees for a developed arc coordinate:
     * angle = arc / (π·D) × 360.
     */
    angleFor(arc, diameter) {
      return arc / (Math.PI * diameter) * 360;
    },
  };

  ROOT.RotaryWrap = RotaryWrap;
  if (typeof module !== 'undefined' && module.exports) module.exports = RotaryWrap;
})();
