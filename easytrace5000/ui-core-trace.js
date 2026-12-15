/*!
 * @file        easytrace5000/ui-core-trace.js
 * @description EasyTrace5000 UI orchestrator. Extends BaseAppUI for shared
 *              renderer, viewport, status, controls, and theme logic.
 *              Adds Trace-specific panels, fusion, board transforms, tooltips.
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const D = window.CAMConfig.defaults;
  const debugState = D.debug;

  class EasyTraceUI extends BaseAppUI {
    constructor(ctrl) {
      super(ctrl);
      this.navTreePanel = null;
      this.traceOperationPanel = null;
      this.scene = null;
    }

    get operationPanel() {
      return this.traceOperationPanel;
    }

    async init() {
      try {
        // Shorthand refs - used heavily by board transform controls.
        // core.scene is the canonical owner; these avoid ~30 long-form lookups.
        this.scene = this.core.scene;
        await this.initShared();
        this.scene.addTransformListener(change => {
          this.renderer.render();
          if (debugState.enabled) this.debug(`[scene] transform change: ${change.action}`);
        });
        this.initTreePanel();
        this.traceOperationPanel = new TraceOperationPanel(this);
        this.traceOperationPanel.initBase({
          core: this.core,
          store: this.ctrl.parameterStore,
          renderer: this.ctrl.inputRenderer,
          appProfile:this.ctrl.appProfile});
        // Board transforms: origin offset, rotation, mirror.
        this.bindOriginFields('x-offset', 'y-offset');
        const onClick = (id, fn) => document.getElementById(id)?.addEventListener('click', fn);
        onClick('center-origin-btn', () => this.centerOrigin());
        onClick('bottom-left-origin-btn', () => this.bottomLeftOrigin());
        onClick('reset-origin-btn', () => this.revertOrigin());
        onClick('apply-set-origin-btn', () => this.commitOrigin());
        this.setupRotationControls();
        this.setupMirrorControls();
        this.setupDoubleSidedControls();
        this.setupPanelizationControls();
        this.setupSimulatorControls();
        this.debug('EasyTraceUI initialized');
        return true;
      } catch (error) {
        console.error('UI initialization failed:', error);
        this.setStatus(i18n.t('messages.view.uiInitFailed', { error }), 'error');
        return false;
      }
    }

    // ────────────────────────────────────────────────────────────────────
    // BaseAppUI Overrides
    // ────────────────────────────────────────────────────────────────────

    /**
     * Source layers, one theme colour per operation type. A stencil's generated
     * geometry is the aperture itself, so it keeps the stencil colour ahead of
     * the base's offset roles; only its preview reads as a preview. The base
     * answers the rest: black-and-white mode, laser fills, offsets and previews.
     */
    resolveLayerColor(layer) {
      const isStencil = layer.operationType === 'stencil' || layer.type === 'stencil';
      if (isStencil && !this.renderer?.options?.blackAndWhite) {
        const isPreview = layer.isPreview || layer.type === 'preview';
        return this.readCSSVar(isPreview ? '--color-geometry-preview' : '--color-geometry-source-stencil');
      }
      const base = super.resolveLayerColor(layer);
      if (base !== null) return base;
      switch (layer.type) {
        case 'isolation':
        case 'fused':
          return this.readCSSVar('--color-geometry-source-isolation');
        case 'clearing':
          return this.readCSSVar('--color-geometry-source-clearing');
        case 'drill':
          return this.readCSSVar('--color-geometry-source-drill');
        case 'cutout':
          return this.readCSSVar('--color-geometry-source-cutout');
        case 'silkscreen':
          return this.readCSSVar('--color-text-primary') || '#f8fafc';
        case 'soldermask':
          return '#22c55e';
        case 'drc':
          return '#ff3b30';
      }
      return layer.color || this.readCSSVar('--color-geometry-source-isolation');
    }

    getLayerZIndex(type, opts = {}) {
      const base = super.getLayerZIndex(type, opts);
      if (base !== null) return base;
      switch (type) {
        case 'isolation':
        case 'clearing':
          return 200;
        default:
          return 220;
      }
    }

    shouldRenderPrimitive(primitive, layerType) {
      if (primitive.properties?.isFused) return true;
      const role = primitive.properties?.role;
      if (role === 'drill_slot' || role === 'drill_milling_path' || role === 'peck_mark') return true;
      const opts = this.renderer.options;
      if (primitive.properties?.isCutout || layerType === 'cutout') return opts.showCutouts;
      if (primitive.properties?.isRegion) return opts.showRegions;
      if (primitive.properties?.isPad || primitive.properties?.isFlash) return opts.showPads;
      if (primitive.properties?.isTrace || primitive.properties?.stroke) return opts.showTraces;
      return true;
    }

    // ────────────────────────────────────────────────────────────────────
    // Panel Initialization
    // ────────────────────────────────────────────────────────────────────

    initTreePanel() {
      this.navTreePanel = new NavTreePanel(this);
      this.navTreePanel.init();
      this.navTreePanel.on('categoryClick', (opType) => this.ctrl.openFilePicker(opType));
      this.navTreePanel.on('select', ({ operation, stage }) => {
        this.handleOperationSelection(operation, stage || 'geometry');
      });
      this.navTreePanel.on('action', ({ id, action, artifactKey, layerName, element }) => {
        if (action === 'delete') { this.promptRemoveOperation(id); return; }
        if (action === 'visibility' && element) this.navTreePanel.toggleLayerVisibility(element, artifactKey, layerName);
      });
      this.navTreePanel.on('deleteGeometry', ({ fileId, geometryId }) => {
        const fileData = this.navTreePanel.nodes.get(fileId);
        const geoData = fileData?.geometries.get(geometryId);
        if (geoData) this.handleDeleteGeometry(fileId, fileData.operation, geoData.type);
      });
      this.navTreePanel.on('toggleSide', async ({ id }) => {
        const op = this.core.store.getOperation(id);
        if (!op) return;
        this.ctrl.history?.push(`Toggle side: ${op.file.name}`);
        const nextSide = op.side === 'bottom' ? 'top' : 'bottom';
        this.core.store.setOperationSide(id, nextSide);
        this.core.bumpSettingsRevision({ source: 'doubleSided', action: 'toggleSide', operationId: id });
        this.navTreePanel.refreshSideBadges();
        await this.rebuildLayers();
        this.ctrl.refresh3D();
        this.setStatus(`${op.file.name}: ${nextSide === 'bottom' ? 'Side 2 (Bottom - Flipped)' : 'Side 1 (Top)'}`, 'info');
      });
    }

    // ────────────────────────────────────────────────────────────────────
    // Board Transforms (origin/rotation/mirror)
    // ────────────────────────────────────────────────────────────────────
    setupRotationControls() {
      const rotationInput = document.getElementById('rotation-angle');
      const commitRotation = () => {
        this.scene.setRotation(parseFloat(rotationInput?.value) || 0);
        this.updateOriginDisplay();
        const el = document.getElementById('rotation-angle');
        if (el) el.value = (this.scene.transform.rotation || 0).toFixed(1);
        this.setStatus(i18n.t('messages.board.rotationSet', { angle: this.scene.transform.rotation.toFixed(1) }), 'success');
      };
      if (rotationInput) {
        rotationInput.addEventListener('keydown', e => {
          if (e.key === 'Enter') { rotationInput.blur(); commitRotation(); }
        });
      }
      document.getElementById("apply-rotation-btn")?.addEventListener("click", commitRotation);
      document.getElementById("reset-rotation-btn")?.addEventListener("click", () => {
        this.scene.resetRotation();
        this.updateOriginDisplay();
        this.setStatus(i18n.t('messages.board.rotationReset'), "success");
      });
      // Keep the field on the absolute board angle, except while typing.
      const syncRotation = () => {
        const el = document.getElementById('rotation-angle');
        if (el && document.activeElement !== el) { el.value = (this.scene.transform.rotation || 0).toFixed(1); }
      };
      this.scene.addTransformListener(syncRotation);
      syncRotation();
    }

    setupMirrorControls() {
      const toggleX = document.getElementById('mirror-x-toggle');
      const toggleY = document.getElementById('mirror-y-toggle');
      if (toggleX) toggleX.addEventListener('change', e => {
        this.scene.setMirrorX(e.target.checked);
        this.updateOriginDisplay();
        this.setStatus(i18n.t(e.target.checked ? 'messages.board.mirrorXOn' : 'messages.board.mirrorXOff'), 'info');
      });
      if (toggleY) toggleY.addEventListener('change', e => {
        this.scene.setMirrorY(e.target.checked);
        this.updateOriginDisplay();
        this.setStatus(i18n.t(e.target.checked ? 'messages.board.mirrorYOn' : 'messages.board.mirrorYOff'), 'info');
      });
      this.syncMirrorCheckboxes();
      this.scene.addTransformListener(() => this.syncMirrorCheckboxes());
    }

    syncMirrorCheckboxes() {
      const t = this.scene.transform;
      const dsEnabled = !!this.scene.doubleSided?.enabled;
      const toggleX = document.getElementById('mirror-x-toggle');
      const toggleY = document.getElementById('mirror-y-toggle');
      if (toggleX) {
        if (toggleX.checked !== t.mirrorX) toggleX.checked = t.mirrorX;
        toggleX.disabled = dsEnabled;
      }
      if (toggleY) {
        if (toggleY.checked !== t.mirrorY) toggleY.checked = t.mirrorY;
        toggleY.disabled = dsEnabled;
      }
    }

    /** Pin settings as typed in the Placement panel (preview before the pins exist). */
    dsPinOptions() {
      const num = (id, d) => { const v = parseFloat(document.getElementById(id)?.value); return Number.isFinite(v) ? v : d; };
      return {
        margin: num('alignment-pin-margin', 5),
        diameter: num('alignment-pin-diameter', 3),
        asymmetric: !!document.getElementById('alignment-pin-asymmetric')?.checked
      };
    }

    /** World-space 2D overlay: the double-sided fixture. */
    renderOverlay(ctx, core) {
      if (this.scene?.getDoubleSided?.().enabled) window.DoubleSidedDiagram?.drawWorld(ctx, core, this.scene, this.dsPinOptions());
    }

    setupDoubleSidedControls() {
      const toggle = document.getElementById('double-sided-toggle');
      const panel = document.getElementById('double-sided-controls');
      const modeSelect = document.getElementById('double-sided-alignment-mode');
      const pinsPanel = document.getElementById('ds-pins-panel');
      const jigPanel = document.getElementById('ds-jig-panel');
      const jig1X = document.getElementById('jig-side1-x');
      const jig1Y = document.getElementById('jig-side1-y');
      const jig2X = document.getElementById('jig-side2-x');
      const jig2Y = document.getElementById('jig-side2-y');
      const flipSelect = document.getElementById('double-sided-flip-axis');
      const topBtn = document.getElementById('view-side-top-btn');
      const bottomBtn = document.getElementById('view-side-bottom-btn');
      const createPinsBtn = document.getElementById('create-alignment-pins-btn');

      const drawDiagram = () => {
        window.DoubleSidedDiagram?.render(document.getElementById('ds-diagram'), this.scene, this.dsPinOptions());
        this.renderer?.render();
        if (this.ctrl.renderMode === '3d') this.ctrl.refresh3D();
      };
      ['alignment-pin-margin', 'alignment-pin-asymmetric', 'alignment-pin-diameter'].forEach(id =>
        document.getElementById(id)?.addEventListener('change', drawDiagram));

      const syncUI = () => {
        const ds = this.scene.getDoubleSided();
        if (toggle && toggle.checked !== ds.enabled) toggle.checked = ds.enabled;
        if (panel) panel.classList.toggle('hidden', !ds.enabled);
        if (modeSelect && modeSelect.value !== ds.alignmentMode) modeSelect.value = ds.alignmentMode;
        if (pinsPanel) pinsPanel.classList.toggle('hidden', ds.alignmentMode !== 'pins');
        if (jigPanel) jigPanel.classList.toggle('hidden', ds.alignmentMode !== 'jig');
        if (jig1X && document.activeElement !== jig1X) jig1X.value = ds.jig.side1.x;
        if (jig1Y && document.activeElement !== jig1Y) jig1Y.value = ds.jig.side1.y;
        if (jig2X && document.activeElement !== jig2X) jig2X.value = ds.jig.side2.x;
        if (jig2Y && document.activeElement !== jig2Y) jig2Y.value = ds.jig.side2.y;
        if (flipSelect && flipSelect.value !== ds.flipAxis) flipSelect.value = ds.flipAxis;
        if (topBtn) topBtn.classList.toggle('btn--active', ds.viewSide === 'top');
        if (bottomBtn) bottomBtn.classList.toggle('btn--active', ds.viewSide === 'bottom');
        this.syncMirrorCheckboxes();
        this.navTreePanel?.refreshSideBadges();
        drawDiagram();
      };

      const commitJig = () => {
        const x1 = parseFloat(jig1X?.value);
        const y1 = parseFloat(jig1Y?.value);
        const x2 = parseFloat(jig2X?.value);
        const y2 = parseFloat(jig2Y?.value);
        this.scene.setDoubleSided({
          jig: {
            side1: { x: Number.isFinite(x1) ? x1 : 0, y: Number.isFinite(y1) ? y1 : 0 },
            side2: { x: Number.isFinite(x2) ? x2 : 200, y: Number.isFinite(y2) ? y2 : 0 }
          }
        });
        syncUI();
        this.updateOriginDisplay();
        this.ctrl.refresh3D();
      };

      modeSelect?.addEventListener('change', (e) => {
        this.scene.setDoubleSided({ alignmentMode: e.target.value });
        syncUI();
        this.updateOriginDisplay();
        this.ctrl.refresh3D();
      });

      [jig1X, jig1Y, jig2X, jig2Y].forEach(el => el?.addEventListener('change', commitJig));

      toggle?.addEventListener('change', async (e) => {
        const enabled = e.target.checked;
        this.scene.setDoubleSided({ enabled });
        if (enabled) {
          for (const op of this.core.operations) {
            if (!op.sideExplicit && (op.type === 'drill' || op.type === 'cutout')) {
              op.side = 'bottom';
            }
          }
        }
        syncUI();
        this.updateOriginDisplay();
        await this.rebuildLayers();
        this.ctrl.refresh3D();
        this.setStatus(enabled ? 'Double-Sided PCB mode enabled' : 'Double-Sided PCB mode disabled', 'info');
      });

      flipSelect?.addEventListener('change', (e) => {
        this.scene.setDoubleSided({ flipAxis: e.target.value });
        syncUI();
        this.updateOriginDisplay();
        this.ctrl.refresh3D();
      });

      // Switching sides keeps machine coordinates still on screen, so in jig mode
      // the board visibly moves from stop 1 to stop 2 (world = machine + origin).
      const switchSide = (side) => {
        const r = this.renderer;
        const before = r?.originPosition ? { ...r.originPosition } : null;
        this.scene.setDoubleSided({ viewSide: side });
        const after = r?.originPosition;
        if (before && after && r.viewOffset && r.viewScale) {
          r.viewOffset.x -= (after.x - before.x) * r.viewScale;
          r.viewOffset.y += (after.y - before.y) * r.viewScale;
        }
      };

      topBtn?.addEventListener('click', () => {
        switchSide('top');
        syncUI();
        this.updateOriginDisplay();
        this.ctrl.refresh3D();
      });

      bottomBtn?.addEventListener('click', () => {
        switchSide('bottom');
        syncUI();
        this.updateOriginDisplay();
        this.ctrl.refresh3D();
      });

      createPinsBtn?.addEventListener('click', async () => {
        const diameter = parseFloat(document.getElementById('alignment-pin-diameter')?.value) || 3.0;
        const margin = parseFloat(document.getElementById('alignment-pin-margin')?.value) || 5.0;
        const depth = parseFloat(document.getElementById('alignment-pin-depth')?.value) || 3.5;
        const asymmetric = !!document.getElementById('alignment-pin-asymmetric')?.checked;
        await this.ctrl.generateAlignmentPins({ diameter, margin, depth, asymmetric });
      });

      this.scene.addTransformListener(syncUI);
      syncUI();
    }

    setupPanelizationControls() {
      document.getElementById('apply-panelize-btn')?.addEventListener('click', async () => {
        const cols = parseInt(document.getElementById('panel-cols')?.value, 10) || 1;
        const rows = parseInt(document.getElementById('panel-rows')?.value, 10) || 1;
        const gapX = parseFloat(document.getElementById('panel-gap-x')?.value) || 0;
        const gapY = parseFloat(document.getElementById('panel-gap-y')?.value) || 0;
        const num = (id) => parseFloat(document.getElementById(id)?.value);
        await EasyTraceFeatures?.panelizeBoard(this.ctrl, {
          cols, rows, gapX, gapY,
          separation: document.getElementById('panel-separation')?.value || 'gap',
          tabWidth: num('panel-tab-width'),
          tabsPerEdge: num('panel-tabs-per-edge'),
          holeDia: num('panel-hole-dia'),
          holePitch: num('panel-hole-pitch'),
          holeOffset: num('panel-hole-offset'),
          vScoreDepth: num('panel-vscore-depth') || null
        });
      });
      document.getElementById('reset-panelize-btn')?.addEventListener('click', async () => {
        await EasyTraceFeatures?.unpanelizeBoard(this.ctrl);
      });
      const sepSelect = document.getElementById('panel-separation');
      const syncSeparation = () => {
        document.getElementById('panel-bites-fields')?.classList.toggle('hidden', sepSelect?.value !== 'mouseBites');
        document.getElementById('panel-vscore-fields')?.classList.toggle('hidden', sepSelect?.value !== 'vScore');
      };
      sepSelect?.addEventListener('change', syncSeparation);
      syncSeparation();
      window.FiducialUI?.install(this.ctrl);
    }

    setupSimulatorControls() {
      const playBtn = document.getElementById('sim3d-play-btn');
      const stopBtn = document.getElementById('sim3d-stop-btn');
      const scrub = document.getElementById('sim3d-scrub');
      const speedSel = document.getElementById('sim3d-speed');

      playBtn?.addEventListener('click', () => {
        const sim = this.ctrl.renderer3D?.simulator;
        if (!sim || sim.duration <= 0) return;
        sim.setSpeed(parseFloat(speedSel?.value) || 5);
        if (sim.playing) sim.pause();
        else sim.play();
      });

      stopBtn?.addEventListener('click', () => {
        this.ctrl.renderer3D?.simulator?.stop();
      });

      scrub?.addEventListener('input', (e) => {
        const sim = this.ctrl.renderer3D?.simulator;
        if (!sim || sim.duration <= 0) return;
        sim.seek((parseFloat(e.target.value) || 0) / 1000);
      });

      speedSel?.addEventListener('change', (e) => {
        const sim = this.ctrl.renderer3D?.simulator;
        if (sim) sim.setSpeed(parseFloat(e.target.value) || 5);
      });
    }

    syncSimulatorHUD(sim) {
      const bar = document.getElementById('sim3d-bar');
      if (!bar) return;
      const in3D = this.ctrl.renderMode === '3d';
      const hasJob = !!(sim && sim.duration > 0);
      bar.classList.toggle('hidden', !(in3D && hasJob));
      if (!sim) return;

      const fmt = (sec) => {
        const s = Math.max(0, Math.floor(sec || 0));
        return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
      };
      const updateHUD = ({ time, duration, playing }) => {
        const playBtn = document.getElementById('sim3d-play-btn');
        const scrub = document.getElementById('sim3d-scrub');
        const timeEl = document.getElementById('sim3d-time');
        if (playBtn) playBtn.textContent = playing ? '⏸ Pause' : '▶ Play';
        if (scrub && duration > 0) scrub.value = String(Math.round((time / duration) * 1000));
        if (timeEl) timeEl.textContent = `${fmt(time)} / ${fmt(duration)}`;
      };
      sim.onUpdate = updateHUD;
      updateHUD({ time: sim.time, duration: sim.duration, playing: sim.playing });
    }

    centerOrigin() {
      const applied = this.scene.centerOriginOnBoard();
      this.updateOriginDisplay();
      this.setStatus(applied ? i18n.t('messages.board.originCenter') : i18n.t('messages.board.cannotCenter'), applied ? 'info' : 'error');
    }

    bottomLeftOrigin() {
      const applied = this.scene.setOriginToBottomLeft();
      this.updateOriginDisplay();
      this.setStatus(applied ? i18n.t('messages.board.originBottomLeft') : i18n.t('messages.board.cannotBottomLeft'), applied ? 'info' : 'error');
    }

    // ────────────────────────────────────────────────────────────────────
    // Renderer layer management
    // ────────────────────────────────────────────────────────────────────

    async collectLayers() {
      this.renderer.options.fuseGeometry ? await this.performFusion() : this.addSourceLayers();
      this.addOffsetLayers();
    }

    afterRebuildLayers() {
      this.updateOriginDisplay();
      this.updateStatistics();
    }

    onThemeChanged() { super.onThemeChanged(); this.rebuildLayers(); }

    onLocaleChanged() {
      super.onLocaleChanged();
      this.navTreePanel.relabel();
      // The language change put #board-size's static text back.
      this.updateOriginDisplay();
    }

    async performFusion() {
      if (this.core.geometryProcessor) this.core.geometryProcessor.clearCachedStates();
      const fusionOptions = { enableArcReconstruction: this.renderer.options.enableArcReconstruction };
      this.debug('performFusion()', fusionOptions);

      try {
        const fused = [];
        for (const operation of this.core.operations) {
          if (operation.type !== 'isolation' && operation.type !== 'clearing') continue;
          if (!operation.primitives?.length) continue;

          const result = await this.core.geometryProcessor.fuseGeometry(operation.primitives, fusionOptions);
          for (const p of result) {
            p.properties ||= {};
            p.properties.operationType = operation.type;
            // addFusedLayer buckets on this. Booleans emit new
            // primitives, so nothing carries it forward for free.
            p.properties.sourceOperationId = operation.id;
          }
          fused.push(...result);
        }

        if (this.renderer.options.showPreprocessed) this.addPreprocessedLayer();
        else this.addFusedLayer(fused);
        this.addSourceLayers((op) => op.type !== 'isolation' && op.type !== 'clearing');
      } catch (error) {
        console.error('Fusion error:', error);
        this.setStatus(i18n.t('messages.view.fusionFailed', { error }), 'error');
        this.addSourceLayers();
      }
    }

    addPreprocessedLayer() {
      const allPreprocessed = this.core.geometryProcessor?.cachedStates.preprocessedGeometry;
      if (!allPreprocessed?.length) return;
      const byOperation = new Map();
      allPreprocessed.forEach(p => {
        const opId = p.properties?.operationId || p._originalOperationId;
        if (opId) { if (!byOperation.has(opId)) byOperation.set(opId, []); byOperation.get(opId).push(p); }
      });
      byOperation.forEach((primitives, opId) => {
        const operation = this.core.store.getOperation(opId);
        if (operation) this.renderer.addLayer(window.LayerNaming.preprocessed(opId), primitives, {
          type: operation.type,
          visible: true,
          color: operation.color,
          isPreprocessed: true,
          zIndex: this.getLayerZIndex(operation.type, { operationType: operation.type })
        });
      });
    }

    addFusedLayer(fused) {
      if (!fused?.length) return;
      const byOperation = new Map();
      fused.forEach(p => { const opId = p.properties?.sourceOperationId; if (opId) { if (!byOperation.has(opId)) byOperation.set(opId, []); byOperation.get(opId).push(p); } });
      byOperation.forEach((primitives, opId) => {
        const operation = this.core.store.getOperation(opId);
        if (operation) {
          const layerName = window.LayerNaming.fused(opId);
          this.renderer.addLayer(layerName, primitives, {
            type: operation.type,
            operationType: operation.type,
            operationId: operation.id,
            role: 'source',
            visible: this.resolveLayerVisibility(operation, 'source', true),
            isFused: true,
            zIndex: this.getLayerZIndex(operation.type, { operationType: operation.type })
          });
        }
      });
    }

    /**
     * Source layers for every operation with primitives that `include`
     * accepts. A stencil's source starts hidden while its offsets show.
     */
    addSourceLayers(include = () => true) {
      for (const operation of this.core.operations) {
        if (!operation.primitives?.length || !include(operation)) continue;
        const hasVisibleOffsets =
          operation.offsets?.length > 0 && this.resolveLayerVisibility(operation, 'offsets', true);
        const defaultVis = !(operation.type === 'stencil' && hasVisibleOffsets);
        this.renderer.addLayer(window.LayerNaming.source(operation.id), operation.primitives, {
          type: operation.type,
          operationType: operation.type,
          operationId: operation.id,
          role: 'source',
          visible: this.resolveLayerVisibility(operation, 'source', defaultVis),
          zIndex: this.getLayerZIndex(operation.type, { operationType: operation.type }),
        });
      }
    }


    /**
     * Resolves layer visibility: user override > explicit default > global
     * toggle. Keyed by Artifact (source/offsets/offset_N/preview/toolpath),
     * not by layer name: a layer name embeds the operation id, so the record
     * could not be read by refresh3D or by anything that did not already
     * know which layer it was looking for.
     */
    resolveLayerVisibility(operation, artifactKey, defaultVisible) {
      const v = operation.layerVisibility?.[artifactKey];
      return v !== undefined ? v : defaultVisible;
    }

    addOffsetLayers(operations = this.core.operations) {
      operations.forEach((operation) => {
        if (operation.offsets?.length > 0) {
          const isLaser = this.core.machineClassOf(operation) === 'laser';
          const isCombined = operation.offsets[0]?.metadata?.offset?.combined || isLaser;

          if (isCombined) {
            const allPrimitives = operation.offsets.flatMap(o => o.primitives || []);
            if (allPrimitives.length > 0) {
              let offsetType = 'external';
              if (operation.offsets[0].distance < 0) offsetType = 'internal';
              else if (operation.offsets[0].distance === 0) offsetType = 'on';
              const isHatch = operation.offsets[0].metadata?.isHatch === true;
              const layerName = window.LayerNaming.offsetCombined(operation.id);
              this.renderer.addLayer(layerName, allPrimitives, {
                type: 'offset', visible: this.resolveLayerVisibility(operation, 'offsets', true),
                operationId: operation.id, operationType: operation.type, offsetType, pass: 1,
                distance: operation.offsets[0].distance, combined: true, metadata: operation.offsets[0].metadata, isHatch,
                zIndex: this.getLayerZIndex('offset', { operationType: operation.type, isHatch, strategy: operation.offsets[0].metadata?.strategy })
              });
            }
          } else {
            operation.offsets.forEach((offset, passIndex) => {
                if (offset.primitives?.length > 0) {
                  let offsetType = offset.distance > 0 ? 'external' : offset.distance < 0 ? 'internal' : 'on';
                  const isHatch = offset.metadata?.isHatch === true;
                  const layerName = window.LayerNaming.offsetPass(operation.id, passIndex + 1);
                  const isVisible = this.resolveLayerVisibility(operation, `offset_${passIndex}`, true) &&
                                    this.resolveLayerVisibility(operation, "offsets", true);
                  this.renderer.addLayer(layerName, offset.primitives, {
                    type: "offset", visible: isVisible,
                    operationId: operation.id, operationType: operation.type, offsetType, pass: offset.pass,
                    distance: offset.distance, combined: false, metadata: offset.metadata, isHatch,
                    zIndex: this.getLayerZIndex('offset', { operationType: operation.type, isHatch, strategy: offset.metadata?.strategy })
                  });
                }
            });
          }
        }

        // Preview layer
        if (operation.preview?.primitives?.length > 0) {
          const layerName = window.LayerNaming.preview(operation.id);
          this.renderer.addLayer(layerName, operation.preview.primitives, {
            type: 'preview', visible: this.resolveLayerVisibility(operation, 'preview', true),
            operationId: operation.id, operationType: operation.type, isPreview: true, metadata: operation.preview.metadata,
            zIndex: this.getLayerZIndex('preview', { operationType: operation.type })
          });
        }
      });
    }

    // ────────────────────────────────────────────────────────────────────
    // Display updates
    // ────────────────────────────────────────────────────────────────────

    updateOriginDisplay() {
      const sizeElement = document.getElementById('board-size');
      if (sizeElement && this.scene) {
        const b = this.scene.getVisualBounds() || this.scene.getBoardBounds();
        if (b) sizeElement.textContent = b.width.toFixed(1) + ' x ' + b.height.toFixed(1) + ' mm';
      }
      this.syncOriginFields(true);
    }

    updateStatistics() {
      const stats = this.core.store.getStats()
      const filesStat = document.getElementById('stat-files');
      if (filesStat) { const fileSet = new Set(this.core.operations.map(op => op.file.name)); filesStat.textContent = fileSet.size; }
      const opsStat = document.getElementById('stat-operations');
      if (opsStat) opsStat.textContent = stats.operations;
      const primStat = document.getElementById('stat-primitives');
      if (primStat) primStat.textContent = stats.totalPrimitives;
    }

    // ────────────────────────────────────────────────────────────────────
    // Operation management
    // ────────────────────────────────────────────────────────────────────

    /**
     * Confirms, then deletes. Named for the prompt, not the action:
     * removeOperation below does the delete.
     */
    promptRemoveOperation(operationId) {
      const op = this.core.store.getOperation(operationId);
      const name = op?.file?.name || i18n.t('dialogs.deleteOperation.unnamed');
      this.ctrl.confirmDestructive(i18n.t('dialogs.deleteOperation.title'), i18n.t('dialogs.deleteOperation.trace', { name }),
        () => this.removeOperation(operationId)
      );
    }

    removeOperation(operationId) {
      if (this.core.detachOperation(operationId)) {
        this.navTreePanel?.removeFileNode(operationId);
        if (this.traceOperationPanel) {
          if (this.traceOperationPanel.currentOperationId === operationId) {
            this.traceOperationPanel.clearProperties();
            const container = document.getElementById("property-form");
            container && (container.innerHTML = `<div class="property-empty">${i18n.html('panels.inspector.empty')}</div>`);
            const titleEl = document.getElementById("inspector-title");
            titleEl && (titleEl.textContent = i18n.t('panels.inspector.title'));
          } else {
            this.traceOperationPanel.refresh();
          }
        }
        this.rebuildLayers();
        this.updateStatistics();
        this.setStatus(i18n.t('messages.operations.removed'), "info");
      }
    }

    handleOperationSelection(operation, stage) {
      // Collapse the right sidebar controls to make room
      UIControls.collapseAllIn("#sidebar-right");
      // Tell the TraceOperationPanel to show the properties
      const container = document.getElementById('property-form');
      if (this.traceOperationPanel && container) this.traceOperationPanel.showOperationProperties(container, operation, stage);
    }

    handleDeleteGeometry(fileId, operation, type) {
      const hadPreview = !!operation.preview;
      this.core.store.deleteOperationGeometry(operation.id, type);
      // The record is the truth: a `false` left behind for anything this
      // delete re-shows would re-hide it on the next rebuild.
      const record = (operation.layerVisibility ||= {});
      delete record[NavTreePanel.artifactKeyOf(type)];
      if (hadPreview && !operation.preview) {
        delete record.offsets;
        operation.offsets.forEach((_, pi) => delete record[`offset_${pi}`]);
      }
      if (operation.type === 'stencil' && !operation.offsets.length) {
        delete record.source;
        const source = this.renderer.layers.get(window.LayerNaming.source(operation.id));
        if (source) source.visible = true;
      }
      // Re-lay this operation's offset and preview layers only: source and
      // fused layers stay, so fusion does not re-run.
      for (const [name, layer] of this.renderer.layers) {
        if (layer.operationId === operation.id && (layer.isOffset || layer.isPreview)) {
          this.renderer.layers.delete(name);
        }
      }
      this.addOffsetLayers([operation]);
      this.navTreePanel.updateFileGeometries(fileId, operation);
      this.navTreePanel.selectFile(fileId, operation);
      // refresh3D owns the world→machine map and the stock box; the renderer has neither.
      this.ctrl.refresh3D();
      this.renderer.render();
    }
  }

  window.EasyTraceUI = EasyTraceUI;
})();