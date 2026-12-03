/*!
 * @file        renderer3d/renderer3d-stock-sim.js
 * @description Draws a StockSimulation (toolpath/toolpath-stock-simulator.js):
 *              the stock's top surface as a grid mesh coloured by cut depth,
 *              plus red markers at collisions. The grid is block-sampled
 *              (minimum of each block, so thin grooves survive) down to a
 *              vertex budget; updates only rewrite Z and colour, throttled
 *              while the playback scrubber drives the simulation.
 *
 *              Modes: 'off' (hidden), 'sync' (follows Simulator3D's time,
 *              shown while the simulator is), 'final' (end state, shown
 *              until the toolpaths change).
 * @license     AGPL-3.0-or-later
 */

import * as THREE from 'three/webgpu';

const VERTEX_BUDGET = 300000;
const UPDATE_INTERVAL_MS = 100;

export class StockSimLayer3D {
  /** @param {Renderer3D} core */
  constructor(core) {
    this.core = core;
    this.group = new THREE.Group();
    this.group.name = 'stockSim';
    this.group.visible = false;
    core.contentGroup.add(this.group);
    this.sim = null;
    this.mode = 'off';
    this.mesh = null;
    this.markers = null;
    this._drawnVersion = -1;
    this._lastUpdate = 0;
    this._pending = null;
  }

  /** @param {StockSimulation} sim  @param {'sync'|'final'} mode */
  attach(sim, mode = 'sync') {
    if (sim !== this.sim) {
      this.clear();
      this.sim = sim;
      if (sim) this._build();
    }
    this.mode = sim ? mode : 'off';
    this._drawnVersion = -1;
    this.refresh(true);
  }

  clear() {
    if (this._pending) { clearTimeout(this._pending); this._pending = null; }
    for (const obj of [this.mesh, this.markers]) {
      if (!obj) continue;
      obj.geometry.dispose();
      obj.material.dispose();
      this.group.remove(obj);
    }
    this.mesh = null;
    this.markers = null;
    this.sim = null;
    this.mode = 'off';
    this.group.visible = false;
  }

  /** Simulator3D hook: playback time moved. */
  syncTo(time, simulatorVisible) {
    if (!this.sim) return;
    if (this.mode === 'final' && !simulatorVisible) return;
    if (simulatorVisible) this.mode = 'sync';
    if (this.mode !== 'sync') return;
    this.sim.syncTo(time);
    this.group.visible = simulatorVisible;
    this.refresh(false);
  }

  /** Simulator3D hook: playback stopped - a synced surface goes with it. */
  onSimulatorStop() {
    if (this.mode === 'sync') this.group.visible = false;
  }

  /** Shows the simulation's current state as the final view. */
  showFinal() {
    if (!this.sim) return;
    this.mode = 'final';
    this.group.visible = true;
    this.refresh(true);
  }

  hide() {
    this.mode = this.sim ? 'sync' : 'off';
    this.group.visible = false;
    this.core.requestRender();
  }

  refresh(force) {
    if (!this.sim || !this.mesh) return;
    if (this.mode === 'final') this.group.visible = true;
    const now = performance.now();
    if (!force && now - this._lastUpdate < UPDATE_INTERVAL_MS) {
      // Coalesce: one trailing update after the interval.
      if (!this._pending) {
        this._pending = setTimeout(() => { this._pending = null; this.refresh(true); }, UPDATE_INTERVAL_MS);
      }
      return;
    }
    this._lastUpdate = now;
    if (this.sim.version !== this._drawnVersion) {
      this._writeSurface();
      this._writeMarkers();
      this._drawnVersion = this.sim.version;
    }
    this.core.requestRender();
  }

  // ─── Mesh ────────────────────────────────────────────────────────

