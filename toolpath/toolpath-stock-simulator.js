/*!
 * @file        toolpath/toolpath-stock-simulator.js
 * @description Heightmap (Z-buffer) stock-removal simulation and toolpath
 *              collision checks. Pure math: no DOM, no THREE - the 3D layer
 *              (renderer3d-stock-sim.js) draws what this computes, and the
 *              Export Manager runs it headless for its collision summary.
 *
 *              The stock is a grid of top-surface heights over its XY
 *              footprint. Every cutting move stamps the tool's tip profile
 *              (ToolProfile.h) along its path and lowers the cells it
 *              reaches. Moves are timed with the same rule Simulator3D uses
 *              (dist / feed · 60, rapids at the machine rapid rate), so the
 *              heightmap can follow the 3D playback scrubber by time.
 *
 *              Collisions found while stamping, in move order:
 *               - rapid:      a G0 whose tool body passes below the stock
 *                             surface as it stands at that moment
 *               - flute:      a cut deeper below the stock top than the
 *                             tool's cuttingLength (shank rubbing)
 *               - belowStock: a cut below the stock bottom, beyond the
 *                             spoilboard allowance a through-cut gets
 *
 *              Rotary (developed) and indexed 3+1 plans are not simulated:
 *              their frame is a cylinder/prism, not a slab.
 * @license     AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const ROOT = (typeof globalThis !== 'undefined') ? globalThis : self;

  // Same fallbacks as Simulator3D, so both timelines agree.
  const DEFAULT_CUT_FEED = 150;
  const DEFAULT_RAPID_FEED = 1500;
  const MAX_CELLS = 2000000;
  const MIN_RESOLUTION = 0.02;
  const ARC_CHORD = 0.25; // mm per tessellated arc step
  const THROUGH_ALLOWANCE = 1.0; // mm a through-cut may enter the spoilboard
  const BOTTOM_TOLERANCE = 0.05; // mm for work that is not a through-cut
  const SURFACE_TOLERANCE = 0.02; // mm a rapid may graze before it counts
  const MAX_RECORDED = 500;

  // ──────────────────────────────────────────────────────────────────────
  // Move list (struct of arrays: relief jobs reach millions of moves)
  // ──────────────────────────────────────────────────────────────────────

  class MoveList {
    constructor(capacity = 1024) {
      this.length = 0;
      this._alloc(capacity);
    }

    _alloc(capacity) {
      const grow = (old, Type) => {
        const next = new Type(capacity);
        if (old) next.set(old.subarray(0, this.length));
        return next;
      };
      this.x1 = grow(this.x1, Float64Array); this.y1 = grow(this.y1, Float64Array); this.z1 = grow(this.z1, Float64Array);
      this.x2 = grow(this.x2, Float64Array); this.y2 = grow(this.y2, Float64Array); this.z2 = grow(this.z2, Float64Array);
      this.t1 = grow(this.t1, Float64Array);
      this.rapid = grow(this.rapid, Uint8Array);
      this.plan = grow(this.plan, Int32Array);
      this.capacity = capacity;
    }

    push(x1, y1, z1, x2, y2, z2, rapid, t1, plan) {
      if (this.length === this.capacity) this._alloc(this.capacity * 2);
      const i = this.length++;
      this.x1[i] = x1; this.y1[i] = y1; this.z1[i] = z1;
      this.x2[i] = x2; this.y2[i] = y2; this.z2[i] = z2;
      this.rapid[i] = rapid ? 1 : 0;
      this.t1[i] = t1;
      this.plan[i] = plan;
    }
  }

  /**
   * Machine-ready plans → timed straight moves, mirroring walkPlans()
   * (renderer3d-toolpath.js) for the Cartesian case. The first move from
   * the unknown start position is timed (so the clock matches the 3D
   * playback) but carries plan -1 and is never stamped or checked.
   * @returns {{moves: MoveList, duration: number, unsupported: boolean}}
   */
  function flattenPlans(plans, { rapidFeed = DEFAULT_RAPID_FEED } = {}) {
    const moves = new MoveList();
    const pos = { x: 0, y: 0, z: 0 };
    let known = false;
    let t = 0;
    let unsupported = false;

    const seg = (x, y, z, rapid, feed, planIndex) => {
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
      if (x === pos.x && y === pos.y && z === pos.z) return;
      const dist = Math.hypot(x - pos.x, y - pos.y, z - pos.z);
      const f = rapid ? rapidFeed : (feed || DEFAULT_CUT_FEED);
      t += f > 0 ? (dist / f) * 60 : 0;
      moves.push(pos.x, pos.y, pos.z, x, y, z, rapid, t, known ? planIndex : -1);
      known = true;
      pos.x = x; pos.y = y; pos.z = z;
    };

    (plans || []).forEach((plan, planIndex) => {
      const m = plan?.metadata;
      if (m && (m.developedSpace === true || m.indexedApothem != null)) {
        unsupported = true;
        return;
      }
      for (const cmd of plan?.commands || []) {
        const tx = cmd.x ?? pos.x;
        const ty = cmd.y ?? pos.y;
        const tz = cmd.z ?? pos.z;
        switch (cmd.type) {
          case 'RAPID':
          case 'RETRACT':
            seg(tx, ty, tz, true, 0, planIndex);
            break;
          case 'DWELL':
            break;
          case 'CANNED_SIMPLE':
          case 'CANNED_PECK': {
            const retract = cmd.retract ?? pos.z;
            seg(tx, ty, retract, true, 0, planIndex);
            seg(tx, ty, tz, false, cmd.f, planIndex);
            seg(tx, ty, retract, true, 0, planIndex);
            break;
          }
          case 'ARC_CW':
          case 'ARC_CCW': {
            const sx = pos.x, sy = pos.y, sz = pos.z;
            const cx = sx + (cmd.i || 0), cy = sy + (cmd.j || 0);
            const r = Math.hypot(cmd.i || 0, cmd.j || 0);
            if (r < 1e-9) { seg(tx, ty, tz, false, cmd.f, planIndex); break; }
            const a0 = Math.atan2(sy - cy, sx - cx);
            const a1 = Math.atan2(ty - cy, tx - cx);
            let sweep = a1 - a0;
            if (cmd.type === 'ARC_CW') { if (sweep >= -1e-9) sweep -= 2 * Math.PI; }
            else if (sweep <= 1e-9) sweep += 2 * Math.PI;
            if (Math.hypot(tx - sx, ty - sy) < 1e-6 && Math.abs(sweep) < 1e-6) {
              sweep = cmd.type === 'ARC_CW' ? -2 * Math.PI : 2 * Math.PI;
            }
            const steps = Math.min(720, Math.max(2, Math.ceil(Math.abs(sweep) * r / ARC_CHORD)));
            for (let s = 1; s <= steps; s++) {
              const a = a0 + sweep * s / steps;
              seg(s === steps ? tx : cx + r * Math.cos(a),
                  s === steps ? ty : cy + r * Math.sin(a),
                  sz + (tz - sz) * s / steps, false, cmd.f, planIndex);
            }
            break;
          }
          default:
            seg(tx, ty, tz, false, cmd.f, planIndex);
        }
      }
    });
    return { moves, duration: t, unsupported };
  }

  // ──────────────────────────────────────────────────────────────────────
  // Tool profiles
  // ──────────────────────────────────────────────────────────────────────

  /**
   * h(d) profile for a plan's tool. Library geometry (angle, tip, corner)
   * wins over the plan's bare diameter; ToolProfile is used when loaded,
   * with a flat/ball fallback so the engine runs on its own (node tests).
   * @param {Object} tool plan.metadata.tool
   * @param {?Object} record tools.json entry for tool.id
   * @param {number} maxEngagement depth a V-bit's reach is derived for
   */
  function profileFor(tool, record, maxEngagement) {
    const g = record?.geometry || {};
    const type = record?.type || tool?.type || 'flat';
    const diameter = Math.max(0.01, tool?.diameter || g.diameter || 1);
    const TP = ROOT.ToolProfile;
    const fallback = () => {
      const r = diameter / 2;
      if (type === 'ball') return { kernelRadius: r, h: d => (d >= r ? r : r - Math.sqrt(Math.max(0, r * r - d * d))) };
      return { kernelRadius: r, h: () => 0 };
    };
    if (!TP) return fallback();
    try {
      switch (type) {
        case 'ball': return TP.make('ball', { toolDiameter: diameter });
        case 'bull': return TP.make('bull', { toolDiameter: diameter, cornerRadius: g.cornerRadius || 0 });
        case 'vbit':
          if (g.angle > 0) {
            return TP.make('vbit', { angleDeg: g.angle, tipDiameter: g.tipDiameter || 0, maxEngagement: Math.max(0.1, maxEngagement) });
          }
          break;
        case 'taperedBall':
          if (g.halfAngle > 0 && g.tipDiameter > 0) {
            return TP.make('taperedBall', { angleDeg: g.halfAngle, tipDiameter: g.tipDiameter, maxEngagement: Math.max(0.1, maxEngagement) });
          }
          break;
      }
      return TP.make('flat', { toolDiameter: diameter });
    } catch (e) {
      return fallback();
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Simulation
  // ──────────────────────────────────────────────────────────────────────

  class StockSimulation {
    /**
     * @param {Object} o
     * @param {Array} o.plans machine-ready plans
     * @param {{minX, minY, maxX, maxY}} o.bounds stock footprint AABB, machine frame
     * @param {?function(number, number): boolean} [o.inside] exact footprint test
     * @param {number} o.topZ stock top surface (machine Z)
     * @param {number} o.bottomZ stock bottom
     * @param {number} [o.resolution] cell size mm; 0/absent = auto
     * @param {number} [o.rapidFeed]
     * @param {function(string): ?Object} [o.toolLookup] tool id → library record
     * @param {function(string): ?{cutsThrough: boolean}} [o.opInfo] operationId → facts
     * @param {number} [o.maxCells]
     */
    constructor(o) {
      this.plans = o.plans || [];
      this.topZ = o.topZ;
      this.bottomZ = o.bottomZ;
      this.opInfo = o.opInfo || (() => null);
      const flat = flattenPlans(this.plans, { rapidFeed: o.rapidFeed || DEFAULT_RAPID_FEED });
      this.moves = flat.moves;
      this.duration = flat.duration;
      this.unsupported = flat.unsupported;

      // Per-plan tool profile and cutting length.
      const thickness = Math.max(0.1, this.topZ - this.bottomZ);
      this.planTools = this.plans.map((plan) => {
        const tool = plan?.metadata?.tool || null;
        const record = tool?.id && o.toolLookup ? o.toolLookup(tool.id) : null;
        const profile = profileFor(tool, record, thickness + 1);
        const cuttingLength = record?.geometry?.cuttingLength > 0 ? record.geometry.cuttingLength : null;
        const info = this.opInfo(plan?.operationId) || {};
        return { profile, cuttingLength, cutsThrough: !!info.cutsThrough, label: info.label || null, cutWidth: Infinity };
      });
      // Width each plan actually cuts: a V-bit's kernel spans its whole
      // flank, but a 0.05 mm isolation pass only opens a hairline groove.
      const deepest = new Float64Array(this.plans.length).fill(Infinity);
      const mv = this.moves;
      for (let k = 0; k < mv.length; k++) {
        if (mv.rapid[k]) continue;
        const p = mv.plan[k];
        const z = Math.min(mv.z1[k], mv.z2[k]);
        if (z < deepest[p]) deepest[p] = z;
      }
      this.planTools.forEach((t, p) => {
        if (!Number.isFinite(deepest[p])) return;
        const depth = Math.max(0, this.topZ - deepest[p]);
        const r = typeof t.profile?.radiusAtDepth === 'function'
          ? t.profile.radiusAtDepth(depth) : t.profile?.kernelRadius;
        if (r > 0) t.cutWidth = 2 * r;
      });

      // Grid: base resolution from the finest tool, then capped by cell count.
      const b = o.bounds;
      const w = Math.max(1e-6, b.maxX - b.minX), h = Math.max(1e-6, b.maxY - b.minY);
      let res = o.resolution > 0 ? o.resolution : StockSimulation.autoResolution(this.planTools);
      const maxCells = o.maxCells || MAX_CELLS;
      res = Math.max(res, MIN_RESOLUTION, Math.sqrt((w * h) / maxCells));
      this.resolution = res;
      this.nx = Math.max(1, Math.ceil(w / res));
      this.ny = Math.max(1, Math.ceil(h / res));
      this.minX = b.minX;
      this.minY = b.minY;
      // Cells outside the footprint are NaN: no stock there to cut or hit.
      this.base = new Float32Array(this.nx * this.ny);
      for (let j = 0; j < this.ny; j++) {
        const y = this.minY + (j + 0.5) * res;
        for (let i = 0; i < this.nx; i++) {
          const x = this.minX + (i + 0.5) * res;
          this.base[j * this.nx + i] = (!o.inside || o.inside(x, y)) ? this.topZ : NaN;
        }
      }
      this.heights = new Float32Array(this.base);
      this.reset();
    }

    /**
     * ~1/3 of the narrowest groove any plan cuts, between 0.03 mm (PCB
     * isolation) and 0.5 mm (router). The cell cap may still coarsen it.
     */
    static autoResolution(planTools) {
      let minD = Infinity;
      for (const t of planTools) {
        const w = Number.isFinite(t.cutWidth) ? t.cutWidth : 2 * (t.profile?.kernelRadius || Infinity);
        minD = Math.min(minD, w);
      }
      if (!Number.isFinite(minD)) return 0.5;
      return Math.min(0.5, Math.max(0.03, minD / 3));
    }

    reset() {
      this.heights.set(this.base);
      this.applied = 0; // moves [0, applied) are stamped
      this.time = 0;
      this.collisions = [];
      this.collisionCount = 0;
      this._flagged = new Set(); // "kind:plan" keys reported once per plan
      this._partialTime = null; // playback time a partial stamp reached
      this.version = (this.version || 0) + 1;
    }

    get done() { return this.applied >= this.moves.length; }

    heightAt(x, y) {
      const i = Math.floor((x - this.minX) / this.resolution);
      const j = Math.floor((y - this.minY) / this.resolution);
      if (i < 0 || j < 0 || i >= this.nx || j >= this.ny) return NaN;
      return this.heights[j * this.nx + i];
    }

    /** Stamps moves [applied, end). */
    applyRange(end) {
      end = Math.min(end, this.moves.length);
      for (let k = this.applied; k < end; k++) this._applyMove(k);
      if (end > this.applied) {
        this.applied = end;
        this.time = end > 0 ? this.moves.t1[end - 1] : 0;
        this.version++;
      }
    }

    /**
     * Brings the heightmap to playback time t: forward stamps the moves
     * finished by t, backward replays from the start.
     * @returns {boolean} whether the heightmap changed
     */
    syncTo(t) {
      const before = this.version;
      // A partial stamp of the move in progress cannot be undone either.
      if (t < (this._partialTime ?? -Infinity) || (this.applied > 0 && t < this.moves.t1[this.applied - 1])) this.reset();
      // First move whose end time is past t.
      const t1 = this.moves.t1;
      let lo = this.applied, hi = this.moves.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (t1[mid] <= t) lo = mid + 1; else hi = mid;
      }
      this.applyRange(lo);
      // The move in progress is cut up to the tool's current position, so a
      // long pass grows on screen instead of appearing when it ends.
      const k = this.applied;
      if (k < this.moves.length && this.moves.plan[k] >= 0 && !this.moves.rapid[k]) {
        const t0 = k > 0 ? t1[k - 1] : 0;
        const span = t1[k] - t0;
        const f = span > 1e-12 ? Math.min(1, Math.max(0, (t - t0) / span)) : 0;
        if (f > 0) {
          const m = this.moves, tool = this.planTools[m.plan[k]];
          this._stamp(tool.profile, m.x1[k], m.y1[k], m.z1[k],
            m.x1[k] + (m.x2[k] - m.x1[k]) * f, m.y1[k] + (m.y2[k] - m.y1[k]) * f, m.z1[k] + (m.z2[k] - m.z1[k]) * f);
          this._partialTime = t;
          this.version++;
        }
      }
      return this.version !== before;
    }

    /** Runs to the end in chunks, yielding between them. */
    async runToEnd({ chunk = 20000, onProgress = null, yieldFn = null } = {}) {
      const tick = yieldFn || (() => new Promise(r => setTimeout(r, 0)));
      while (!this.done) {
        this.applyRange(this.applied + chunk);
        onProgress?.(this.moves.length ? this.applied / this.moves.length : 1);
        if (!this.done) await tick();
      }
      return this.summary();
    }

    summary() {
      const byKind = { rapid: 0, flute: 0, belowStock: 0 };
      for (const c of this.collisions) byKind[c.kind]++;
      return {
        count: this.collisionCount,
        byKind,
        collisions: this.collisions,
        unsupported: this.unsupported,
        resolution: this.resolution,
        cells: this.nx * this.ny
      };
    }

    _record(kind, k, x, y, z, extra = {}) {
      const plan = this.moves.plan[k];
      // Depth problems repeat on every move of a plan: report the first.
      if (kind !== 'rapid') {
        const key = `${kind}:${plan}`;
        if (this._flagged.has(key)) return;
        this._flagged.add(key);
      }
      this.collisionCount++;
      if (this.collisions.length < MAX_RECORDED) {
        this.collisions.push({
          kind, moveIndex: k, planIndex: plan,
          operationId: this.plans[plan]?.operationId ?? null,
          x, y, z, ...extra
        });
      }
    }

    _applyMove(k) {
      const m = this.moves;
      const planIndex = m.plan[k];
      if (planIndex < 0) return;
      const tool = this.planTools[planIndex];
      if (!tool) return;
      const x1 = m.x1[k], y1 = m.y1[k], z1 = m.z1[k];
      const x2 = m.x2[k], y2 = m.y2[k], z2 = m.z2[k];
      if (m.rapid[k]) {
        this._checkRapid(k, tool.profile, x1, y1, z1, x2, y2, z2);
        return;
      }
      const zMin = Math.min(z1, z2);
      const xLow = z1 <= z2 ? x1 : x2, yLow = z1 <= z2 ? y1 : y2;
      // Only work that touches the stock column is judged.
      const inStock = Number.isFinite(this.heightAt(xLow, yLow)) || Number.isFinite(this.heightAt(x1, y1)) || Number.isFinite(this.heightAt(x2, y2));
      if (inStock) {
        if (tool.cuttingLength && this.topZ - zMin > tool.cuttingLength + 1e-6) {
          this._record('flute', k, xLow, yLow, zMin, { depth: this.topZ - zMin, cuttingLength: tool.cuttingLength });
        }
        const allowance = tool.cutsThrough ? THROUGH_ALLOWANCE : BOTTOM_TOLERANCE;
        if (zMin < this.bottomZ - allowance) {
          this._record('belowStock', k, xLow, yLow, zMin, { below: this.bottomZ - zMin });
        }
      }
      this._stamp(tool.profile, x1, y1, z1, x2, y2, z2);
    }

    /**
     * Lowers every cell the tool reaches along the segment to the tool's
     * surface: tip Z + h(distance from axis). A ramp is cut into pieces no
     * taller than a cell so the per-piece closest-point rule stays exact
     * enough.
     */
    _stamp(profile, x1, y1, z1, x2, y2, z2) {
      const res = this.resolution;
      const pieces = Math.max(1, Math.ceil(Math.abs(z2 - z1) / res));
      for (let p = 0; p < pieces; p++) {
        const fa = p / pieces, fb = (p + 1) / pieces;
        this._stampPiece(profile,
          x1 + (x2 - x1) * fa, y1 + (y2 - y1) * fa, z1 + (z2 - z1) * fa,
          x1 + (x2 - x1) * fb, y1 + (y2 - y1) * fb, z1 + (z2 - z1) * fb);
      }
    }

    _stampPiece(profile, ax, ay, az, bx, by, bz) {
      const res = this.resolution, nx = this.nx, H = this.heights;
      // A groove narrower than a cell would only lower the cells whose
      // centres it happens to cross, drawing a dashed line. Reach at least
      // half a cell diagonal so every cell the tool axis crosses is cut.
      // (A V-bit's kernel is its whole flank; what matters is the groove
      // width at this depth.)
      const depth = Math.max(0, this.topZ - Math.min(az, bz));
      const reach = typeof profile.radiusAtDepth === 'function' ? profile.radiusAtDepth(depth) : profile.kernelRadius;
      const slack = Math.max(0, res * Math.SQRT1_2 - reach);
      // Cells beyond the reach at this depth would stay above the stock top.
      const R = Math.min(profile.kernelRadius, reach) + slack;
      const i0 = Math.max(0, Math.floor((Math.min(ax, bx) - R - this.minX) / res));
      const i1 = Math.min(nx - 1, Math.floor((Math.max(ax, bx) + R - this.minX) / res));
      const j0 = Math.max(0, Math.floor((Math.min(ay, by) - R - this.minY) / res));
      const j1 = Math.min(this.ny - 1, Math.floor((Math.max(ay, by) + R - this.minY) / res));
      if (i0 > i1 || j0 > j1) return;
      // The deepest the tool reaches here; cells already lower are skipped.
      const zFloor = Math.min(az, bz);
      const dx = bx - ax, dy = by - ay;
      const len2 = dx * dx + dy * dy;
      const R2 = R * R;
      for (let j = j0; j <= j1; j++) {
        const cy = this.minY + (j + 0.5) * res;
        const row = j * nx;
        for (let i = i0; i <= i1; i++) {
          const idx = row + i;
          const cur = H[idx];
          if (!(cur > zFloor)) continue; // NaN (no stock) or already below
          const cx = this.minX + (i + 0.5) * res;
          let t = len2 > 0 ? ((cx - ax) * dx + (cy - ay) * dy) / len2 : 0;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const px = ax + dx * t - cx, py = ay + dy * t - cy;
          const d2 = px * px + py * py;
          if (d2 > R2) continue;
          const surface = az + (bz - az) * t + profile.h(Math.max(0, Math.sqrt(d2) - slack));
          if (surface < cur) H[idx] = surface;
        }
      }
    }

    /** A rapid hits when any cell under the tool stands above the tool's surface. */
    _checkRapid(k, profile, x1, y1, z1, x2, y2, z2) {
      // A straight retract up the tool's own axis (drill/peck retract, lift
      // out of a pocket) only passes through space the tool already
      // occupies, so it can never hit stock. Grid discretisation around a
      // hole wall would otherwise flag every one.
      if (z2 > z1 && Math.hypot(x2 - x1, y2 - y1) < 1e-6) return;
      const R = profile.kernelRadius;
      const res = this.resolution;
      const len = Math.hypot(x2 - x1, y2 - y1, z2 - z1);
      const steps = Math.max(1, Math.ceil(len / Math.max(res, R / 2)));
      const reach = Math.ceil(R / res);
      for (let s = 0; s <= steps; s++) {
        const f = s / steps;
        const x = x1 + (x2 - x1) * f, y = y1 + (y2 - y1) * f, z = z1 + (z2 - z1) * f;
        // Cheap reject: the tool is above the whole stock.
        if (z >= this.topZ + SURFACE_TOLERANCE) continue;
        const ci = Math.floor((x - this.minX) / res), cj = Math.floor((y - this.minY) / res);
        for (let j = Math.max(0, cj - reach); j <= Math.min(this.ny - 1, cj + reach); j++) {
          const cy = this.minY + (j + 0.5) * res;
          for (let i = Math.max(0, ci - reach); i <= Math.min(this.nx - 1, ci + reach); i++) {
            const hgt = this.heights[j * this.nx + i];
            if (!Number.isFinite(hgt)) continue;
            const cx = this.minX + (i + 0.5) * res;
            const d = Math.hypot(cx - x, cy - y);
            if (d > R) continue;
            if (hgt > z + profile.h(d) + SURFACE_TOLERANCE) {
              this._record('rapid', k, x, y, z, { stockZ: hgt });
              return; // one report per rapid
            }
          }
        }
      }
    }
  }

  /**
   * Stock footprint in the machine frame from a get3DStockBox() result:
   * the box's world rectangle mapped through its matrix.
   * @returns {?{bounds, inside, topZ, bottomZ}}
   */
  function stockFromBox(box) {
    if (!box || !(box.width > 0 && box.depth > 0)) return null;
    const m = box.matrix || { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
    const hw = box.width / 2, hd = box.depth / 2;
    const map = (x, y) => ({ x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f });
    const corners = [
      map(box.centerX - hw, box.centerY - hd), map(box.centerX + hw, box.centerY - hd),
      map(box.centerX + hw, box.centerY + hd), map(box.centerX - hw, box.centerY + hd)
    ];
    const bounds = {
      minX: Math.min(...corners.map(p => p.x)), maxX: Math.max(...corners.map(p => p.x)),
      minY: Math.min(...corners.map(p => p.y)), maxY: Math.max(...corners.map(p => p.y))
    };
    const det = m.a * m.d - m.b * m.c;
    const inside = Math.abs(det) < 1e-12 ? null : (x, y) => {
      const dx = x - m.e, dy = y - m.f;
      const wx = (m.d * dx - m.c * dy) / det, wy = (-m.b * dx + m.a * dy) / det;
      return Math.abs(wx - box.centerX) <= hw + 1e-9 && Math.abs(wy - box.centerY) <= hd + 1e-9;
    };
    // The box can extend past the cut surface by Fit's Z margin on both faces.
    const surfaceZ = box.surfaceZ ?? box.topZ;
    const margin = Math.max(0, (box.topZ ?? surfaceZ) - surfaceZ);
    const thickness = Math.max(0, box.thickness - 2 * margin);
    return { bounds, inside, topZ: surfaceZ, bottomZ: surfaceZ - thickness };
  }

  const api = { StockSimulation, flattenPlans, profileFor, stockFromBox, MoveList };
  ROOT.StockSimulator = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
