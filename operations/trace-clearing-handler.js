/*!
 * @file        operations/trace-clearing-handler.js
 * @description Copper clearing - always-internal offsets with cut-in resolution
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const ROOT = globalThis;

  class TraceClearingHandler extends OffsetOperationHandler {
    isCopperOperation() { return true; }
    /** Copper clearing always grows inward from the region boundary. */
    resolveCutSide() { return 'inside'; }

    getToolpathPolicy() {
      return { staydownPartition: 'proximity' };
    }

    /**
     * Copper pours clear concentrically like a pocket. A pour that breaks
     * into islands yields more than one contour in a pass and the translator
     * stops welding there, so this is safe to declare unconditionally.
     */
    allowsInternalStaydown() {
      return true;
    }

    /**
     * Clearing intentionally collapses geometry inward until nothing
     * remains - the circle-collapse guard must not fire.
     */
    shouldGuardCircleCollapse() {
      return false;
    }

    /** Dozens of concentric passes: the native offset keeps each one cheap. */
    usesNativeOffset() { return true; }

    /**
     * Both tiers: pour fragments contain each other, and an inner fragment
     * left unmerged collapses under the internal offset instead of acting as
     * a hole - reported as a false "tool too large".
     */
    resolveSourceTopology(operation) {
      return this.resolveContourTopology(operation.primitives, { mergeNesting: true });
    }

    /**
     * Laser clearance zone: the source geometry itself IS the area to fill.
     * Fuse primitives into clean polygons for hatching/filling.
     */
    async getClearanceZone(operation, settings) {
      const result = await this.core.geometryProcessor.fuseGeometry(operation.primitives);
      this.debug(`Clearing zone from source geometry: ${result.length} polygon(s)`);
      return result;
    }

    /**
     * Main concentric clearing, then - when a rest cutter is set - a second
     * clearing of only what the main cutter could not reach.
     */
    async generateGeometry(operation, settings) {
      const offsets = await super.generateGeometry(operation, settings);
      operation.restInfo = null;
      if (!settings.restMachining || settings.isLaser || !offsets?.length) return offsets;
      const restDiameter = Number(settings.restToolDiameter);
      if (!(restDiameter > 0) || restDiameter >= settings.toolDiameter - 1e-6) {
        operation.warnings = [...(operation.warnings || []), { message: i18n.t('messages.operations.restToolTooLarge') }];
        return offsets;
      }
      const token = operation._genToken;
      const zone = await this.computeRestZone(operation.primitives, settings.toolDiameter, restDiameter, settings.stepOver);
      if (this.isStale(operation, token)) return operation.offsets;
      if (zone.length === 0) {
        operation.restInfo = { regions: 0 };
        return offsets;
      }
      // Pocket the rest zone with the small cutter. A proxy keeps the run
      // token live so Cancel still stops it.
      const proxy = {
        id: operation.id,
        type: operation.type,
        primitives: zone,
        get _genToken() { return operation._genToken; },
        _onProgress: null
      };
      const mainOffsets = operation.offsets;
      const restOffsets = await super.generateGeometry(proxy, {
        ...settings,
        toolDiameter: restDiameter,
        stepDistance: null,
        passes: 500,
        combineOffsets: true
      });
      operation.offsets = mainOffsets;
      if (this.isStale(operation, token) || !restOffsets?.length) return operation.offsets;
      for (const [i, record] of restOffsets.entries()) {
        record.id = this.offsetRecordId(operation.id, `rest${i}`);
        record.isRest = true;
        for (const prim of record.primitives) {
          const p = (prim.properties ||= {});
          p.isRestPass = true;
          p.toolDiameter = restDiameter;
          // Keep rest rings out of the main cutter's staydown chains.
          if (p.chainKey >= 0) p.chainKey += RestMath.CHAIN_KEY_OFFSET;
        }
      }
      operation.offsets = [...mainOffsets, ...restOffsets];
      operation.restInfo = { regions: zone.length, rings: restOffsets.reduce((s, o) => s + o.primitives.length, 0) };
      this.debug(`Rest machining: ${zone.length} region(s), ${operation.restInfo.rings} ring(s) at Ø${restDiameter}`);
      return operation.offsets;
    }

    /**
     * Area the main cutter cannot reach, widened so the rest cutter fits:
     * leftover = region − opening(region, R), zone = region ∩ grow(leftover, r + step).
     */
    async computeRestZone(primitives, mainDiameter, restDiameter, stepOverPct = 50) {
      const gp = this.core.geometryProcessor;
      const region = await gp.fuseGeometry(primitives);
      if (region.length === 0) return [];
      const R = mainDiameter / 2;
      const r = restDiameter / 2;
      const eroded = await gp.offsetGeometry(region, -R);
      const opened = eroded.length > 0 ? await gp.offsetGeometry(eroded, R) : [];
      let leftover = opened.length > 0 ? await gp.difference(region, opened) : region;
      // Specks below a fraction of the rest cutter's footprint are noise
      // from the polygonal opening, not material.
      const minArea = Math.PI * r * r * 0.05;
      leftover = leftover.filter(p => RestMath.primitiveArea(p) > minArea);
      if (leftover.length === 0) return [];
      const step = restDiameter * ((stepOverPct || 50) / 100);
      const grown = await gp.offsetGeometry(leftover, r + step);
      const outside = await gp.difference(region, grown);
      const zone = outside.length > 0 ? await gp.difference(region, outside) : region;
      return zone.filter(p => RestMath.primitiveArea(p) > minArea);
    }
  }

  /** Pure helpers, exported for tests. */
  const RestMath = {
    CHAIN_KEY_OFFSET: 1e6,
    contourArea(points) {
      let a = 0;
      for (let i = 0, n = points.length; i < n; i++) {
        const p = points[i], q = points[(i + 1) % n];
        a += p.x * q.y - q.x * p.y;
      }
      return a / 2;
    },
    /** Outer area minus holes, orientation-agnostic. */
    primitiveArea(prim) {
      let total = 0;
      for (const c of prim?.contours || []) {
        if (!c.points || c.points.length < 3) continue;
        const a = Math.abs(RestMath.contourArea(c.points));
        total += c.isHole ? -a : a;
      }
      return total;
    }
  };
  ROOT.TraceRestMath = RestMath;

  ROOT.TraceClearingHandler = TraceClearingHandler;
})();