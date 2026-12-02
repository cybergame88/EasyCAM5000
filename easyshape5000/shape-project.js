/*!
 * @file        easyshape5000/shape-project.js
 * @description EasyShape5000 project save / open (.easyshape.json).
 *              A project stores the imported source files (SVG text, STL
 *              bytes as base64) and everything the user did on top of them:
 *              the scene tree (groups, labels, lock/visibility, transforms),
 *              the operation buckets with their parameters, the workspace
 *              origin, the stock placement and the job's machine and G-code
 *              settings. Opening replays the imports - the same parsers on
 *              the same bytes give the same shapes - then rebuilds the tree
 *              and the buckets on top. Generated offsets and toolpaths are
 *              not stored: they are regenerated from the restored state.
 * @license     AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const ROOT = globalThis;
  const FORMAT = 'easyshape-project';
  const VERSION = 1;
  // Only these setting categories describe the job; theme, language and
  // other preferences stay the user's.
  const SETTING_CATEGORIES = ['machine', 'gcode'];

  // ────────────────────────────────────────────────────────────────────
  // Helpers
  // ────────────────────────────────────────────────────────────────────

  function bytesToBase64(bytes) {
    let binary = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(binary);
  }

  function base64ToBytes(text) {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  /** Leaf values of a nested settings object as [dot.path, value] pairs. */
  function flattenSettings(obj, prefix = '', out = []) {
    for (const [key, value] of Object.entries(obj || {})) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (value && typeof value === 'object' && !Array.isArray(value)) flattenSettings(value, path, out);
      else out.push([path, value]);
    }
    return out;
  }

  function cloneTransform(t) {
    return JSON.parse(JSON.stringify(t || {}));
  }

  // ────────────────────────────────────────────────────────────────────
  // Serialize
  // ────────────────────────────────────────────────────────────────────

  function serializeNode(node) {
    const base = {
      id: node.id,
      kind: node.kind,
      label: node.label,
      visible: node.visible !== false,
      locked: !!node.locked,
      transform: cloneTransform(node.transform)
    };
    if (node.kind === 'shape') {
      return { ...base, sourceKey: node.projectSourceKey ?? null, importIndex: node.projectImportIndex ?? null };
    }
    return { ...base, collapsed: !!node.collapsed, children: (node.children || []).map(serializeNode) };
  }

  /** Drops shapes the project cannot rebuild (no recorded source) and groups left empty. */
  function pruneUnrestorable(nodes) {
    const out = [];
    for (const n of nodes) {
      if (n.kind === 'shape') {
        if (n.sourceKey !== null && n.importIndex !== null) out.push(n);
        continue;
      }
      n.children = pruneUnrestorable(n.children);
      if (n.children.length > 0) out.push(n);
    }
    return out;
  }

  function collectSourceKeys(nodes, keys = new Set()) {
    for (const n of nodes) {
      if (n.kind === 'shape') keys.add(n.sourceKey);
      else collectSourceKeys(n.children, keys);
    }
    return keys;
  }

  function serialize(ctrl) {
    const scene = ctrl.scene;
    const tree = pruneUnrestorable(scene.root.children.map(serializeNode));
    const usedKeys = collectSourceKeys(tree);
    const sources = [];
    for (const [key, src] of ctrl.projectSources || []) {
      if (!usedKeys.has(key)) continue;
      sources.push({
        key,
        name: src.name,
        kind: src.kind,
        encoding: src.kind === 'stl' ? 'base64' : 'text',
        data: src.kind === 'stl' ? bytesToBase64(src.bytes) : src.text
      });
    }
    // The open form's edits belong to its bucket before they are read.
    ctrl.ui.shapeOperationPanel?.saveCurrentState?.();
    const fileRootIds = new Map();
    for (const [name, group] of scene.fileRoots) fileRootIds.set(group.id, name);
    const markFileRoots = (nodes) => {
      for (const n of nodes) {
        if (n.kind === 'shape') continue;
        if (fileRootIds.has(n.id)) n.fileRoot = fileRootIds.get(n.id);
        markFileRoots(n.children);
      }
    };
    markFileRoots(tree);

    const buckets = (ctrl.ui.opsPanel?.getAllBuckets() || []).map(bucket => {
      const op = ctrl.core.store.getOperation(bucket.id);
      const settings = Object.keys(bucket.settings || {}).length
        ? bucket.settings
        : ctrl.parameterStore.getAllParameters(bucket.id);
      return {
        type: bucket.type,
        label: bucket.label,
        shapeRefs: [...bucket.shapeRefs],
        settings: JSON.parse(JSON.stringify(settings || {})),
        layerVisibility: { ...(op?.layerVisibility || {}) }
      };
    });

    const settings = {};
    for (const category of SETTING_CATEGORIES) {
      for (const [path, value] of flattenSettings(ctrl.core.userSettings?.[category], category)) settings[path] = value;
    }

    return {
      format: FORMAT,
      version: VERSION,
      app: 'EasyShape5000',
      savedAt: new Date().toISOString(),
      machineClass: ctrl.core.machineClass || 'router',
      settings,
      workspace: {
        transform: scene.getTransform(),
        stockPlacement: { ...ctrl.stockPlacement },
        originAnchor: ctrl.originAnchor,
        hasFitStockOnce: !!ctrl._hasFitStockOnce
      },
      sources,
      scene: tree,
      buckets
    };
  }

  // ────────────────────────────────────────────────────────────────────
  // Restore
  // ────────────────────────────────────────────────────────────────────

  function validate(data) {
    if (!data || typeof data !== 'object' || data.format !== FORMAT) {
      throw new Error(i18n.t('messages.project.invalid'));
    }
    if (typeof data.version !== 'number' || data.version > VERSION) {
      throw new Error(i18n.t('messages.project.newerVersion', { version: String(data.version) }));
    }
    if (!Array.isArray(data.sources) || !Array.isArray(data.scene)) {
      throw new Error(i18n.t('messages.project.invalid'));
    }
  }

  /**
   * Rebuilds a scene from a parsed project. Throws on a file it cannot
   * read; the workspace is only cleared once the file has been checked.
   */
  async function restore(ctrl, data) {
    validate(data);
    const scene = ctrl.scene;
    ctrl.clearWorkspace();
    if (data.machineClass) ctrl.setMachineClass?.(data.machineClass);
    for (const [path, value] of Object.entries(data.settings || {})) {
      try { ctrl.core.setSetting(path, value); }
      catch (e) { console.warn(`[ShapeProject] Setting ${path} not restored:`, e); }
    }

    // 1. Replay every import. Each returns its shapes in import order.
    const shapesBySource = new Map();
    const warnings = [];
    for (const src of data.sources) {
      let result;
      if (src.kind === 'svg') {
        result = ctrl.addSVGContent(src.name, src.data, src.key);
      } else if (src.kind === 'stl') {
        const bytes = src.encoding === 'base64' ? base64ToBytes(src.data) : new TextEncoder().encode(src.data);
        result = ctrl.addSTLBuffer(src.name, bytes.buffer, src.key);
      } else if (src.kind === 'dxf') {
        result = ctrl.addDXFContent(src.name, src.data, src.key);
      } else if (src.kind === 'text' && window.ShapeText) {
        // The spec carries its font bytes; the group is re-marked once the tree is rebuilt.
        try { result = ShapeText.addTextContent(ctrl, JSON.parse(src.data), src.name, src.key); }
        catch (e) { console.warn('[ShapeProject] Text not rebuilt:', e); result = null; }
      } else {
        warnings.push(src.name);
        continue;
      }
      if (!result?.success) {
        warnings.push(src.name);
        continue;
      }
      shapesBySource.set(src.key, result.shapes);
    }

    // 2. Rebuild the tree on the replayed shapes.
    const idMap = new Map(); // saved id -> new node
    const fileRoots = new Map();
    const meshNodes = [];
    // An array or copy reuses an import's shape: the first use takes the
    // replayed node, every further use gets a copy of it.
    const usedShapes = new Set();
    const build = (saved) => {
      if (saved.kind === 'shape') {
        let node = shapesBySource.get(saved.sourceKey)?.[saved.importIndex];
        if (!node) return null;
        if (usedShapes.has(node)) {
          if (!ROOT.ShapeLayout?.cloneNode) return null;
          node = ROOT.ShapeLayout.cloneNode(node);
        } else {
          usedShapes.add(node);
        }
        node.label = saved.label ?? node.label;
        node.visible = saved.visible !== false;
        node.locked = !!saved.locked;
        Object.assign(node.transform, cloneTransform(saved.transform));
        node.markDirty();
        if (node.mesh) meshNodes.push(node);
        idMap.set(saved.id, node);
        return node;
      }
      const group = new GroupNode(saved.label || '');
      group.visible = saved.visible !== false;
      group.locked = !!saved.locked;
      group.collapsed = !!saved.collapsed;
      Object.assign(group.transform, cloneTransform(saved.transform));
      for (const child of saved.children || []) {
        const built = build(child);
        if (built) group.addChild(built);
      }
      if (group.children.length === 0) return null;
      group.markDirty();
      if (saved.fileRoot) fileRoots.set(saved.fileRoot, group);
      idMap.set(saved.id, group);
      return group;
    };
    const top = data.scene.map(build).filter(Boolean);
    scene.root.children = [];
    for (const node of top) scene.root.addChild(node);
    scene.nodeIndex.clear();
    scene.nodeIndex.set(scene.root.id, scene.root);
    const index = (n) => {
      scene.nodeIndex.set(n.id, n);
      if (n.children) n.children.forEach(index);
    };
    scene.root.children.forEach(index);
    scene.fileRoots.clear();
    for (const [name, group] of fileRoots) scene.fileRoots.set(name, group);
    // Text groups keep their settings so they stay editable.
    for (const src of data.sources) {
      if (src.kind !== 'text' || !window.ShapeText) continue;
      const group = fileRoots.get(src.name);
      try { if (group) ShapeText.markTextGroup(group, JSON.parse(src.data), src.name); }
      catch (e) { /* already warned above */ }
    }
    // A tilted mesh's footprint follows its tilt.
    for (const node of meshNodes) {
      if (node.transform.rotationX || node.transform.rotationY) ctrl.refreshMeshFootprint(node);
    }
    scene.recomputeBoardBoundsFromShapes();

    // 3. Workspace placement.
    const ws = data.workspace || {};
    if (ws.transform?.origin) {
      scene.setOrigin(ws.transform.origin.x, ws.transform.origin.y);
      ctrl.ui.commitOrigin?.(null);
    }
    if (ws.stockPlacement) ctrl.stockPlacement = { minX: 0, minY: 0, marginZ: 0, ...ws.stockPlacement };
    if (ws.originAnchor) ctrl.originAnchor = ws.originAnchor;
    ctrl._hasFitStockOnce = !!ws.hasFitStockOnce;

    // 4. Buckets, in their saved order, with their parameters.
    let bucketCount = 0;
    for (const saved of data.buckets || []) {
      const refs = (saved.shapeRefs || []).map(id => idMap.get(id)).filter(n => n?.kind === 'shape').map(n => n.id);
      if (refs.length === 0) continue;
      const bucketId = ctrl.ui.opsPanel.createBucket(ctrl.core, scene, saved.type, saved.label, refs);
      const bucket = ctrl.ui.opsPanel.getBucket(bucketId);
      bucket.settings = { ...(saved.settings || {}) };
      ctrl.parameterStore.loadFromOperation(bucket.toParamSource());
      const op = ctrl.core.store.getOperation(bucketId);
      if (op) op.layerVisibility = { ...(saved.layerVisibility || {}) };
      ctrl.ui.opsPanel.updateBucketDOM(bucket, ctrl.core);
      bucketCount++;
    }

    ctrl.history.clear();
    ctrl.ui.renderMachineSettings?.();
    ctrl.ui.renderAll();
    ctrl.sync3DToggleAvailability?.();
    await ctrl.ui.rebuildLayers?.();
    requestAnimationFrame(() => ctrl.ui.zoomFit());
    ctrl.refresh3D?.();
    return { shapes: idMap.size, buckets: bucketCount, warnings };
  }

  // ────────────────────────────────────────────────────────────────────
  // Entry points used by the controller
  // ────────────────────────────────────────────────────────────────────

  function projectFileName(ctrl) {
    const first = ctrl.projectSources?.values().next().value;
    const base = (first?.name || 'project').replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}._-]+/gu, '_') || 'project';
    return `${base}.easyshape.json`;
  }

  async function save(ctrl) {
    if (ctrl.scene.shapeCount() === 0) {
      ctrl.ui.setStatus(i18n.t('messages.project.nothingToSave'), 'warning');
      return false;
    }
    let payload;
    try {
      payload = serialize(ctrl);
    } catch (error) {
      console.error('[ShapeProject] Serialize failed:', error);
      ctrl.ui.setStatus(i18n.t('messages.project.saveFailed', { error: error.message || error }), 'error');
      return false;
    }
    const filename = projectFileName(ctrl);
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    try {
      const saved = await ctrl.saveBlob(blob, filename);
      if (!saved) {
        ctrl.ui.setStatus(i18n.t('messages.project.saveCancelled'), 'info');
        return false;
      }
    } catch (error) {
      console.error('[ShapeProject] Save failed:', error);
      ctrl.ui.setStatus(i18n.t('messages.project.saveFailed', { error: error.message || error }), 'error');
      return false;
    }
    ctrl.ui.setStatus(i18n.t('messages.project.saved', { file: filename }), 'success');
    return true;
  }

  async function open(ctrl, file) {
    let data;
    try {
      data = JSON.parse(await file.text());
    } catch (error) {
      ctrl.ui.setStatus(i18n.t('messages.project.openFailed', { error: i18n.t('messages.project.invalid') }), 'error');
      return false;
    }
    try {
      const result = await ctrl.ui.runTask({ key: 'progress.loadingFile', values: { file: file.name } }, () => restore(ctrl, data));
      const key = result.warnings.length ? 'messages.project.openedWithWarnings' : 'messages.project.opened';
      ctrl.ui.setStatus(i18n.t(key, { file: file.name, shapes: result.shapes, operations: result.buckets, files: result.warnings.join(', ') }), result.warnings.length ? 'warning' : 'success');
      return true;
    } catch (error) {
      console.error('[ShapeProject] Open failed:', error);
      ctrl.ui.setStatus(i18n.t('messages.project.openFailed', { error: error.message || error }), 'error');
      return false;
    }
  }

  function pickAndOpen(ctrl) {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.easyshape.json,.json';
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (file) open(ctrl, file);
    });
    input.click();
  }

  /** A project by name, or a .json whose head declares the project format. */
  async function isProjectFile(file) {
    const name = file.name.toLowerCase();
    if (name.endsWith('.easyshape.json')) return true;
    if (!name.endsWith('.json')) return false;
    try {
      const head = await file.slice(0, 512).text();
      return /"format"\s*:\s*"easyshape-project"/.test(head);
    } catch {
      return false;
    }
  }

  ROOT.EasyShapeProject = { FORMAT, VERSION, serialize, restore, save, open, pickAndOpen, isProjectFile, bytesToBase64, base64ToBytes };
})();
