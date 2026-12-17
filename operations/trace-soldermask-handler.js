/*!
 * @file        operations/trace-soldermask-handler.js
 * @description Solder mask pad opening - internal clearing for .gts/.gbs layers
 * @license     AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const ROOT = globalThis;

  class TraceSolderMaskHandler extends OffsetOperationHandler {
    /** Clears the whole mask area concentrically, like copper clearing. */
    usesNativeOffset() { return true; }

    /** Clear inside each solder mask aperture to expose the copper pad. */
    resolveCutSide() { return 'inside'; }

    allowsInternalStaydown() { return true; }

    shouldGuardCircleCollapse() { return false; }

    /**
     * Every pass moves inward by maskEdgeInset, so the outermost pass
     * stays that far inside the opening: the cutter scrapes the mask off
     * the pad without biting into the copper edge.
     */
    passDistance(passIndex, ctx) {
      const d = super.passDistance(passIndex, ctx);
      if (d === null || d === undefined) return d;
      return d + ctx.sign * (ctx.settings.maskEdgeInset || 0);
    }

    resolveSourceTopology(operation) {
      return this.resolveContourTopology(operation.primitives, { mergeNesting: true });
    }

    async getClearanceZone(operation) {
      return await this.core.geometryProcessor.fuseGeometry(operation.primitives);
    }
  }

  ROOT.TraceSolderMaskHandler = TraceSolderMaskHandler;
})();
