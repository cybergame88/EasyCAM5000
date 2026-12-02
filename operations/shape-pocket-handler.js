/*!
 * @file        operations/shape-pocket-handler.js
 * @description Pocket clearing handler for EasyShape5000.
 *              Always-internal offsets with stepover-based pass count.
 *              Extends OffsetOperationHandler.
 *
 *              Future: raster (zig-zag) and continuous spiral strategies.
 *              Currently only concentric offset pocketing is implemented.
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

  class ShapePocketHandler extends OffsetOperationHandler {
    // Offset direction hooks

    /** Pocketing always clears inward; cutSide is not a pocket parameter. */
    resolveCutSide() { return 'inside'; }

    /**
     * Concentric rings of one pocket, outermost first: every pass lies
     * inside its predecessor's swath.
     */
    allowsInternalStaydown() {
      return true;
    }

    /**
     * Pocket clearing intentionally collapses geometry inward until nothing
     * remains - the circle-collapse guard must not fire.
     */
    shouldGuardCircleCollapse() {
      return false;
    }

    async orchestrateGeneration(operation, params, core, options = {}) {
      const token = this.beginRun(operation, options, core);

      // Detect nested holes/islands
      const resolved = this.resolveSourceTopology(operation, params);
      if (resolved) operation.primitives = resolved;

      // Validate: pocket requires closed geometry
      const openCount = this.countOpenPaths(operation);
      if (openCount > 0) {
        return {
          success: false,
          message: { key: 'messages.operations.pocketOpenPaths', values: { count: openCount } },
          status: 'warning'
        };
      }

      // Concentric offset pocketing
      const opParams = core.pipelineContext.compileOperationParams(operation, params);
      const toolDiameter = opParams.toolDiameter || params.toolDiameter;
      const restFrom = Number(params.restFromDiameter) || 0;
      const isRest = restFrom > toolDiameter + 1e-6 && !!ROOT.AdaptiveClearing;
      const isAdaptive = !isRest && params.pocketStrategy === 'adaptive' && !!ROOT.AdaptiveClearing;
      // Adaptive: the radial step comes from the engagement limit, never
      // wider than the user's stepover.
      const userStep = opParams.stepDistance > 0 ? opParams.stepDistance : toolDiameter * ((params.stepOver ?? 40) / 100);
      const adaptiveStep = isAdaptive
        ? Math.min(userStep, ROOT.AdaptiveClearing.stepForEngagement(toolDiameter, params.adaptiveMaxEngagement ?? 90))
        : null;
      await this.generateGeometry(operation, {
        ...params,
        ...opParams,
        ...(isAdaptive ? { stepDistance: adaptiveStep } : {}),
        combineOffsets: true
      });

      if (this.isStale(operation, token)) {
        return {
          success: false,
          message: { key: 'messages.operations.superseded' },
          status: 'warning'
        };
      }

      if (isAdaptive) {
        const res = await ROOT.AdaptiveClearing.applyAdaptive(this, operation, {
          toolDiameter,
          step: adaptiveStep,
          trochoidStepPct: params.adaptiveTrochoidStep ?? 10,
          token
        });
        this.debug(`Adaptive: ${res.rings} ring(s), ${res.chains} chain(s), step ${res.step.toFixed(3)}mm`);
      } else if (isRest) {
        const res = await ROOT.AdaptiveClearing.applyRest(this, operation, {
          toolDiameter,
          prevDiameter: restFrom
        });
        this.debug(`Rest machining from Ø${restFrom}: ${res.pieces} piece(s), leftover ${res.restArea.toFixed(3)}mm²`);
        if (res.pieces === 0) {
          return {
            success: false,
            message: { key: 'messages.operations.pocketNoRest', values: { diameter: restFrom } },
            status: 'warning'
          };
        }
      }

      if (this.isStale(operation, token)) {
        return {
          success: false,
          message: { key: 'messages.operations.superseded' },
          status: 'warning'
        };
      }

      // Dogbone / T-bone on the wall pass (pass 1: outer ring and island rings).
      if (ROOT.CornerRelief) {
        const relieved = ROOT.CornerRelief.reliefOffsets(operation.offsets, {
          mode: params.cornerRelief,
          minAngleDeg: params.cornerReliefMinAngle,
          internal: true
        });
        if (relieved > 0) this.debug(`Corner relief (${params.cornerRelief}): ${relieved} corner(s)`);
      }

      const total = operation.offsets?.reduce(
        (s, o) => s + (o.primitives?.length || 0), 0
      ) || 0;
      const passCount = operation.offsets?.[0]?.metadata?.offset?.passes || operation.offsets?.length || 0;

      if (total === 0) {
        return {
          success: false,
          message: { key: 'messages.operations.noPocket' },
          status: 'warning'
        };
      }

      return {
        success: true,
        message: {
          key: 'messages.operations.pocketGenerated',
          values: {
            paths: { key: 'messages.operations.pathCount', values: { count: total } },
            count: passCount
          }
        },
        status: 'success'
      };
    }
  }

  ROOT.ShapePocketHandler = ShapePocketHandler;
})();