  _build() {
    const sim = this.sim;
    const { nx, ny } = sim;
    const stride = Math.max(1, Math.ceil(Math.sqrt((nx * ny) / VERTEX_BUDGET)));
    const vx = Math.ceil(nx / stride), vy = Math.ceil(ny / stride);
    this._stride = stride;
    this._vx = vx;
    this._vy = vy;
    const pos = new Float32Array(vx * vy * 3);
    const col = new Float32Array(vx * vy * 3);
    const valid = new Uint8Array(vx * vy);
    for (let j = 0; j < vy; j++) {
      for (let i = 0; i < vx; i++) {
        const v = j * vx + i;
        // Vertex at the centre of its block, clamped to the grid.
        const ci = Math.min(nx - 1, i * stride + (stride >> 1));
        const cj = Math.min(ny - 1, j * stride + (stride >> 1));
        pos[v * 3] = sim.minX + (ci + 0.5) * sim.resolution;
        pos[v * 3 + 1] = sim.minY + (cj + 0.5) * sim.resolution;
        pos[v * 3 + 2] = sim.topZ;
        valid[v] = this._blockValid(i, j) ? 1 : 0;
      }
    }
    const index = [];
    for (let j = 0; j < vy - 1; j++) {
      for (let i = 0; i < vx - 1; i++) {
        const a = j * vx + i, b = a + 1, c = a + vx, d = c + 1;
        if (valid[a] && valid[b] && valid[c] && valid[d]) index.push(a, b, d, a, d, c);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.setIndex(index);
    // Pushed back in depth: a toolpath line lies exactly on the floor of the
    // groove it cut, and without the offset the two z-fight into dashes.
    const mat = new THREE.MeshStandardMaterial({
      vertexColors: true, side: THREE.DoubleSide, roughness: 0.85,
      polygonOffset: true, polygonOffsetFactor: 2, polygonOffsetUnits: 4
    });
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.name = 'stock_sim_surface';
    this.mesh.renderOrder = 12;
    this.group.add(this.mesh);
  }

  _blockValid(i, j) {
    const sim = this.sim, s = this._stride;
    for (let b = j * s; b < Math.min(sim.ny, (j + 1) * s); b++) {
      for (let a = i * s; a < Math.min(sim.nx, (i + 1) * s); a++) {
        if (Number.isFinite(sim.base[b * sim.nx + a])) return true;
      }
    }
    return false;
  }

  _writeSurface() {
    const sim = this.sim, s = this._stride, vx = this._vx, vy = this._vy;
    const H = sim.heights, nx = sim.nx, ny = sim.ny;
    const pos = this.mesh.geometry.attributes.position;
    const col = this.mesh.geometry.attributes.color;
    const P = pos.array, C = col.array;
    const top = new THREE.Color(this.core.options.stockColor ?? 0xc8a878);
    const deep = new THREE.Color(this.core.options.cutColorDeep ?? this.core.options.cutColorShallow ?? 0x3b82f6);
    const span = Math.max(1e-6, sim.topZ - sim.bottomZ);
    for (let j = 0; j < vy; j++) {
      for (let i = 0; i < vx; i++) {
        // Block minimum: a groove narrower than the block still shows.
        let z = Infinity;
        for (let b = j * s; b < Math.min(ny, (j + 1) * s); b++) {
          const row = b * nx;
          for (let a = i * s; a < Math.min(nx, (i + 1) * s); a++) {
            const h = H[row + a];
            if (h < z) z = h;
          }
        }
        if (!Number.isFinite(z)) z = sim.bottomZ;
        const v = j * vx + i;
        P[v * 3 + 2] = z;
        const f = Math.min(1, Math.max(0, (sim.topZ - z) / span));
        // Shallow work still needs contrast: ease the first fraction in.
        const k = f > 0 ? Math.min(1, 0.25 + 0.75 * Math.sqrt(f)) : 0;
        C[v * 3] = top.r + (deep.r - top.r) * k;
        C[v * 3 + 1] = top.g + (deep.g - top.g) * k;
        C[v * 3 + 2] = top.b + (deep.b - top.b) * k;
      }
    }
    pos.needsUpdate = true;
    col.needsUpdate = true;
    this.mesh.geometry.computeVertexNormals();
    this.mesh.geometry.computeBoundingSphere();
  }

  // ─── Collision markers ───────────────────────────────────────────

  _writeMarkers() {
    const list = this.sim.collisions;
    if (this.markers && this.markers.count === list.length) return;
    if (this.markers) {
      this.markers.geometry.dispose();
      this.markers.material.dispose();
      this.group.remove(this.markers);
      this.markers = null;
    }
    if (list.length === 0) return;
    const sim = this.sim;
    const size = Math.max(0.15, Math.hypot(sim.nx, sim.ny) * sim.resolution / 150);
    const geo = new THREE.OctahedronGeometry(size, 0);
    const mat = new THREE.MeshBasicMaterial({ color: 0xff3b30, depthTest: false, transparent: true, opacity: 0.9 });
    const inst = new THREE.InstancedMesh(geo, mat, list.length);
    const m = new THREE.Matrix4();
    list.forEach((c, n) => {
      m.makeTranslation(c.x, c.y, c.z);
      inst.setMatrixAt(n, m);
    });
    inst.instanceMatrix.needsUpdate = true;
    inst.renderOrder = 30;
    inst.name = 'stock_sim_collisions';
    this.markers = inst;
    this.group.add(inst);
  }
}
