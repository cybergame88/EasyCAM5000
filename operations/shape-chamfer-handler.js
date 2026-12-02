/*!
 * @file        operations/shape-chamfer-handler.js
 * @description V-bit edge chamfer for EasyShape5000.
 *              The cutter runs along the selected contours offset by its
 *              tip radius, at the depth where the cone reaches the chamfer
 *              width on the top face: depth = width / tan(angle / 2).
 *              With the tip flat just touching the wall the bevel runs
 *              straight into it, with no step under the chamfer.
 *              'center' grooves the line itself: the cone is centered on
 *              it and the groove is `width` wide at the top.
 * @license     AGPL-3.0-or-later
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const ROOT = globalThis;

  class ShapeChamferHandler extends OffsetOperationHandler {
    /**
     * Chamfer geometry for the operation's tool and parameters, or a
     * reason it cannot be cut.
     * @returns {{depth:number, tip:number, angle:number, side:string}|{error:string}}
     */
    static chamferGeometry(tool, params) {
      if (!tool || tool.type !== 'vbit') return { error: 'notVbit' };
      const angle = tool.geometry?.angle;
      if (!(angle > 0 && angle < 180)) return { error: 'notVbit' };
      const tip = Math.max(0, tool.geometry?.tipDiameter || 0);
      const width = Math.max(0, params.chamferWidth || 0);
      if (!(width > 0)) return { error: 'width' };
      const side = params.chamferSide || 'outside';
      const tan = Math.tan(angle * Math.PI / 360);
      const depth = side === 'center' ? Math.max(0, (width - tip) / (2 * tan)) : width / tan;
      if (!(depth > 0)) return { error: 'width' };
      // The cone's widest point must still be inside its cutting edge.
      const reach = tip + 2 * depth * tan;
      const diameter = tool.geometry?.diameter || Infinity;
      return { depth, tip, angle, side, reach, tooDeep: reach > diameter + 1e-6 };
    }

    resolveTool(params, core) {
      return params.tool ? (core || this.core).toolLibrary?.getTool(params.tool) || null : null;
    }

    /** The pipeline reads cutDepth for its depth ladder: give it the chamfer depth. */
    deriveToolpathParams(operation, params, core) {
      const g = ShapeChamferHandler.chamferGeometry(this.resolveTool(params, core), params);
      return g.error ? null : { cutDepth: g.depth };
    }

    resolveSourceTopology(operation, params) {
      return this.resolveContourTopology(operation.primitives, { mergeNesting: params.detectNesting === true });
    }

    async orchestrateGeneration(operation, params, core, options = {}) {
      const token = this.beginRun(operation, options, core);
      const g = ShapeChamferHandler.chamferGeometry(this.resolveTool(params, core), params);
      if (g.error) {
        operation.offsets = [];
        return {
          success: false,
          message: { key: g.error === 'notVbit' ? 'messages.operations.chamferNeedsVbit' : 'messages.operations.chamferNoWidth' },
          status: 'warning'
        };
      }
      const resolved = this.resolveSourceTopology(operation, params);
      if (resolved) operation.primitives = resolved;
      const openCount = this.countOpenPaths(operation);
      const opParams = core.pipelineContext.compileOperationParams(operation, params);
      // The offset is the tip radius, not the tool radius. A pointed bit
      // (no flat) sits on the line itself.
      const onLine = g.side === 'center' || g.tip < 1e-6 || openCount > 0;
      await this.generateGeometry(operation, {
        ...params,
        ...opParams,
        toolDiameter: g.tip,
        cutSide: onLine ? 'on' : g.side,
        passes: 1,
        combineOffsets: false
      });
      if (this.isStale(operation, token)) {
        return { success: false, message: { key: 'messages.operations.superseded' }, status: 'warning' };
      }
      // The preview strokes offsets at the stored tool diameter: use the
      // cone's width at the top face so the chamfer band shows its size.
      for (const offset of operation.offsets || []) {
        offset.metadata = { ...(offset.metadata || {}), toolDiameter: g.reach, chamferDepth: g.depth };
      }
      const total = operation.offsets?.reduce((s, o) => s + (o.primitives?.length || 0), 0) || 0;
      if (total === 0) {
        return { success: false, message: { key: 'messages.operations.noChamfer' }, status: 'warning' };
      }
      return {
        success: true,
        message: {
          key: g.tooDeep ? 'messages.operations.chamferTooWide' : 'messages.operations.chamferGenerated',
          values: { depth: g.depth.toFixed(3), count: total }
        },
        status: g.tooDeep ? 'warning' : 'success'
      };
    }
  }

  ROOT.ShapeChamferHandler = ShapeChamferHandler;
})();
