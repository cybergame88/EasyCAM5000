/*!
 * @file        tools/tool-compat.js
 * @description Which tool suits which operation: per-operation rules on tool
 *              type and cutting width, used by the Tool Manager to mark each
 *              operation a tool can be listed for and to audit a library.
 *              Pure: no DOM. Reasons are message descriptors
 *              (tools.compat.* in en.json).
 * @license     AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const ROOT = globalThis;

  /**
   * Per operation type:
   *  ok    - tool types that do the job as intended
   *  warn  - tool types that work with a caveat: { type: reasonCode }
   *  width - cutting width (mm) outside which the tool is flagged:
   *          { max, min } with level 'warn'
   * A type in neither list cannot do the operation.
   */
  const RULES = {
    // EasyTrace5000
    isolation: { ok: ['flat', 'vbit', 'taperedBall'], warn: { corn: 'roughCutter' }, width: { max: 0.6 } },
    clearing: { ok: ['flat', 'corn', 'bull'], warn: { vbit: 'narrowSlow', taperedBall: 'narrowSlow', ball: 'roundFloor' } },
    soldermask: { ok: ['flat', 'vbit', 'taperedBall'], warn: { bull: 'roundFloor' }, width: { max: 3.2 } },
    silkscreen: { ok: ['vbit', 'taperedBall', 'flat'], width: { max: 0.5 } },
    drill: { ok: ['drill', 'flat'], warn: { corn: 'roughCutter' } },
    cutout: { ok: ['flat', 'corn'], warn: { bull: 'roundFloor' }, width: { min: 0.6 } },
    stencil: { ok: ['flat'] },
    // EasyShape5000
    profile: { ok: ['flat', 'corn', 'bull'], warn: { ball: 'roundFloor' } },
    pocket: { ok: ['flat', 'corn', 'bull'], warn: { ball: 'roundFloor' } },
    threadmill: { ok: ['flat'] },
    engrave: { ok: ['vbit', 'taperedBall'], warn: { flat: 'flatEngrave', ball: 'flatEngrave' }, width: { max: 1.0 } },
    vcarve: { ok: ['vbit'] },
    chamfer: { ok: ['vbit'] },
    // A flat is the usual roughing cutter for reliefs.
    relief: { ok: ['ball', 'taperedBall', 'bull', 'flat'] },
    rotary: { ok: ['ball', 'taperedBall', 'bull', 'flat'] }
  };

  const TAPERED = new Set(['vbit', 'taperedBall']);

  /** The width a tool cuts at the shallow depths these checks assume. */
  function cutWidth(tool) {
    const g = tool?.geometry || {};
    if (TAPERED.has(tool?.type)) return g.effectiveDiameter ?? g.tipDiameter ?? g.diameter;
    return g.diameter;
  }

  const reason = (code, values = {}) => ({ key: `tools.compat.${code}`, values });
  const round = (v) => Math.round(v * 1000) / 1000;

  const ToolCompat = {
    RULES,

    /** Operation types with a rule. */
    knows(opType) {
      return Object.hasOwn(RULES, opType);
    },

    /**
     * @param {Object} tool - a library record
     * @param {string} opType
     * @returns {{level: 'ok'|'warn'|'no', reason: ?Object}}
     */
    check(tool, opType) {
      const rule = RULES[opType];
      if (!rule) return { level: 'ok', reason: null };
      const type = tool?.type;
      let level = 'ok';
      let why = null;
      if (rule.ok.includes(type)) {
        level = 'ok';
      } else if (rule.warn && Object.hasOwn(rule.warn, type)) {
        level = 'warn';
        why = reason(rule.warn[type], { type });
      } else {
        return { level: 'no', reason: reason('typeNotSuited', { type, op: { key: `ops.${opType}.short` } }) };
      }
      const width = cutWidth(tool);
      if (rule.width && Number.isFinite(width)) {
        if (rule.width.max != null && width > rule.width.max + 1e-9) {
          return { level: 'warn', reason: reason('tooWide', { width: round(width), max: rule.width.max }) };
        }
        if (rule.width.min != null && width < rule.width.min - 1e-9) {
          return { level: 'warn', reason: reason('tooNarrow', { width: round(width), min: rule.width.min }) };
        }
      }
      return { level, reason: why };
    },

    /** The operation types (of those given) a tool fully suits. */
    suggest(tool, opTypes) {
      return opTypes.filter(op => ToolCompat.check(tool, op).level === 'ok');
    },

    /**
     * A library against the operation types in use:
     *  issues    - every listed operation a tool does not suit, or suits
     *              with a caveat
     *  uncovered - operation types no tool is listed for
     * @param {Array} tools
     * @param {string[]} opTypes
     */
    audit(tools, opTypes) {
      const issues = [];
      const covered = new Set();
      for (const tool of tools) {
        for (const op of tool.operations || []) {
          if (!opTypes.includes(op)) continue;
          covered.add(op);
          const result = ToolCompat.check(tool, op);
          if (result.level !== 'ok') issues.push({ toolId: tool.id, op, ...result });
        }
      }
      const uncovered = opTypes.filter(op => !covered.has(op));
      return { issues, uncovered };
    }
  };

  ROOT.ToolCompat = ToolCompat;
})();
