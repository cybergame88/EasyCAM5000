/*!
 * @file        operations/shape-threadmill-handler.js
 * @description Helical bore and thread milling for EasyShape5000.
 *              Works on circles. Generation records, per circle, the
 *              cutter-center circle (drawn as the preview) and the thread
 *              spec; the GeometryTranslator builds the helix itself in the
 *              machine frame (ThreadMillPath), so a mirrored workspace
 *              never flips the hand of a thread.
 * @license     AGPL-3.0-or-later
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const ROOT = globalThis;

  class ShapeThreadMillHandler extends BaseOperationHandler {
    /**
     * Center and radius of a circular source shape, or null. Analytic
     * circles pass through; a path counts when its single contour was
     * registered as a circle, or every point sits within 1% of the mean
     * radius around its centroid.
     */
    static detectCircle(prim) {
      if (!prim) return null;
      if (prim.type === 'circle' && prim.center && prim.radius > 0) return { center: { ...prim.center }, radius: prim.radius };
      if (prim.type !== 'path' || prim.contours?.length !== 1) return null;
      const points = prim.contours[0].points || [];
      const ring = ROOT.GeometryUtils?.analyzeCircleRing ? ROOT.GeometryUtils.analyzeCircleRing(points) : null;
      if (ring?.isFullCircle) return { center: { ...ring.center }, radius: ring.radius };
      if (points.length < 8) return null;
      let cx = 0, cy = 0;
      for (const p of points) { cx += p.x; cy += p.y; }
      cx /= points.length; cy /= points.length;
      let sum = 0;
      const radii = points.map(p => Math.hypot(p.x - cx, p.y - cy));
      for (const r of radii) sum += r;
      const mean = sum / radii.length;
      if (!(mean > 0)) return null;
      return radii.every(r => Math.abs(r - mean) <= mean * 0.01) ? { center: { x: cx, y: cy }, radius: mean } : null;
    }

    async orchestrateGeneration(operation, params, core, options = {}) {
      const token = this.beginRun(operation, options, core);
      const result = await this.generateGeometry(operation, params);
      if (this.isStale(operation, token)) return { success: false, message: { key: 'messages.operations.superseded' }, status: 'warning' };
      const { made, skipped, notCircle } = result;
      if (made === 0) {
        return {
          success: false,
          message: { key: notCircle > 0 && skipped === 0 ? 'messages.operations.threadMillNoCircles' : 'messages.operations.threadMillToolTooLarge' },
          status: 'warning'
        };
      }
      return {
        success: true,
        message: {
          key: 'messages.operations.threadMillGenerated',
          values: { count: made, skipped: skipped + notCircle }
        },
        status: skipped + notCircle > 0 ? 'warning' : 'success'
      };
    }

    async generateGeometry(operation, settings) {
      const toolRadius = (settings.toolDiameter || 0) / 2;
      const mode = settings.threadMode === 'thread' ? 'thread' : 'bore';
      const internal = settings.threadInternal !== 'external';
      const out = [];
      let skipped = 0, notCircle = 0;
      for (const prim of operation.primitives || []) {
        const circle = ShapeThreadMillHandler.detectCircle(prim);
        if (!circle) { notCircle++; continue; }
        const major = settings.threadMajorDiameter > 0 ? settings.threadMajorDiameter : circle.radius * 2;
        const depth = settings.threadDepth > 0 ? settings.threadDepth : 0;
        const spec = mode === 'bore'
          ? { mode, pitch: settings.helixPitch, holeRadius: circle.radius, climb: settings.threadClimb !== false }
          : {
            mode,
            pitch: settings.threadPitch,
            majorDiameter: major,
            threadDepth: depth,
            passes: settings.threadPasses || 1,
            internal,
            rightHand: settings.threadHand !== 'left',
            climb: settings.threadClimb !== false
          };
        // The cutter-center circle: what the preview draws and what the
        // translator spirals on.
        const pathRadius = mode === 'bore'
          ? circle.radius - toolRadius
          : (internal ? major / 2 - toolRadius : major / 2 - depth + toolRadius);
        if (!(pathRadius > 1e-4) || (mode === 'thread' && !(depth > 0)) || !((mode === 'bore' ? spec.pitch : spec.pitch) > 0)) {
          skipped++;
          continue;
        }
        out.push(new CirclePrimitive({ ...circle.center }, pathRadius, {
          role: 'thread_mill',
          thread: spec,
          operationType: 'threadmill',
          operationId: operation.id,
          isOffset: true,
          offsetDistance: 0,
          offsetType: 'on_line',
          shapeKey: prim.properties?.shapeKey ?? null,
          sourceId: prim.properties?.sourceId ?? null,
          polarity: 'dark'
        }));
      }
      operation.offsets = out.length ? [{
        id: this.offsetRecordId(operation.id, 0),
        distance: 0,
        pass: 1,
        type: 'threadmill',
        primitives: out,
        metadata: { strategy: 'threadmill', generatedAt: Date.now(), toolDiameter: settings.toolDiameter },
        settings: { ...settings }
      }] : [];
      return { made: out.length, skipped, notCircle };
    }
  }

  ROOT.ShapeThreadMillHandler = ShapeThreadMillHandler;
})();
