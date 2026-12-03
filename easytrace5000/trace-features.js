/*!
 * @file        easytrace5000/trace-features.js
 * @description Extended EasyTrace5000 features:
 *              - Unused Copper (Non-Copper) Clearing
 *              - Board Panelization (MxN array with gap)
 *              - Project Save / Load (.easytrace.json)
 *              - Undo / Redo History
 *              - CAM DRC (Design Rule Check & visual overlay)
 * @license     AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const ROOT = globalThis;

  /**
   * Snapshot-based Undo/Redo manager for EasyTrace5000 workspace state
   * (board transform, double-sided state, operation sides & panelization).
   */
  class TraceHistory {
    constructor(ctrl, maxDepth = 30) {
      this.ctrl = ctrl;
      this.maxDepth = maxDepth;
      this.undoStack = [];
      this.redoStack = [];
      this._restoring = false;
    }

    capture() {
      const scene = this.ctrl.core.scene;
      return {
        transform: scene.getTransform(),
        doubleSided: scene.getDoubleSided(),
        panelConfig: this.ctrl.panelConfig ? { ...this.ctrl.panelConfig } : null,
        operations: this.ctrl.core.operations.map(op => ({
          id: op.id,
          type: op.type,
          side: op.side,
          sideExplicit: !!op.sideExplicit,
          isAlignmentPin: !!op.isAlignmentPin,
          fileName: op.file?.name || op.type,
          content: op.file?.content || null,
          params: this.ctrl.parameterStore.getAllParameters(op.id),
          isolationSelection: (op.isolationSelection || []).slice(),
          layerVisibility: { ...(op.layerVisibility || {}) }
        }))
      };
    }

    push(label = 'Change') {
      if (this._restoring) return;
      this.undoStack.push({ label, state: this.capture() });
      if (this.undoStack.length > this.maxDepth) this.undoStack.shift();
      this.redoStack.length = 0;
      this.syncButtons();
    }

    async undo() {
      if (this.undoStack.length === 0) return false;
      const entry = this.undoStack.pop();
      this.redoStack.push({ label: entry.label, state: this.capture() });
      await this.restore(entry.state);
      this.syncButtons();
      this.ctrl.ui?.setStatus(`Undo: ${entry.label}`, 'info');
      return true;
    }

    async redo() {
      if (this.redoStack.length === 0) return false;
      const entry = this.redoStack.pop();
      this.undoStack.push({ label: entry.label, state: this.capture() });
      await this.restore(entry.state);
      this.syncButtons();
      this.ctrl.ui?.setStatus(`Redo: ${entry.label}`, 'info');
      return true;
    }

    async restore(snapshot) {
      this._restoring = true;
      try {
        const scene = this.ctrl.core.scene;
        const t = snapshot.transform;
        if (t) {
          scene.transform.origin = { ...t.origin };
          scene.transform.rotation = t.rotation;
          scene.transform.rotationCenter = { ...t.rotationCenter };
          scene.transform.mirrorX = !!t.mirrorX;
          scene.transform.mirrorY = !!t.mirrorY;
          scene.transform.mirrorCenter = { ...t.mirrorCenter };
        }
        if (snapshot.doubleSided) {
          scene.setDoubleSided(snapshot.doubleSided);
        } else {
          scene.notifyTransformChange('historyRestore');
        }
        for (const savedOp of snapshot.operations || []) {
          const op = this.ctrl.core.store.getOperation(savedOp.id);
          if (!op) continue;
          op.side = savedOp.side;
          op.sideExplicit = savedOp.sideExplicit;
          op.layerVisibility = { ...(savedOp.layerVisibility || {}) };
          if (savedOp.isolationSelection) op.isolationSelection = savedOp.isolationSelection.slice();
          EasyTraceFeatures.applyOperationParams(this.ctrl, op, savedOp.params);
        }
        if (this.ctrl.panelConfig && !snapshot.panelConfig) {
          await EasyTraceFeatures.unpanelizeBoard(this.ctrl, { recordHistory: false });
        } else if (snapshot.panelConfig) {
          await EasyTraceFeatures.panelizeBoard(this.ctrl, { ...snapshot.panelConfig, recordHistory: false });
        }
        this.ctrl.ui?.updateOriginDisplay();
        this.ctrl.ui?.navTreePanel?.refreshSideBadges();
        await this.ctrl.ui?.rebuildLayers();
        this.ctrl.refresh3D();
      } finally {
        this._restoring = false;
      }
    }

    syncButtons() {
      if (typeof document === 'undefined') return;
      const undoBtn = document.getElementById('btn-undo');
      const redoBtn = document.getElementById('btn-redo');
      if (undoBtn) undoBtn.disabled = this.undoStack.length === 0;
      if (redoBtn) redoBtn.disabled = this.redoStack.length === 0;
    }
  }

  const EasyTraceFeatures = {
    TraceHistory,

    /**
     * 1. Unused Copper (Non-Copper / Full-Board) Clearing
     */
    async createUnusedCopperClearing(ctrl, { margin = 0.2 } = {}) {
      const core = ctrl.core;
      const activeSide = core.scene?.doubleSided?.enabled ? core.scene.doubleSided.viewSide : 'top';
      const isoOps = core.operations.filter(
        op => op.type === 'isolation' && op.primitives?.length > 0 && (!core.scene?.doubleSided?.enabled || op.side === activeSide)
      );
      if (isoOps.length === 0) {
        ctrl.ui?.setStatus('Load an Isolation copper file before clearing unused copper.', 'warning');
        return null;
      }

      const copperPrimitives = isoOps.flatMap(op => op.primitives);
      const cutoutOp = core.operations.find(op => op.type === 'cutout' && op.primitives?.length > 0);
      let outlinePrimitives = cutoutOp?.primitives || null;

      // Fall back to boardBounds rectangle if no cutout file is loaded
      if (!outlinePrimitives) {
        const b = core.scene.getBoardBounds();
        if (!b) return null;
        const pad = 1.0;
        const pts = [
          { x: b.minX - pad, y: b.minY - pad },
          { x: b.maxX + pad, y: b.minY - pad },
          { x: b.maxX + pad, y: b.maxY + pad },
          { x: b.minX - pad, y: b.maxY + pad }
        ];
        outlinePrimitives = [new PolygonPrimitive([{ points: pts, isHole: false }], { isRegion: true, polarity: 'dark' })];
      }

      const unusedPolys = await core.generateUnusedCopperPolygon(copperPrimitives, outlinePrimitives, margin);
      if (!unusedPolys || unusedPolys.length === 0) {
        ctrl.ui?.setStatus('No unused copper area found to clear.', 'info');
        return null;
      }

      ctrl.history?.push('Clear Unused Copper');
      const sideLabel = activeSide === 'bottom' ? 'Bottom' : 'Top';
      const label = `Unused Copper (${sideLabel})`;

      // Replace existing unused copper op on the same side
      const existing = core.operations.find(op => op.isUnusedCopper && op.side === activeSide);
      if (existing) {
        core.detachOperation(existing.id);
        ctrl.ui?.navTreePanel?.removeFileNode(existing.id);
      }

      const op = core.store.createOperation('clearing', { label });
      op.side = activeSide;
      op.sideExplicit = true;
      op.isUnusedCopper = true;
      op.warnings = [];
      op.primitives = unusedPolys.map((p, idx) => {
        p.properties ||= {};
        p.properties.operationId = op.id;
        p.properties.operationType = 'clearing';
        p.properties.shapeKey = `unused_${idx}`;
        return p;
      });
      op.bounds = core.ingest.recalculateBounds(op.primitives);

      const fileId = ctrl.ui?.navTreePanel?.addFileNode(op);
      if (fileId) ctrl.ui.navTreePanel.updateFileGeometries(fileId, op);
      ctrl.ui?.navTreePanel?.refreshSideBadges();
      core.updateBoardBounds();
      await ctrl.ui?.rebuildLayers();
      ctrl.ui?.updateStatistics();
      ctrl.refresh3D();
      ctrl.ui?.setStatus(`Generated unused copper clearing (${unusedPolys.length} region(s)) for ${sideLabel}.`, 'success');
      return op;
    },

    /**
     * 2. Board Panelization (M x N array)
     */
    async panelizeBoard(ctrl, {
      cols = 2, rows = 1, gapX = 5, gapY = 5, recordHistory = true,
      separation = 'gap', tabWidth = 4, tabsPerEdge = 2, holeDia = 0.5, holePitch = 0.8, holeOffset = 0, vScoreDepth = null
    } = {}) {
      const c = Math.max(1, Math.min(10, Math.floor(Number(cols) || 1)));
      const r = Math.max(1, Math.min(10, Math.floor(Number(rows) || 1)));
      const gx = Math.max(0, Number(gapX) || 0);
      const gy = Math.max(0, Number(gapY) || 0);

      const targetOps = ctrl.core.operations.filter(op => !op.isAlignmentPin && !op.isPanelBites && !op.isVScore && op.primitives?.length > 0);
      if (targetOps.length === 0) {
        ctrl.ui?.setStatus('Load PCB files before panelizing.', 'warning');
        return false;
      }

      if (recordHistory) ctrl.history?.push(`Panelize ${c}x${r}`);

      // Snapshot originals once so repeated panelize calls always start from 1x1
      for (const op of targetOps) {
        if (!op._prePanelPrimitives) {
          op._prePanelPrimitives = op.primitives;
          op._prePanelBounds = op.bounds ? { ...op.bounds } : null;
        }
      }

      const baseBounds = GeometryUtils.mergeBounds(targetOps.map(op => op._prePanelBounds || op.bounds));
      if (!baseBounds) return false;
      const stepX = (baseBounds.maxX - baseBounds.minX) + gx;
      const stepY = (baseBounds.maxY - baseBounds.minY) + gy;

      for (const op of targetOps) {
        const basePrims = op._prePanelPrimitives;
        if (c === 1 && r === 1) {
          op.primitives = basePrims;
        } else {
          const tiled = [];
          for (let row = 0; row < r; row++) {
            for (let col = 0; col < c; col++) {
              const dx = col * stepX;
              const dy = row * stepY;
              const m = TransformMath.translation(dx, dy);
              for (const prim of basePrims) {
                const clone = (col === 0 && row === 0)
                  ? prim
                  : GeometryUtils.transformPrimitive(prim, m);
                if (clone) tiled.push(clone);
              }
            }
          }
          op.primitives = tiled;
        }
        op.bounds = ctrl.core.ingest.recalculateBounds(op.primitives);
        if (op.type === 'drill') ctrl.core.getHandler('drill').postParsePrimitives(op);
        ctrl.core.store.resetOperationState(op.id);
        const fn = ctrl.ui?.navTreePanel?.getNodeByOperationId(op.id);
        if (fn) ctrl.ui.navTreePanel.updateFileGeometries(fn.id, op);
      }

      // Board separation: breakaway tabs + perforations, or score lines.
      const single = c === 1 && r === 1;
      const sep = !single && (separation === 'mouseBites' || separation === 'vScore') ? separation : 'gap';
      const sepOpts = {
        tabWidth: Math.max(0.5, Number(tabWidth) || 4),
        tabsPerEdge: Math.max(1, Math.min(10, Math.floor(Number(tabsPerEdge) || 2))),
        holeDia: Math.max(0.1, Number(holeDia) || 0.5),
        holePitch: Math.max(0.1, Number(holePitch) || 0.8),
        holeOffset: Number(holeOffset) || 0
      };
      const thickness = Number(ctrl.core.settings?.machine?.stock?.thickness) || 1.6;
      const vDepth = Math.abs(Number(vScoreDepth)) || +(thickness / 3).toFixed(3);
      this.removePanelSeparationOps(ctrl);
      const cutoutOps = targetOps.filter(op => op.type === 'cutout');
      for (const op of cutoutOps) delete op.panelTabs;
      let sepNote = '';
      if (sep !== 'gap') {
        // Board edges come from the outline itself; the array step stays
        // the tiling step, so the real gap is the step minus the outline.
        const outline = GeometryUtils.mergeBounds(cutoutOps.map(op => op._prePanelBounds || op.bounds).filter(Boolean)) || baseBounds;
        const w = outline.maxX - outline.minX, h = outline.maxY - outline.minY;
        const tiles = PanelLayout.tiles(outline, c, r, stepX - w, stepY - h);
        if (sep === 'mouseBites') {
          const layout = PanelLayout.mouseBites(tiles, { cols: c, rows: r, ...sepOpts });
          for (const op of cutoutOps) op.panelTabs = layout.tabs;
          await this.createPanelOp(ctrl, 'drill', 'Mouse Bites', { isPanelBites: true },
            layout.holes.map((p, idx) => new CirclePrimitive({ x: p.x, y: p.y }, sepOpts.holeDia / 2, {
              role: 'drill_hole', diameter: sepOpts.holeDia, isPanelBites: true, operationType: 'drill', shapeKey: `bite_${idx}`
            })),
            { toolDiameter: sepOpts.holeDia, cutDepth: -(thickness + 0.2) });
          sepNote = `, ${layout.tabs.length} tab(s), ${layout.holes.length} perforation hole(s)`;
          if (cutoutOps.length === 0) sepNote += ' - no cutout operation to leave the tabs in';
          if (Math.min(c > 1 ? stepX - w : Infinity, r > 1 ? stepY - h : Infinity) < 0.3) {
            sepNote += ' - the gap is too narrow for a routed channel';
          }
        } else {
          const lines = PanelLayout.vScoreLines(tiles, c, r);
          const p = PanelLayout.panelBounds(tiles);
          // Scored boards stay joined: only the panel's outer edge is routed.
          for (const op of cutoutOps) {
            op.primitives = [new PathPrimitive([{
              points: [{ x: p.minX, y: p.minY }, { x: p.maxX, y: p.minY }, { x: p.maxX, y: p.maxY }, { x: p.minX, y: p.maxY }, { x: p.minX, y: p.minY }],
              isHole: false, nestingLevel: 0, parentId: null, arcSegments: [], curveIds: []
            }], { polarity: 'dark', closed: true, isPanelOutline: true, operationType: 'cutout' })];
            op.bounds = ctrl.core.ingest.recalculateBounds(op.primitives);
            ctrl.core.store.resetOperationState(op.id);
          }
          await this.createPanelOp(ctrl, 'silkscreen', 'V-Score', { isVScore: true },
            lines.map((l, idx) => new PathPrimitive([{ points: [{ x: l.x1, y: l.y1 }, { x: l.x2, y: l.y2 }], isHole: false, closed: false, arcSegments: [], curveIds: [] }],
              { closed: false, stroke: true, fill: false, strokeWidth: 0.1, isVScore: true, operationType: 'silkscreen', shapeKey: `vscore_${idx}` })),
            { cutDepth: -vDepth });
          sepNote = `, ${lines.length} V-score line(s) at ${vDepth} mm`;
        }
      }

      ctrl.panelConfig = single ? null : {
        cols: c, rows: r, gapX: gx, gapY: gy, separation: sep, ...sepOpts, vScoreDepth: sep === 'vScore' ? vDepth : null
      };
      ctrl.core.updateBoardBounds();
      ctrl.ui?.navTreePanel?.refreshSideBadges?.();
      await ctrl.ui?.rebuildLayers();
      ctrl.ui?.updateOriginDisplay();
      ctrl.ui?.updateStatistics();
      ctrl.refresh3D();
      ctrl.ui?.setStatus(
        single ? 'Panelization reset to 1x1.' : `Panelized board to ${c}x${r} (gap ${gx}x${gy} mm${sepNote}).`,
        'success'
      );
      return true;
    },

    /** Drops the operations a panel separation generated (perforations, score lines). */
    removePanelSeparationOps(ctrl) {
      for (const op of ctrl.core.operations.filter(o => o.isPanelBites || o.isVScore)) {
        ctrl.core.detachOperation(op.id);
        ctrl.ui?.navTreePanel?.removeFileNode(op.id);
      }
    },

    /** A synthetic top-side operation holding generated panel geometry. */
    async createPanelOp(ctrl, type, label, flags, primitives, params) {
      if (primitives.length === 0) return null;
      const op = ctrl.core.store.createOperation(type, { label });
      Object.assign(op, flags);
      op.side = 'top';
      op.sideExplicit = true;
      op.warnings = [];
      for (const p of primitives) p.properties.operationId = op.id;
      op.primitives = primitives;
      op.bounds = ctrl.core.ingest.recalculateBounds(op.primitives);
      if (type === 'drill') ctrl.core.getHandler('drill').postParsePrimitives(op);
      this.applyOperationParams(ctrl, op, params);
      const fileId = ctrl.ui?.navTreePanel?.addFileNode(op);
      if (fileId) ctrl.ui.navTreePanel.updateFileGeometries(fileId, op);
      return op;
    },

    /**
     * Seeds an operation's parameters: the profile/tool defaults, with
     * `params` laid on top as user overrides. ParameterStore.setParameter
     * takes (id, stage, name, value) - a three-argument call files the
     * value under a bogus stage and stops the defaults from ever loading,
     * which leaves the operation with no tool, feed or tool number.
     */
    applyOperationParams(ctrl, op, params = {}) {
      const overrides = new Set(Array.isArray(op.userOverrides) ? op.userOverrides : op.userOverrides || []);
      op.settings = { ...(op.settings || {}) };
      for (const [k, v] of Object.entries(params || {})) {
        if (v === undefined) continue;
        op.settings[k] = v;
        overrides.add(k);
      }
      op.userOverrides = overrides;
      ctrl.parameterStore.loadFromOperation(op);
    },

    async unpanelizeBoard(ctrl, { recordHistory = true } = {}) {
      return this.panelizeBoard(ctrl, { cols: 1, rows: 1, gapX: 0, gapY: 0, recordHistory });
    },

    /**
     * 3. Save / Load Project (.easytrace.json)
     */
    serializeProject(ctrl) {
      const core = ctrl.core;
      return {
        format: 'easytrace-project',
        version: 1,
        savedAt: new Date().toISOString(),
        machineClass: core.machineClass,
        userSettings: core.userSettings || {},
        transform: core.scene.getTransform(),
        doubleSided: core.scene.getDoubleSided(),
        panelConfig: ctrl.panelConfig || null,
        operations: core.operations.map(op => ({
          type: op.type,
          fileName: op.file?.name || op.type,
          content: op.file?.content || null,
          side: op.side || 'top',
          sideExplicit: !!op.sideExplicit,
          isAlignmentPin: !!op.isAlignmentPin,
          isUnusedCopper: !!op.isUnusedCopper,
          params: ctrl.parameterStore.getAllParameters(op.id),
          isolationSelection: (op.isolationSelection || []).map(p => ({ x: p.x, y: p.y })),
          layerVisibility: { ...(op.layerVisibility || {}) }
        }))
      };
    },

    async exportProjectFile(ctrl) {
      const payload = this.serializeProject(ctrl);
      const firstOp = ctrl.core.operations[0];
      const base = (firstOp?.file?.name || 'project').replace(/\.[^.]+$/, '');
      const filename = `${base}.easytrace.json`;
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      try {
        const saved = await ctrl.saveBlob(blob, filename);
        if (!saved) {
          ctrl.ui?.setStatus('Project save cancelled.', 'info');
          return null;
        }
      } catch (error) {
        console.error('[TraceFeatures] Project save failed:', error);
        ctrl.ui?.setStatus(`Project save failed: ${error.message || error}`, 'error');
        return null;
      }
      ctrl.ui?.setStatus(`Saved project to ${filename}`, 'success');
      return payload;
    },

    async importProjectJSON(ctrl, jsonText) {
      const data = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText;
      if (!data || data.format !== 'easytrace-project') {
        throw new Error('Invalid EasyTrace5000 project file.');
      }

      ctrl.clearWorkspace();
      if (data.machineClass) ctrl.setMachineClass(data.machineClass);
      if (data.userSettings) {
        for (const [k, v] of Object.entries(data.userSettings)) {
          ctrl.core.setSetting?.(k, v);
        }
      }

      for (const item of data.operations || []) {
        if (!item.content) continue; // synthetic ops (pins/unused copper) can be regenerated
        const op = ctrl.core.store.createOperation(item.type, { label: item.fileName });
        op.file.content = item.content;
        op.side = item.side || 'top';
        op.sideExplicit = !!item.sideExplicit;
        op.layerVisibility = { ...(item.layerVisibility || {}) };
        if (Array.isArray(item.isolationSelection)) {
          op.isolationSelection = item.isolationSelection
            .filter(p => Number.isFinite(p?.x) && Number.isFinite(p?.y))
            .map(p => ({ x: p.x, y: p.y }));
        }
        ctrl.ui?.navTreePanel?.addFileNode(op);
        await ctrl.core.ingest.parseOperation(op);
        this.applyOperationParams(ctrl, op, item.params);
        const fn = ctrl.ui?.navTreePanel?.getNodeByOperationId(op.id);
        if (fn) ctrl.ui.navTreePanel.updateFileGeometries(fn.id, op);
      }

      if (data.panelConfig) {
        await this.panelizeBoard(ctrl, { ...data.panelConfig, recordHistory: false });
      }
      ctrl.core.updateBoardBounds();

      const scene = ctrl.core.scene;
      if (data.transform) {
        scene.setOrigin(data.transform.origin.x, data.transform.origin.y);
        scene.setRotation(data.transform.rotation || 0, data.transform.rotationCenter);
        scene.setMirrorX(!!data.transform.mirrorX);
        scene.setMirrorY(!!data.transform.mirrorY);
      }
      if (data.doubleSided) scene.setDoubleSided(data.doubleSided);

      ctrl.ui?.navTreePanel?.refreshSideBadges();
      await ctrl.ui?.rebuildLayers();
      ctrl.ui?.updateOriginDisplay();
      ctrl.ui?.updateStatistics();
      ctrl.refresh3D();
      ctrl.ui?.setStatus(`Loaded project (${ctrl.core.operations.length} operation(s)).`, 'success');
      return true;
    },

    /**
     * A tapered bit's real cut width at the operation's cut depth, against
     * the tool diameter its offsets were planned with. Null when the
     * operation does not use a tapered (V-bit / tapered ball) tool.
     * erosion: copper lost on each side of every edge (mm, ≥ 0).
     */
    vbitWidthCheck(ctrl, op, params = null) {
      if (typeof ToolLibrary === 'undefined') return null;
      const p = params || ctrl.parameterStore.getAllParameters(op.id);
      const tool = p.tool ? ctrl.core.toolLibrary?.getTool(p.tool) : null;
      if (!tool || !ToolLibrary.isTapered(tool)) return null;
      const depth = Math.abs(Number(p.cutDepth) || 0);
      const width = ToolLibrary.cutWidthAtDepth(tool, depth);
      const planned = Number(p.toolDiameter) || 0;
      if (!(width > 0)) return null;
      return { tool, depth, width, planned, erosion: Math.max(0, (width - planned) / 2) };
    },

    /**
     * Copper layers loaded in the workspace, for via classification and the
     * annular ring check.
     */
    copperLayers(ctrl) {
      return ctrl.core.operations
        .filter(op => (op.type === 'isolation' || op.type === 'clearing') && op.primitives?.length)
        .map(op => ({ op, side: op.side || 'top', primitives: op.primitives }));
    },

    /**
     * Via / rivet list: every drill hole classified as a via, in machine
     * coordinates of its operation's side, with the rivet that fits it.
     */
    collectVias(ctrl) {
      const TV = ROOT.TraceVias;
      const core = ctrl.core;
      const handler = core.getHandler?.('drill');
      const rows = [];
      if (!TV || !handler) return rows;
      for (const op of core.operations.filter(o => o.type === 'drill')) {
        const params = ctrl.parameterStore.getAllParameters(op.id);
        handler.ensureDrillTable(op, params);
        const machine = core.pipelineContext?.getTransforms?.(op)?.machineMatrix;
        for (const hole of TV.holesOf(op.primitives)) {
          if (!hole.prim.properties.isVia) continue;
          const p = machine && ROOT.TransformMath ? TransformMath.applyToPoint(machine, { x: hole.x, y: hole.y }) : { x: hole.x, y: hole.y };
          rows.push({
            x: p.x, y: p.y, diameter: hole.diameter, side: op.side || 'top',
            rivet: TV.suggestRivet(hole.diameter), reason: hole.prim.properties.viaReason
          });
        }
      }
      return rows;
    },

    async exportViaList(ctrl) {
      const rows = this.collectVias(ctrl);
      if (rows.length === 0) {
        ctrl.ui?.setStatus(i18n.t('messages.vias.none'), 'warning');
        return null;
      }
      const csv = ROOT.TraceVias.viaCSV(rows);
      const firstDrill = ctrl.core.operations.find(o => o.type === 'drill');
      const base = (firstDrill?.file?.name || 'board').replace(/\.[^.]+$/, '');
      try {
        const saved = await ctrl.saveBlob(new Blob([csv], { type: 'text/csv' }), `${base}-vias.csv`);
        if (!saved) {
          ctrl.ui?.setStatus(i18n.t('messages.export.cancelled'), 'info');
          return null;
        }
      } catch (error) {
        console.error('[TraceFeatures] Via list export failed:', error);
        ctrl.ui?.setStatus(i18n.t('messages.vias.failed', { error: error.message || error }), 'error');
        return null;
      }
      ctrl.ui?.setStatus(i18n.t('messages.vias.exported', { count: rows.length }), 'success');
      return rows;
    },

    /**
     * DRC checks that need drill tooling or boolean geometry:
     *  - annular ring left after drilling (pad clearance - drilled radius)
     *  - holes smaller than the smallest cutter the library has for drilling
     *  - copper split or removed by a V-bit cutting wider than planned
     * Pushes into issues/markers and returns the counts for the summary.
     */
    async extendedDRC(ctrl, issues, markers) {
      const TV = ROOT.TraceVias;
      const counts = { vias: 0, annular: 0, undrillable: 0, split: 0, vanished: 0 };
      if (!TV) return counts;
      const core = ctrl.core;
      const handler = core.getHandler?.('drill');
      const layers = this.copperLayers(ctrl);
      const mark = (x, y, r) => markers.push(new CirclePrimitive({ x, y }, r, { role: 'drc_marker', stroke: true, strokeWidth: 0.15 }));
      const MAX_LISTED = 12;

      for (const op of core.operations.filter(o => o.type === 'drill' && o.primitives?.length)) {
        const params = ctrl.parameterStore.getAllParameters(op.id);
        const minRing = Number.isFinite(Number(params.minAnnularRing)) ? Number(params.minAnnularRing) : 0.15;
        if (handler) handler.ensureDrillTable(op, params);
        const holes = TV.holesOf(op.primitives);
        counts.vias += holes.filter(h => h.prim.properties.isVia).length;

        // (a) Annular ring after drilling
        let listed = 0;
        for (const hole of holes) {
          const key = DrillHandler.rowKey(hole.diameter, false, !!hole.prim.properties.viaRow);
          const entry = handler ? handler.resolveDrillRow(op.drillTable?.rows?.[key], params, key) : null;
          const drilled = TV.drilledDiameter(hole.diameter, entry);
          let ring = Infinity;
          for (const layer of layers) {
            const hit = TV.copperAt(layer.primitives, hole.x, hole.y);
            if (hit.pad) ring = Math.min(ring, TV.annularRing(hit.padClearance, drilled));
          }
          if (!Number.isFinite(ring) || ring >= minRing - 1e-6) continue;
          counts.annular++;
          mark(hole.x, hole.y, Math.max(drilled, 0.8));
          if (listed++ < MAX_LISTED) {
            issues.push({
              severity: ring <= 0 ? 'error' : 'warning',
              operation: op.file.name,
              message: i18n.t(ring <= 0 ? 'messages.drc.ringBroken' : 'messages.drc.ringThin', {
                ring: ring.toFixed(3), min: minRing.toFixed(3), drilled: drilled.toFixed(3), x: hole.x.toFixed(2), y: hole.y.toFixed(2)
              })
            });
          }
        }

        // (c) Holes smaller than any cutter the library offers for drilling
        const smallest = TV.smallestTool(core.toolLibrary?.getToolsForOperation?.('drill'));
        if (smallest) {
          const bySize = new Map();
          for (const hole of holes) {
            if (hole.diameter >= smallest - 1e-6) continue;
            counts.undrillable++;
            mark(hole.x, hole.y, Math.max(smallest, 0.8));
            bySize.set(hole.diameter.toFixed(3), (bySize.get(hole.diameter.toFixed(3)) || 0) + 1);
          }
          for (const [size, count] of bySize) {
            issues.push({
              severity: 'error',
              operation: op.file.name,
              message: i18n.t('messages.drc.holeTooSmall', { count, size, smallest: smallest.toFixed(3) })
            });
          }
        }
      }

      // (b) Copper cut through: erode the copper by what a V-bit cuts beyond
      // the planned width and look for pieces that split or disappear.
      const gp = core.geometryProcessor;
      for (const op of core.operations.filter(o => o.type === 'isolation' && o.primitives?.length && o.offsets?.length)) {
        const params = ctrl.parameterStore.getAllParameters(op.id);
        const vbit = this.vbitWidthCheck(ctrl, op, params);
        const erosion = vbit?.erosion > 0.005 ? vbit.erosion : 0;
        if (!erosion || !gp) continue;
        try {
          const fused = await gp.fuseGeometry(op.primitives);
          const eroded = await gp.offsetGeometry(fused, -erosion, { joinType: 'round' });
          const { splits, vanished } = TV.splitPieces(TV.outerPieces(fused), TV.outerPieces(eroded));
          counts.split += splits.length;
          counts.vanished += vanished.length;
          let listed = 0;
          for (const s of splits) {
            if (s.at) mark(s.at.x, s.at.y, Math.max(vbit.width * 2, 0.8));
            if (listed++ < MAX_LISTED && s.at) {
              issues.push({
                severity: 'error',
                operation: op.file.name,
                message: i18n.t('messages.drc.traceSplit', { pieces: s.fragments, width: vbit.width.toFixed(3), x: s.at.x.toFixed(2), y: s.at.y.toFixed(2) })
              });
            }
          }
          for (const v of vanished) {
            mark(v.at.x, v.at.y, Math.max(vbit.width * 2, 0.8));
            if (listed++ < MAX_LISTED) {
              issues.push({
                severity: 'error',
                operation: op.file.name,
                message: i18n.t('messages.drc.copperRemoved', { width: vbit.width.toFixed(3), x: v.at.x.toFixed(2), y: v.at.y.toFixed(2) })
              });
            }
          }
        } catch (error) {
          console.warn('[TraceFeatures] Trace split check failed:', error);
        }
      }
      return counts;
    },

    /**
     * 4. CAM DRC (Trace Isolation & Depth Rule Checker)
     */
    async runCamDRC(ctrl) {
      const core = ctrl.core;
      const issues = [];
      const markers = [];
      const stockThickness = core.settings?.machine?.stock?.thickness || 1.6;

      for (const op of core.operations) {
        const params = ctrl.parameterStore.getAllParameters(op.id);
        const toolDia = Number(params.toolDiameter) || 0.2;
        const cutDepth = Number(params.cutDepth) || 0;

        // 1. Through-cut depth check for drill and cutout
        if ((op.type === 'drill' || op.type === 'cutout') && Math.abs(cutDepth) < stockThickness) {
          issues.push({
            severity: 'warning',
            operation: op.file.name,
            message: `Cut depth (${cutDepth.toFixed(2)} mm) is shallower than board thickness (${stockThickness.toFixed(2)} mm).`
          });
        }

        // 2. Isolation DRC: unisolated copper, invalidated offsets, narrow trace / pad clearance
        if (op.type === 'isolation' && op.primitives?.length > 0) {
          if (!op.offsets || op.offsets.length === 0) {
            issues.push({
              severity: 'warning',
              operation: op.file.name,
              message: 'Isolation offsets have not been generated yet.'
            });
          } else if (op.isInvalidated) {
            issues.push({
              severity: 'error',
              operation: op.file.name,
              message: 'Generated offsets are invalidated; regenerate before export.'
            });
          }

          // A V-bit run deeper than its planned width cuts wider than the
          // offsets assumed: every copper edge moves in by `erosion`.
          const vbit = this.vbitWidthCheck(ctrl, op, params);
          const erosion = vbit?.erosion > 0.005 ? vbit.erosion : 0;
          const cutWidth = vbit ? Math.max(toolDia, vbit.width) : toolDia;
          if (erosion > 0) {
            issues.push({
              severity: 'error',
              operation: op.file.name,
              message: `V-bit cuts ${vbit.width.toFixed(3)} mm wide at ${vbit.depth.toFixed(3)} mm depth, but offsets were planned for ${toolDia.toFixed(3)} mm: copper edges lose ${erosion.toFixed(3)} mm each side (traces ${(2 * erosion).toFixed(3)} mm narrower). Reduce the depth or set Tool Diameter to ${vbit.width.toFixed(3)} mm and regenerate.`
            });
          }

          // Check minimum trace width vs effective tool diameter & close pad spacing
          const padCenters = [];
          let erodedHits = 0;
          for (const p of op.primitives) {
            const w = p.properties?.strokeWidth || p.properties?.width || 0;
            if (erosion > 0 && p.properties?.isTrace && w > 0 && erodedHits < 5 && w - 2 * erosion < Math.max(0.1, w * 0.5)) {
              erodedHits++;
              const b = p.bounds || p.getBounds?.();
              const cx = b ? (b.minX + b.maxX) / 2 : 0;
              const cy = b ? (b.minY + b.maxY) / 2 : 0;
              issues.push({
                severity: 'error',
                operation: op.file.name,
                message: `Trace ${w.toFixed(3)} mm wide would be eroded to ${Math.max(0, w - 2 * erosion).toFixed(3)} mm by the V-bit at (${cx.toFixed(1)}, ${cy.toFixed(1)}).`
              });
              markers.push(new CirclePrimitive({ x: cx, y: cy }, Math.max(cutWidth * 1.5, 0.8), {
                role: 'drc_marker',
                stroke: true,
                strokeWidth: 0.15
              }));
            }
            if (p.properties?.isTrace && w > 0 && w < toolDia * 0.6) {
              const b = p.bounds || p.getBounds?.();
              const cx = b ? (b.minX + b.maxX) / 2 : 0;
              const cy = b ? (b.minY + b.maxY) / 2 : 0;
              issues.push({
                severity: 'warning',
                operation: op.file.name,
                message: `Thin trace (${w.toFixed(3)} mm) may be over-cut or lifted by Ø${toolDia.toFixed(3)} mm tool.`
              });
              markers.push(new CirclePrimitive({ x: cx, y: cy }, Math.max(toolDia * 1.5, 0.8), {
                role: 'drc_marker',
                stroke: true,
                strokeWidth: 0.15
              }));
              break; // cap per-op repetitive trace warnings
            }
            if ((p.properties?.isPad || p.properties?.isFlash) && p.center && p.radius > 0) {
              padCenters.push({ x: p.center.x, y: p.center.y, r: p.radius });
            }
          }

          // Pairwise pad-to-pad clearance check (capped for performance)
          const limit = Math.min(padCenters.length, 300);
          let clearanceHits = 0;
          for (let i = 0; i < limit && clearanceHits < 10; i++) {
            const a = padCenters[i];
            for (let j = i + 1; j < limit && clearanceHits < 10; j++) {
              const b = padCenters[j];
              const gap = Math.hypot(b.x - a.x, b.y - a.y) - a.r - b.r;
              if (gap > 0.005 && gap < cutWidth) {
                clearanceHits++;
                const mx = (a.x + b.x) / 2;
                const my = (a.y + b.y) / 2;
                issues.push({
                  severity: 'error',
                  operation: op.file.name,
                  message: cutWidth > toolDia
                    ? `Pad clearance (${gap.toFixed(3)} mm) is narrower than the V-bit cut width at depth (${cutWidth.toFixed(3)} mm) at (${mx.toFixed(1)}, ${my.toFixed(1)}).`
                    : `Pad clearance (${gap.toFixed(3)} mm) is smaller than tool diameter (Ø${toolDia.toFixed(3)} mm) at (${mx.toFixed(1)}, ${my.toFixed(1)}).`
                });
                markers.push(new CirclePrimitive({ x: mx, y: my }, Math.max(cutWidth, 0.7), {
                  role: 'drc_marker',
                  stroke: true,
                  strokeWidth: 0.18
                }));
              }
            }
          }
        }
      }

      const counts = await this.extendedDRC(ctrl, issues, markers);

      // Render DRC markers on a dedicated 2D overlay layer
      if (ctrl.ui?.renderer) {
        ctrl.ui.renderer.layers.delete('drc_warnings');
        if (markers.length > 0) {
          ctrl.ui.renderer.addLayer('drc_warnings', markers, {
            type: 'drc',
            visible: true,
            color: '#ff3b30',
            zIndex: 900
          });
        }
        ctrl.ui.renderer.render();
      }

      const errorCount = issues.filter(i => i.severity === 'error').length;
      const warnCount = issues.filter(i => i.severity === 'warning').length;
      if (issues.length === 0) {
        ctrl.ui?.setStatus('CAM DRC passed: no trace or depth issues detected.', 'success');
      } else {
        ctrl.ui?.setStatus(`CAM DRC found ${errorCount} error(s), ${warnCount} warning(s).`, errorCount > 0 ? 'error' : 'warning');
        if (ctrl.modalManager?.showWarning) {
          const listHTML = issues.map(i =>
            `<li style="margin-bottom:6px;"><strong style="color:${i.severity === 'error' ? 'var(--color-error,#ff4444)' : 'var(--color-warning,#eab308)'}">[${i.severity.toUpperCase()}]</strong> <em>${i.operation}</em>: ${i.message}</li>`
          ).join('');
          ctrl.modalManager.showWarning('CAM DRC Report', null, {
            bodyHTML: `<p>Found <strong>${errorCount}</strong> error(s) and <strong>${warnCount}</strong> warning(s). Flagged locations are marked in red on the 2D canvas.</p><p>${i18n.html('messages.drc.summary', counts)}</p><ul style="max-height:260px;overflow:auto;padding-left:18px;">${listHTML}</ul>`,
            confirmText: 'Clear Markers',
            cancelText: 'Keep Markers',
            onConfirm: () => {
              ctrl.ui?.renderer?.layers.delete('drc_warnings');
              ctrl.ui?.renderer?.render();
            }
          });
        }
      }
      return { ok: errorCount === 0, errorCount, warnCount, issues, counts, markerCount: markers.length };
    }
  };

  /**
   * Isolation scope "selected": picks copper nets on the 2D canvas. While
   * active it replaces the canvas tool - left-click picks a net (Shift/Ctrl
   * adds or removes), a drag still pans, Escape ends. Picks are stored as
   * points in file coordinates on operation.isolationSelection, so they
   * survive regeneration, undo and project save.
   */
  const NetPicker = {
    state: null,

    isActive(ctrl, operationId = null) {
      return !!this.state && (operationId == null || this.state.operationId === operationId);
    },

    start(ctrl, operation, onChange = null) {
      this.stop(ctrl);
      const tc = ctrl.ui?.toolController;
      if (!tc || typeof BaseTool === 'undefined') return false;
      // Picking happens on the 2D canvas; clicks in the 3D view never reach it.
      if (ctrl.renderMode === '3d' && typeof ctrl.exit3DMode === 'function') ctrl.exit3DMode();
      const pan = new PanZoomTool({ allowedButtons: [0, 1, 2] });
      const tool = new BaseTool();
      tool.name = 'NetPickTool';
      let down = null;
      tool.onActivate = (ctx) => { if (ctx.canvas) ctx.canvas.style.cursor = 'crosshair'; };
      tool.onDeactivate = (ctx) => { if (ctx.canvas) ctx.canvas.style.cursor = ''; pan.onDeactivate(ctx); };
      tool.onPointerDown = (d, ctx) => {
        down = { x: d.clientX, y: d.clientY, button: d.button, add: d.shiftKey || d.ctrlKey || d.metaKey };
        return pan.onPointerDown(d, ctx);
      };
      tool.onPointerMove = (d, ctx) => pan.onPointerMove(d, ctx);
      tool.onPointerUp = (d, ctx) => {
        pan.onPointerUp(d, ctx);
        if (down && down.button === 0 && Math.hypot(d.clientX - down.x, d.clientY - down.y) < 5) {
          this.pickAt(ctrl, d.canvasX, d.canvasY, down.add).catch(e => console.warn('[NetPicker] pick failed:', e));
        }
        down = null;
        return true;
      };
      tool.onWheel = (d, ctx) => pan.onWheel(d, ctx);
      const onKey = (e) => {
        if (e.key === 'Escape') {
          this.stop(ctrl);
          onChange?.();
        }
      };
      document.addEventListener('keydown', onKey);
      this.state = { operationId: operation.id, previousTool: tc.defaultTool, onKey, onChange };
      tc.setDefaultTool(tool);
      this.highlight(ctrl, operation).catch(() => {});
      ctrl.ui?.setStatus(i18n.t('messages.operations.netPickActive'), 'info');
      return true;
    },

    stop(ctrl) {
      if (!this.state) return;
      const { previousTool, onKey } = this.state;
      this.state = null;
      document.removeEventListener('keydown', onKey);
      ctrl.ui?.toolController?.setDefaultTool(previousTool);
    },

    /** Canvas pixels → file coordinates (inverse of the workspace transform). */
    toSource(ctrl, canvasX, canvasY) {
      const world = ctrl.ui.renderer.canvasToWorld(canvasX, canvasY);
      return TransformMath.applyToPoint(ctrl.core.scene.getWorkspaceInverse(), world);
    },

    async pickAt(ctrl, canvasX, canvasY, add) {
      const state = this.state;
      const operation = state ? ctrl.core.store.getOperation(state.operationId) : null;
      if (!operation) return;
      const pt = this.toSource(ctrl, canvasX, canvasY);
      const handler = ctrl.core.getHandler('isolation');
      const nets = await handler.getNets(operation, operation.primitives);
      const scope = ROOT.TraceIsolationScope;
      const net = nets.find(n => scope.pointInPrimitive(pt, n));
      if (!net) {
        ctrl.ui?.setStatus(i18n.t('messages.operations.netPickMiss'), 'warning');
        return;
      }
      const current = operation.isolationSelection || [];
      let next;
      if (add) {
        const inNet = current.filter(p => scope.pointInPrimitive(p, net));
        next = inNet.length > 0 ? current.filter(p => !inNet.includes(p)) : [...current, pt];
      } else {
        next = [pt];
      }
      await this.setSelection(ctrl, operation, next);
      state.onChange?.();
    },

    async setSelection(ctrl, operation, points) {
      operation.isolationSelection = points.map(p => ({ x: p.x, y: p.y }));
      const store = ctrl.core.store;
      if (operation.offsets?.length) {
        store.bumpOperationRevision(operation.id, 'geometry');
        store.refreshStaleFlags(operation.id, { key: 'messages.operations.netSelectionChanged' });
        ctrl.ui?.traceOperationPanel?.onInvalidated?.(operation);
      }
      ctrl.ui?.setStatus(i18n.t('panels.operation.netCard.count', { count: points.length }), 'info');
      await this.highlight(ctrl, operation);
    },

    /** Draws the picked nets on their own overlay layer. */
    async highlight(ctrl, operation) {
      const renderer = ctrl.ui?.renderer;
      if (!renderer) return;
      renderer.layers.delete('isolation_nets');
      const points = operation.isolationSelection || [];
      if (points.length > 0) {
        const nets = await ctrl.core.getHandler('isolation').getNets(operation, operation.primitives);
        const picked = ROOT.TraceIsolationScope.selectNets(nets, points);
        if (picked.length > 0) {
          renderer.addLayer('isolation_nets', picked, { type: 'netselect', visible: true, color: '#f59e0b', zIndex: 880 });
        }
      }
      renderer.render();
    }
  };
  EasyTraceFeatures.netPicker = NetPicker;

  ROOT.EasyTraceFeatures = EasyTraceFeatures;
})();
