/*!
 * @file        operations/trace-isolation-handler.js
 * @description Isolation routing - external offsets around copper with cut-in resolution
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

  /**
   * Pure helpers for isolation scope (pads only / selected nets). No
   * DOM, no Clipper: exported for tests.
   */
  const IsolationScope = {
    /** Even-odd ray cast against one closed contour. */
    pointInContour(pt, points) {
      let inside = false;
      for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
        const a = points[i], b = points[j];
        if ((a.y > pt.y) !== (b.y > pt.y) && pt.x < (b.x - a.x) * (pt.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
      }
      return inside;
    },

    /** Inside an outer contour and not inside one of its holes. */
    pointInPrimitive(pt, prim) {
      const contours = prim?.contours || [];
      let inOuter = false;
      for (const c of contours) {
        if (!c.points || c.points.length < 3) continue;
        if (!IsolationScope.pointInContour(pt, c.points)) continue;
        if (c.isHole) return false;
        inOuter = true;
      }
      return inOuter;
    },

    centerOf(prim) {
      if (prim.center && Number.isFinite(prim.center.x)) return prim.center;
      const b = prim.bounds || prim.getBounds?.();
      return b ? { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 } : null;
    },

    isPad(prim) {
      const p = prim.properties || {};
      return !!(p.isPad || p.isFlash);
    },

    isPour(prim) {
      const p = prim.properties || {};
      return !!p.isRegion && !p.isPad && !p.isFlash && !p.isTrace;
    },

    /**
     * Pads and flashes only. A pad sitting inside a copper pour is part of
     * the pour - isolating it would cut the pour open - so it is skipped.
     */
    padsOnly(primitives) {
      const pours = primitives.filter(IsolationScope.isPour);
      return primitives.filter(prim => {
        if (!IsolationScope.isPad(prim)) return false;
        const c = IsolationScope.centerOf(prim);
        if (!c) return true;
        return !pours.some(pour => IsolationScope.pointInPrimitive(c, pour));
      });
    },

    /** Fused copper nets (one primitive per connected island) hit by any point. */
    selectNets(nets, points) {
      if (!points?.length) return [];
      return nets.filter(net => points.some(pt => IsolationScope.pointInPrimitive(pt, net)));
    }
  };

  class TraceIsolationHandler extends OffsetOperationHandler {
    isCopperOperation() { return true; }

    getToolpathPolicy() {
      return { staydownPartition: 'proximity' };
    }

    /** Tier 1 only: isolation carries thousands of primitives and the inter-primitive merge is O(n²). */
    resolveSourceTopology(operation) {
      return this.resolveContourTopology(operation.primitives);
    }

    /** Laser clearance zone: expanded copper minus original copper (halo around traces). */
    async getClearanceZone(operation, settings) {
      const step = settings.toolDiameter * (settings.stepOver / 100);
      const isolationWidth = settings.isolationWidth || (settings.toolDiameter + Math.max(0, (settings.passes) - 1) * step);
      this.debug(`Isolation clearance width: ${isolationWidth.toFixed(3)}mm`);
      return this.generateClearancePolygon(operation, isolationWidth);
    }

    /**
     * Copper nets: overlapping primitives fused into one island each.
     * Cached per primitive array so picking on the canvas stays responsive.
     */
    async getNets(operation, primitives = operation._isolationSource || operation.primitives) {
      const cache = operation._netCache;
      if (cache && cache.source === primitives) return cache.nets;
      const nets = await this.core.geometryProcessor.fuseGeometry(primitives);
      operation._netCache = { source: primitives, nets };
      return nets;
    }

    /** The primitives the chosen scope isolates; the full set for 'all'. */
    async scopePrimitives(operation, scope) {
      const source = operation.primitives;
      if (scope === 'padsOnly') return IsolationScope.padsOnly(source);
      if (scope === 'selected') {
        const nets = await this.getNets(operation, source);
        return IsolationScope.selectNets(nets, operation.isolationSelection || []).map(net => {
          (net.properties ||= {}).polarity = 'dark';
          return net;
        });
      }
      return source;
    }

    /**
     * Scoped isolation: offsets come from a subset of the copper, while the
     * operation keeps its full source for display and for the next run.
     */
    async generateGeometry(operation, settings) {
      const scope = settings.isolationScope || 'all';
      if (scope === 'all' || settings.isLaser || settings.targetWidth > 0) return super.generateGeometry(operation, settings);
      const original = operation._isolationSource || operation.primitives;
      operation._isolationSource = original;
      try {
        operation.primitives = original;
        const scoped = await this.scopePrimitives(operation, scope);
        if (scoped.length === 0) {
          operation.warnings = [...(operation.warnings || []), {
            message: i18n.t(scope === 'selected' ? 'messages.operations.noNetsSelected' : 'messages.operations.noPadsToIsolate')
          }];
          operation.offsets = [];
          return operation.offsets;
        }
        this.debug(`Isolation scope ${scope}: ${scoped.length} of ${original.length} primitive(s)`);
        operation.primitives = scoped;
        return await super.generateGeometry(operation, settings);
      } finally {
        operation.primitives = original;
        delete operation._isolationSource;
      }
    }
  }

  ROOT.TraceIsolationHandler = TraceIsolationHandler;
  ROOT.TraceIsolationScope = IsolationScope;
})();
