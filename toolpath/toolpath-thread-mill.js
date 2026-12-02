/*!
 * @file        toolpath/toolpath-thread-mill.js
 * @description Helical bore and single-point thread milling paths.
 *              Pure geometry: returns machine-frame motion descriptors
 *              (absolute X/Y/Z, I/J relative to each arc start). Helices
 *              are split into arcs of at most 90° so every controller's
 *              radius check and the arc linearizer stay well-conditioned.
 * @license     AGPL-3.0-or-later
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const ROOT = globalThis;
  const TAU = Math.PI * 2;
  const MAX_STEP = Math.PI / 2;

  /**
   * Rotation sense and climb direction.
   * Climb with an M3 (clockwise) spindle: internal walls CCW, external CW.
   * A right-hand helix rises when it turns CCW seen from +Z.
   * @returns {{ccw:boolean, upward:boolean}}
   */
  function threadDirection({ internal = true, rightHand = true, climb = true }) {
    const ccw = internal ? climb : !climb;
    const upward = rightHand ? ccw : !ccw;
    return { ccw, upward };
  }

  /**
   * Appends helix arcs on a circle from angle a0, z0 to z1 at the given
   * pitch (mm per turn). Returns the final angle.
   */
  function helix(out, c, R, a0, z0, z1, pitch, ccw, feed) {
    const turns = Math.abs(z1 - z0) / pitch;
    const total = turns * TAU;
    const steps = Math.max(1, Math.ceil(total / MAX_STEP - 1e-9));
    const dir = ccw ? 1 : -1;
    let ang = a0;
    let px = c.x + R * Math.cos(a0), py = c.y + R * Math.sin(a0);
    for (let k = 1; k <= steps; k++) {
      const next = a0 + dir * total * k / steps;
      const x = c.x + R * Math.cos(next), y = c.y + R * Math.sin(next);
      const z = z0 + (z1 - z0) * k / steps;
      out.push({ type: ccw ? 'ARC_CCW' : 'ARC_CW', x, y, z, i: c.x - px, j: c.y - py, f: feed });
      px = x; py = y; ang = next;
    }
    return ang;
  }

  /** A full flat circle at z, as four quarter arcs. */
  function circle(out, c, R, a0, z, ccw, feed) {
    const dir = ccw ? 1 : -1;
    let px = c.x + R * Math.cos(a0), py = c.y + R * Math.sin(a0);
    for (let k = 1; k <= 4; k++) {
      const next = a0 + dir * MAX_STEP * k;
      const x = c.x + R * Math.cos(next), y = c.y + R * Math.sin(next);
      out.push({ type: ccw ? 'ARC_CCW' : 'ARC_CW', x, y, z, i: c.x - px, j: c.y - py, f: feed });
      px = x; py = y;
    }
  }

  /**
   * Half-circle approach between p (center of the hole, or a point outside
   * a boss) and s on the cutting circle: tangent to the circle at s, so the
   * cutter never dwells against the wall. `sense` is that semicircle's
   * own rotation (true = CCW).
   */
  function semicircle(out, from, to, z, sense, feed) {
    const m = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
    out.push({ type: sense ? 'ARC_CCW' : 'ARC_CW', x: to.x, y: to.y, z, i: m.x - from.x, j: m.y - from.y, f: feed });
  }

  /**
   * @param {Object} o
   * @param {{x,y}} o.center   hole/boss center, machine frame
   * @param {string} o.mode     'bore' | 'thread'
   * @param {number} o.toolRadius
   * @param {number} o.topZ     surface Z
   * @param {number} o.bottomZ  final depth Z (below topZ)
   * @param {number} o.pitch    mm per revolution
   * @param {number} [o.holeRadius]   bore: finished hole radius
   * @param {number} [o.majorDiameter] thread
   * @param {number} [o.threadDepth]   thread: radial depth
   * @param {number} [o.passes=1]      thread: radial passes
   * @param {boolean} [o.internal=true]
   * @param {boolean} [o.rightHand=true]
   * @param {boolean} [o.climb=true]
   * @param {number} o.feed
   * @param {number} o.plungeFeed
   * @returns {{entry:{x,y,z}, commands:Array, exit:{x,y,z}, radius:number}|{error:string}}
   */
  function build(o) {
    const c = o.center;
    const rt = o.toolRadius;
    const feed = o.feed, plunge = o.plungeFeed || o.feed;
    const topZ = o.topZ, bottomZ = o.bottomZ;
    if (!(o.pitch > 0)) return { error: 'pitch' };
    if (!(topZ > bottomZ)) return { error: 'depth' };
    const out = [];

    if (o.mode === 'bore') {
      const R = o.holeRadius - rt;
      if (!(R > 1e-4)) return { error: 'toolTooLarge' };
      const ccw = o.climb !== false; // internal wall: climb = CCW
      const a0 = 0;
      const start = { x: c.x + R, y: c.y };
      // Enter at the surface on the circle, spiral down, clean the floor
      // ring, then step to the center so the retract leaves no mark.
      const end = helix(out, c, R, a0, topZ, bottomZ, o.pitch, ccw, feed);
      circle(out, c, R, end, bottomZ, ccw, feed);
      const p = { x: c.x + R * Math.cos(end), y: c.y + R * Math.sin(end) };
      semicircle(out, p, c, bottomZ, ccw, feed);
      return { entry: { ...start, z: topZ }, commands: out, exit: { x: c.x, y: c.y, z: bottomZ }, radius: R };
    }

    // Thread
    const internal = o.internal !== false;
    const major = o.majorDiameter;
    const depth = o.threadDepth;
    if (!(major > 0) || !(depth > 0)) return { error: 'thread' };
    const passes = Math.max(1, Math.round(o.passes || 1));
    const { ccw, upward } = threadDirection({ internal, rightHand: o.rightHand !== false, climb: o.climb !== false });
    const zFrom = upward ? bottomZ : topZ;
    const zTo = upward ? topZ : bottomZ;
    const radii = [];
    for (let k = 1; k <= passes; k++) {
      const frac = k / passes;
      radii.push(internal ? major / 2 - depth * (1 - frac) - rt : major / 2 - depth * frac + rt);
    }
    if (internal && !(radii[0] > 1e-4)) return { error: 'toolTooLarge' };
    // Approach point: hole center (internal) or a clearance point outside
    // the boss, on the start angle's ray (external).
    const a0 = 0;
    const away = (R) => (internal ? { x: c.x, y: c.y } : { x: c.x + R + 2 * rt, y: c.y });
    const firstApproach = away(radii[0]);
    for (let p = 0; p < radii.length; p++) {
      const R = radii[p];
      const approach = away(R);
      const s = { x: c.x + R * Math.cos(a0), y: c.y + R * Math.sin(a0) };
      // Back to the start Z for every later pass (inside the bore / clear
      // of the boss). The first pass starts there already.
      if (p > 0) out.push({ type: 'LINEAR', x: approach.x, y: approach.y, z: zFrom, f: plunge });
      // Internal: the semicircle turns with the helix. External: against it.
      semicircle(out, approach, s, zFrom, internal ? ccw : !ccw, feed);
      const endAng = helix(out, c, R, a0, zFrom, zTo, o.pitch, ccw, feed);
      const e = { x: c.x + R * Math.cos(endAng), y: c.y + R * Math.sin(endAng) };
      const exitTo = internal ? { x: c.x, y: c.y } : { x: c.x + (R + 2 * rt) * Math.cos(endAng), y: c.y + (R + 2 * rt) * Math.sin(endAng) };
      semicircle(out, e, exitTo, zTo, internal ? ccw : !ccw, feed);
      if (!internal && p < radii.length - 1) {
        // Swing back to the clearance point at the start angle, outside the boss.
        out.push({ type: 'LINEAR', x: exitTo.x, y: exitTo.y, z: topZ + 0.5, f: plunge });
        out.push({ type: 'LINEAR', x: away(radii[p + 1]).x, y: away(radii[p + 1]).y, z: topZ + 0.5, f: feed });
      }
    }
    const last = out[out.length - 1];
    return { entry: { ...firstApproach, z: zFrom }, commands: out, exit: { x: last.x, y: last.y, z: last.z }, radius: radii[radii.length - 1] };
  }

  const ThreadMillPath = { build, threadDirection, helix };
  ROOT.ThreadMillPath = ThreadMillPath;
  if (typeof module !== 'undefined' && module.exports) module.exports = ThreadMillPath;
})();
