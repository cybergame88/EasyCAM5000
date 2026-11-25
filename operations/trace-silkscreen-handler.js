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
  }

  ROOT.TraceSilkscreenHandler = TraceSilkscreenHandler;
})();
