/*!
 * @file        toolpath/toolpath-time-estimator.js
 * @description Machining time estimate with a trapezoidal velocity profile
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/*
 * The machine does not jump to the programmed feed: it accelerates, cruises
 * and brakes, and it slows at every corner. On short PCB segments the cruise
 * phase often never happens, so distance / feed under-reads by a wide
 * margin. This estimator plans the job the way a Grbl-class controller does:
 *
 * 1. Every motion command becomes a block with a length, a target speed and
 *    entry/exit directions (arcs use their tangents and true arc length).
 * 2. A junction speed limit is set between consecutive blocks from the angle
 *    between them: full speed through a straight joint, zero on a reversal.
 *    Arcs are additionally capped by centripetal acceleration (v^2 / r <= a).
 * 3. A backward then forward pass makes every junction reachable within the
 *    acceleration limit (the classic look-ahead planner).
 * 4. Each block is timed as a trapezoid (or a triangle when it is too short
 *    to reach cruise speed).
 *
 * Inverse-time (G93) rotary blocks keep their programmed duration and act as
 * full stops for the planner. Canned drilling cycles are expanded into their
 * rapid / feed / retract legs. Dwell adds its seconds and stops the machine.
 */
(function() {
  'use strict';

  const ROOT = globalThis;
  const EPS = 1e-9;

  /** Seconds for one block: length L (mm), entry v0, exit v1, cruise vmax (mm/s), accel a (mm/s²). */
  function trapezoidTime(L, v0, v1, vmax, a) {
    if (!(L > EPS)) return 0;
    if (!(a > 0)) return L / vmax;
    vmax = Math.max(vmax, EPS);
    v0 = Math.min(v0, vmax);
    v1 = Math.min(v1, vmax);
    const dAcc = (vmax * vmax - v0 * v0) / (2 * a);
    const dDec = (vmax * vmax - v1 * v1) / (2 * a);
    if (dAcc + dDec <= L) {
      return (vmax - v0) / a + (vmax - v1) / a + (L - dAcc - dDec) / vmax;
    }
    // Triangle: never reaches cruise. Peak speed from both ramps meeting.
    const vp = Math.sqrt(Math.max((2 * a * L + v0 * v0 + v1 * v1) / 2, 0));
    return Math.max(vp - v0, 0) / a + Math.max(vp - v1, 0) / a;
  }

  /** Unit vector, or null for a zero-length one. */
  function unit(x, y, z) {
    const n = Math.hypot(x, y, z);
    return n > EPS ? [x / n, y / n, z / n] : null;
  }

  /**
   * Junction speed limit between two blocks, Grbl's junction-deviation
   * model: v = sqrt(a · δ · s / (1 − s)), s = sin(θ/2), θ the angle
   * between the reversed incoming and the outgoing direction. A straight
   * joint is limited only by the two blocks' speeds; a reversal stops.
   */
  function junctionLimit(dirOut, dirIn, vPrev, vNext, a, deviation) {
    if (!dirOut || !dirIn) return 0;
    const vCap = Math.min(vPrev, vNext);
    const cosTheta = -(dirOut[0] * dirIn[0] + dirOut[1] * dirIn[1] + dirOut[2] * dirIn[2]);
    if (cosTheta > 0.999999) return 0; // reversal
    if (cosTheta < -0.999999 || !(a > 0)) return vCap; // straight through
    const s = Math.sqrt(Math.max(0.5 * (1 - cosTheta), 0));
    return Math.min(vCap, Math.sqrt(a * deviation * s / (1 - s)));
  }

  class ToolpathTimeEstimator {
    /**
     * @param {Object} opts
     * @param {number} opts.acceleration mm/s² (≤0 = constant-speed model)
     * @param {number} opts.rapidFeed mm/min for G0 / retracts
     * @param {number} [opts.defaultFeed=100] mm/min when a feed move carries no F
     * @param {number} [opts.refRadius=0] rotary reference radius (A in degrees)
     */
    constructor(opts = {}) {
      this.accel = Number.isFinite(opts.acceleration) ? opts.acceleration : 500;
      this.rapid = (opts.rapidFeed > 0 ? opts.rapidFeed : 1000) / 60;
      this.defaultFeed = (opts.defaultFeed > 0 ? opts.defaultFeed : 100) / 60;
      this.refRadius = opts.refRadius || 0;
      // Grbl's $11 default; how far the path may deviate at a corner.
      this.deviation = opts.junctionDeviation > 0 ? opts.junctionDeviation : 0.01;
      this.reset(opts.startPos);
    }

    reset(startPos) {
      this.pos = { x: 0, y: 0, z: 0, a: 0, ...(startPos || {}) };
      this.blocks = [];
      this.totalDistance = 0;
      this.feedMode = 'G94';
    }

    /** Fixed-duration event that stops the machine (dwell, G93 block). */
    pushStop(seconds, owner) {
      this.blocks.push({ fixed: Math.max(seconds, 0), owner, L: 0, v: 0, dirIn: null, dirOut: null });
    }

    /** One straight block from the current position to `to`. */
    pushLine(to, speed, owner) {
      const p = this.pos;
      const dx = to.x - p.x;
      const dy = to.y - p.y;
      const dz = to.z - p.z;
      let dArc = 0;
      if (this.refRadius > 0 && to.a !== p.a) {
        const rTip = Math.max(this.refRadius + (p.z + to.z) / 2, 0);
        dArc = (to.a - p.a) * Math.PI / 180 * rTip;
      }
      const L = Math.sqrt(dx * dx + dy * dy + dz * dz + dArc * dArc);
      this.pos = { ...to };
      if (L <= EPS) return;
      this.totalDistance += L;
      const dir = unit(dx, dy, dz + 0) || unit(dArc, 0, 0);
      this.blocks.push({ L, v: speed, dirIn: dir, dirOut: dir, owner });
    }

    /** XY arc with optional helical Z, I/J relative to the start. */
    pushArc(to, i, j, clockwise, speed, owner) {
      const p = this.pos;
      const cx = p.x + (i || 0);
      const cy = p.y + (j || 0);
      const r = Math.hypot(p.x - cx, p.y - cy);
      let a0 = Math.atan2(p.y - cy, p.x - cx);
      let a1 = Math.atan2(to.y - cy, to.x - cx);
      let sweep = clockwise ? a0 - a1 : a1 - a0;
      while (sweep <= EPS) sweep += 2 * Math.PI;
      const dz = to.z - p.z;
      const planar = r * sweep;
      const L = Math.hypot(planar, dz);
      this.pos = { ...to };
      if (L <= EPS || r <= EPS) return;
      this.totalDistance += L;
      const sgn = clockwise ? -1 : 1;
      const tangent = (ang) => unit(-Math.sin(ang) * sgn * planar, Math.cos(ang) * sgn * planar, dz);
      // Centripetal cap: v² / r ≤ a.
      const vArc = this.accel > 0 ? Math.min(speed, Math.sqrt(this.accel * r)) : speed;
      this.blocks.push({ L, v: vArc, dirIn: tangent(a0), dirOut: tangent(a1), owner });
    }

    /** Adds one MotionCommand (toolpath-primitives) from a plan. */
    addCommand(cmd, owner, plan) {
      const p = this.pos;
      const to = {
        x: cmd.x ?? p.x,
        y: cmd.y ?? p.y,
        z: cmd.z ?? p.z,
        a: cmd.a ?? p.a,
      };
      const isRapid = cmd.type === 'RAPID' || cmd.type === 'RETRACT';
      const speed = isRapid ? this.rapid : (cmd.f > 0 ? cmd.f / 60 : this.defaultFeed);
      switch (cmd.type) {
        case 'DWELL':
          this.pushStop(cmd.dwell || 0, owner);
          return;
        case 'ARC_CW':
        case 'ARC_CCW':
          this.pushArc(to, cmd.i, cmd.j, cmd.type === 'ARC_CW', speed, owner);
          return;
        case 'CANNED_SIMPLE':
        case 'CANNED_PECK': {
          // Position over the hole at the current height, rapid to R,
          // feed to depth (pecks retract to R between steps), rapid out.
          const r = Number.isFinite(cmd.retract) ? cmd.retract : p.z;
          const startZ = p.z;
          const holeFeed = cmd.f > 0 ? cmd.f / 60 : this.defaultFeed;
          this.pushLine({ ...to, z: startZ }, this.rapid, owner);
          this.pushLine({ ...to, z: r }, this.rapid, owner);
          const depth = Math.max(r - to.z, 0);
          const peck = cmd.type === 'CANNED_PECK' && cmd.peckDepth > 0 ? cmd.peckDepth : depth;
          let reached = r;
          while (reached - to.z > EPS) {
            const next = Math.max(reached - peck, to.z);
            if (reached !== r) this.pushLine({ ...to, z: reached }, this.rapid, owner); // back down to last depth
            this.pushLine({ ...to, z: next }, holeFeed, owner);
            reached = next;
            if (reached - to.z > EPS) this.pushLine({ ...to, z: r }, this.rapid, owner);
          }
          if (cmd.dwell) this.pushStop(cmd.dwell, owner);
          this.pushLine({ ...to, z: r }, this.rapid, owner);
          return;
        }
        default: {
          if (plan?.metadata?.rotaryInverseTime === true && !isRapid && cmd.f > 0) {
            // G93: F is 1 / duration in minutes. Count the distance, keep
            // the programmed duration.
            const count = this.blocks.length;
            this.pushLine(to, 1, owner);
            this.blocks.length = count;
            this.pushStop(60 / cmd.f, owner);
            return;
          }
          this.pushLine(to, speed, owner);
        }
      }
    }

    /**
     * Plans junction speeds and times every block.
     * @returns {{total:number, byOwner:Map<string,number>}}
     */
    finish() {
      const blocks = this.blocks;
      const n = blocks.length;
      const a = this.accel;
      // Junction limits: entry[k] is the speed at the start of block k.
      const entry = new Float64Array(n + 1);
      for (let k = 1; k < n; k++) {
        const prev = blocks[k - 1];
        const next = blocks[k];
        entry[k] = prev.fixed !== undefined || next.fixed !== undefined
          ? 0
          : junctionLimit(prev.dirOut, next.dirIn, prev.v, next.v, a, this.deviation);
      }
      entry[0] = 0;
      entry[n] = 0;
      if (a > 0) {
        // Backward: each block must be able to brake to its exit.
        for (let k = n - 1; k >= 0; k--) {
          const b = blocks[k];
          if (b.fixed !== undefined) continue;
          entry[k] = Math.min(entry[k], Math.sqrt(entry[k + 1] * entry[k + 1] + 2 * a * b.L));
        }
        // Forward: each block can only accelerate so much from its entry.
        for (let k = 0; k < n; k++) {
          const b = blocks[k];
          if (b.fixed !== undefined) continue;
          entry[k + 1] = Math.min(entry[k + 1], Math.sqrt(entry[k] * entry[k] + 2 * a * b.L));
        }
      }
      let total = 0;
      const byOwner = new Map();
      for (let k = 0; k < n; k++) {
        const b = blocks[k];
        const t = b.fixed !== undefined
          ? b.fixed
          : a > 0
            ? trapezoidTime(b.L, entry[k], entry[k + 1], b.v, a)
            : b.L / Math.max(b.v, EPS);
        total += t;
        if (b.owner != null) byOwner.set(b.owner, (byOwner.get(b.owner) || 0) + t);
      }
      return { total, byOwner };
    }

    /**
     * Estimates machine-ready plans (MachineProcessor output). Synthetic
     * link plans (connection / entry / retract / final / init) are charged
     * to the real operation they serve: the next one, or the last one for
     * trailing links.
     * @returns {{estimatedTime:number, totalDistance:number, perOperation:Object<string,number>}}
     */
    static estimatePlans(plans, opts = {}) {
      const est = new ToolpathTimeEstimator({
        ...opts,
        refRadius: plans.find(p => p.metadata?.refRadius > 0)?.metadata.refRadius || 0,
      });
      const isReal = (p) => p.metadata?.synthetic !== true && !ToolpathTimeEstimator.SYNTHETIC_IDS.has(p.operationId);
      const owners = new Array(plans.length);
      let pending = [];
      let last = null;
      plans.forEach((p, idx) => {
        if (isReal(p)) {
          for (const k of pending) owners[k] = p.operationId;
          pending = [];
          owners[idx] = last = p.operationId;
        } else pending.push(idx);
      });
      for (const k of pending) owners[k] = last;
      plans.forEach((plan, idx) => {
        for (const cmd of plan.commands) est.addCommand(cmd, owners[idx], plan);
      });
      const { total, byOwner } = est.finish();
      const perOperation = {};
      for (const [id, t] of byOwner) if (id != null) perOperation[id] = t;
      return { estimatedTime: total, totalDistance: est.totalDistance, perOperation };
    }

    /** h:mm:ss (or m:ss under an hour). */
    static format(seconds) {
      if (!Number.isFinite(seconds) || seconds < 0) return '--:--';
      const s = Math.round(seconds);
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      const sec = String(s % 60).padStart(2, '0');
      return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
    }
  }

  ToolpathTimeEstimator.SYNTHETIC_IDS = new Set(['init', 'connection', 'entry', 'retract', 'final', 'depth_plunge', 'index', 'link']);
  ToolpathTimeEstimator.trapezoidTime = trapezoidTime;

  ROOT.ToolpathTimeEstimator = ToolpathTimeEstimator;
  if (typeof module !== 'undefined' && module.exports) module.exports = ToolpathTimeEstimator;
})();
