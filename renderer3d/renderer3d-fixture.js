/*!
 * @file        renderer3d/renderer3d-fixture.js
 * @description Double-sided fixture in the 3D view: jig stops, alignment pins,
 *              flip axis and the board footprint for Side 1 / Side 2
 * @license     AGPL-3.0-or-later
 */

import * as THREE from 'three/webgpu';

/**
 * Display only, in machine coordinates. Inside contentGroup so Fit frames it;
 * outside the pick layers, so a click passes through.
 */
export class FixtureLayer3D {
  constructor(core) {
    this.core = core;
    this.group = new THREE.Group();
    this.group.name = 'fixture';
    core.contentGroup.add(this.group);
  }

  clear() {
    for (const child of [...this.group.children]) {
      this.group.remove(child);
      child.traverse(o => {
        o.geometry?.dispose();
        if (o.material) [].concat(o.material).forEach(m => m.dispose());
      });
    }
  }

  /**
   * @param {?{z: number, thickness: number, boards: Array, stops: Array, pins: Array, axis: ?Object}} spec
   */
  set(spec) {
    this.clear();
    if (!spec) return;
    const top = Number.isFinite(spec.z) ? spec.z : 0;
    const th = spec.thickness > 0 ? spec.thickness : 1.6;
    const bed = top - th;

    const solid = (geo, color, opacity = 0.55) => {
      const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color, transparent: true, opacity, depthWrite: false }));
      mesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(geo, 15), new THREE.LineBasicMaterial({ color })));
      return mesh;
    };
    const loop = (pts, color, dashed) => {
      const geo = new THREE.BufferGeometry().setFromPoints([...pts, pts[0]]);
      const mat = dashed
        ? new THREE.LineDashedMaterial({ color, dashSize: 2, gapSize: 1.5 })
        : new THREE.LineBasicMaterial({ color });
      const line = new THREE.Line(geo, mat);
      if (dashed) line.computeLineDistances();
      return line;
    };

    for (const b of spec.boards || []) {
      const z = top + 0.05;
      this.group.add(loop([
        new THREE.Vector3(b.x0, b.y0, z), new THREE.Vector3(b.x1, b.y0, z),
        new THREE.Vector3(b.x1, b.y1, z), new THREE.Vector3(b.x0, b.y1, z)
      ], b.color, !!b.dashed));
    }

    // Fence bars (U jig or L stops), standing on the bed, a little taller than the board.
    const H = th + 3;
    for (const r of spec.bars || []) {
      const geo = new THREE.BoxGeometry(r.x1 - r.x0, r.y1 - r.y0, H);
      geo.translate((r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2, bed + H / 2);
      this.group.add(solid(geo, r.color));
    }
    // Reference corners A1 / A2.
    for (const s of spec.stops || []) {
      const geo = new THREE.SphereGeometry(1.2, 16, 12);
      geo.translate(s.x, s.y, top + 1.5);
      this.group.add(solid(geo, s.color, 0.9));
    }

    // Dowel pins: through the board into the spoilboard, a little proud of the top.
    for (const p of spec.pins || []) {
      const r = Math.max(0.5, p.r || 1.5);
      const len = th + 8;
      const geo = new THREE.CylinderGeometry(r, r, len, 24);
      geo.rotateX(Math.PI / 2);
      geo.translate(0, 0, top + 2 - len / 2);
      const mesh = solid(geo, p.color || 0x10b981, 0.8);
      mesh.position.set(p.x, p.y, 0);
      this.group.add(mesh);
    }

    if (spec.axis) {
      const a = spec.axis, z = top + 0.1;
      const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(a.x1, a.y1, z), new THREE.Vector3(a.x2, a.y2, z)]);
      const line = new THREE.Line(geo, new THREE.LineDashedMaterial({ color: 0xef4444, dashSize: 3, gapSize: 2 }));
      line.computeLineDistances();
      this.group.add(line);
    }
  }
}
