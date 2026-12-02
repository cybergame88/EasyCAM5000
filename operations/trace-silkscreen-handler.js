/*!
 * @file        operations/trace-silkscreen-handler.js
 * @description Silkscreen engraving - zero-offset centerline/outline paths for .gto/.gbo layers
 * @license     AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const ROOT = globalThis;

  class TraceSilkscreenHandler extends OffsetOperationHandler {
    /** Engrave directly on the silkscreen artwork paths (zero offset). */
    resolveCutSide() { return 'on'; }

    shouldGuardCircleCollapse() { return false; }

    async getClearanceZone(operation) {
      return await this.core.geometryProcessor.fuseGeometry(operation.primitives);
    }

    /**
     * Panel V-score lines (operation.isVScore) are open centerlines: they
     * are cut along the line itself, never offset or turned into a filled
     * outline the way artwork is.
     */
    async generateGeometry(operation, settings) {
      if (!operation.isVScore) return super.generateGeometry(operation, settings);
      const paths = (operation.primitives || []).map((prim) => {
        const path = GeometryUtils.primitiveToCenterlinePath(prim);
        if (!path) return null;
        const clone = path === prim ? Object.setPrototypeOf({ ...prim }, Object.getPrototypeOf(prim)) : path;
        clone.properties = {
          ...(clone.properties || {}),
          operationType: operation.type,
          operationId: operation.id,
          isOffset: false,
          offsetDistance: 0,
          offsetType: 'on_line',
          preserveDirection: true
        };
        return clone;
      }).filter(Boolean);
      operation.offsets = paths.length === 0 ? [] : [{
        id: this.offsetRecordId(operation.id, 0),
        distance: 0,
        pass: 1,
        type: 'offset',
        primitives: paths,
        metadata: { strategy: 'vscore', generatedAt: Date.now(), toolDiameter: settings.toolDiameter },
        settings: { ...settings }
      }];
      return operation.offsets;
    }
  }

  ROOT.TraceSilkscreenHandler = TraceSilkscreenHandler;
})();
