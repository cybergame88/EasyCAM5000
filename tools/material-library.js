/*!
 * @file        tools/material-library.js
 * @description Material library (feed and speed data per stock material) and the feed/speed calculator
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

  // Held in a constant, not written into fetch(): build.js embeds the
  // library in dist, deletes the file, and checks every fetch('…json') literal.
  const MATERIALS_URL = '../tools/materials.json';
  const ID = /^[a-z][a-z0-9-]{1,31}$/;

  /** Why a library, or one material in it, is refused (materials.validation.* in en.json). */
  const refuse = (key, values = {}) => Object.assign(
    new Error(`[MaterialLibrary] ${key} ${JSON.stringify(values)}`),
    { i18n: { key: `materials.validation.${key}`, values } }
  );

  const isNumber = (v) => typeof v === 'number' && Number.isFinite(v);

  class MaterialLibrary {
    constructor() {
      this.materials = [];
      this.byId = new Map();
    }

    /** Loads the built-in library; shipped data must be valid. */
    async init() {
      const result = this.replace(await this.builtInData());
      if (result.failed.length > 0) {
        throw new Error(`[MaterialLibrary] materials.json: ${result.failed.map((f) => `${f.id}: ${f.detail}`).join('; ')}`);
      }
      return result;
    }

    /** The built-in library: embedded by build.js in dist, fetched in source. */
    async builtInData() {
      if (typeof EMBEDDED_MATERIALS !== 'undefined') return EMBEDDED_MATERIALS;
      const response = await fetch(MATERIALS_URL);
      if (!response.ok) throw new Error(`[MaterialLibrary] materials.json: HTTP ${response.status}`);
      return response.json();
    }

    /** Puts the built-in library back in place of a custom one (CustomFiles.remove). */
    async restoreBuiltIn() {
      return this.replace(await this.builtInData());
    }

    /**
     * Replaces the table with a library's valid materials. One bad material
     * does not stop the rest: each failure is reported with its id and reason.
     * A library with no valid material leaves the current table in place.
     * @returns {{imported: string[], failed: Array<{id: string, reason: Object|string, detail: string}>, total: number}}
     */
    replace(data) {
      if (!Array.isArray(data?.materials)) throw refuse('notLibrary');
      const imported = [];
      const failed = [];
      const next = new Map();
      for (const material of data.materials) {
        try {
          MaterialLibrary.validate(material);
          if (next.has(material.id)) throw refuse('duplicateId');
        } catch (e) {
          failed.push({ id: typeof material?.id === 'string' ? material.id : '(no id)', reason: e.i18n ?? e.message, detail: e.message });
          continue;
        }
        next.set(material.id, material);
        imported.push(material.id);
      }
      if (imported.length > 0) {
        this.byId = next;
        this.materials = [...next.values()];
      }
      return { imported, failed, total: data.materials.length };
    }

    static validate(m) {
      if (m === null || typeof m !== 'object') throw refuse('notObject');
      if (typeof m.id !== 'string' || !ID.test(m.id)) throw refuse('id');
      if (m.label !== undefined && (typeof m.label !== 'string' || m.label.length === 0 || m.label.length > 60)) throw refuse('label');
      const cl = m.chipLoad;
      const d = cl?.diameters;
      const v = cl?.values;
      if (!Array.isArray(d) || !Array.isArray(v) || d.length < 2 || d.length !== v.length) throw refuse('chipLoadShape');
      for (let i = 0; i < d.length; i++) {
        if (!isNumber(d[i]) || d[i] <= 0 || !isNumber(v[i]) || v[i] <= 0) throw refuse('chipLoadValues');
        if (i > 0 && d[i] <= d[i - 1]) throw refuse('chipLoadOrder');
      }
      if (!isNumber(m.surfaceSpeed) || m.surfaceSpeed <= 0) throw refuse('range', { field: 'surfaceSpeed' });
      if (!isNumber(m.plungeFactor) || m.plungeFactor < 0.05 || m.plungeFactor > 1) throw refuse('range', { field: 'plungeFactor' });
      if (!isNumber(m.depthFactor) || m.depthFactor <= 0 || m.depthFactor > 5) throw refuse('range', { field: 'depthFactor' });
      if (!isNumber(m.stepOver) || m.stepOver < 5 || m.stepOver > 100) throw refuse('range', { field: 'stepOver' });
    }

    get(id) {
      return this.byId.get(id) || null;
    }

    ids() {
      return this.materials.map((m) => m.id);
    }

    list() {
      return [...this.materials];
    }
  }

  /**
   * Feed and speed math. Pure: every input is passed in, so it runs in Node.
   */
  const FeedCalculator = {
    /**
     * Chip load (mm/tooth) for a diameter: linear between table points,
     * proportional to the diameter below the first point, flat above the last.
     */
    chipLoadAt(material, diameter) {
      const { diameters: d, values: v } = material.chipLoad;
      if (diameter <= d[0]) return v[0] * (diameter / d[0]);
      if (diameter >= d[d.length - 1]) return v[v.length - 1];
      for (let i = 1; i < d.length; i++) {
        if (diameter <= d[i]) {
          const t = (diameter - d[i - 1]) / (d[i] - d[i - 1]);
          return v[i - 1] + t * (v[i] - v[i - 1]);
        }
      }
      return v[v.length - 1];
    },

    /**
     * @param {Object} o
     * @param {Object} o.material - a MaterialLibrary entry
     * @param {number} o.diameter - cutting diameter, mm
     * @param {number} [o.flutes=2]
     * @param {string} [o.toolType='flat'] - tools.json type
     * @param {number} [o.spindleMin=0] - RPM
     * @param {number} [o.spindleMax=Infinity] - RPM
     * @param {number} [o.maxFeed=Infinity] - mm/min
     * @returns {{chipLoad:number, rpm:number, feedRate:number, plungeRate:number,
     *  depthPerPass:number, stepOver:number, limitedBy: string[]}}
     */
    calculate({ material, diameter, flutes = 2, toolType = 'flat', spindleMin = 0, spindleMax = Infinity, maxFeed = Infinity }) {
      if (!material || !(diameter > 0)) throw new Error('FeedCalculator: material and a positive diameter are required');
      const z = Math.max(1, Math.round(flutes || 2));
      const limitedBy = [];
      // Tapered and pointed tools cut with less edge than their nominal
      // diameter suggests; drills take a thinner chip per lip.
      const typeFactor = toolType === 'vbit' || toolType === 'taperedBall' ? 0.5
        : toolType === 'drill' ? 0.6
        : toolType === 'ball' ? 0.8
        : 1;
      const chipLoad = this.chipLoadAt(material, diameter) * typeFactor;
      const lo = Math.max(0, spindleMin || 0);
      const hi = Math.max(lo, spindleMax > 0 ? spindleMax : Infinity);
      let rpm = (material.surfaceSpeed * 1000) / (Math.PI * diameter);
      if (rpm > hi) { rpm = hi; limitedBy.push('spindleMax'); }
      if (rpm < lo) { rpm = lo; limitedBy.push('spindleMin'); }
      let feedRate = chipLoad * z * rpm;
      if (feedRate > maxFeed) {
        // Keep the chip: slow the spindle with the feed rather than rub.
        feedRate = maxFeed;
        limitedBy.push('maxFeed');
        const slower = feedRate / (chipLoad * z);
        rpm = Math.max(lo, Math.min(rpm, slower));
      }
      const actualChip = feedRate / (z * rpm);
      const plungeRate = feedRate * material.plungeFactor;
      return {
        chipLoad: actualChip,
        rpm: Math.round(rpm / 100) * 100 || Math.round(rpm),
        feedRate: Math.max(1, Math.round(feedRate)),
        plungeRate: Math.max(1, Math.round(plungeRate)),
        depthPerPass: +(diameter * material.depthFactor).toFixed(3),
        stepOver: material.stepOver,
        limitedBy
      };
    }
  };

  ROOT.MaterialLibrary = MaterialLibrary;
  ROOT.FeedCalculator = FeedCalculator;
  if (typeof module !== 'undefined' && module.exports) module.exports = { MaterialLibrary, FeedCalculator };
})();
