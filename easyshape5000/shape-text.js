/*!
 * @file        easyshape5000/shape-text.js
 * @description EasyShape5000 text tool. Lays a string out in a single-line
 *              Hershey font (open strokes, for engraving or V-carve on the
 *              line) or an outline font the user loads (.ttf/.otf/.woff via
 *              opentype.js, closed glyph regions for profile/pocket/V-carve),
 *              and emits an SVG document in mm that goes through the regular
 *              SVG import, so text shapes are ordinary scene shapes.
 *              The text's settings live on its file group (group.textSpec)
 *              and in the project source, so it can be edited and saved.
 * @license     AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const ROOT = typeof globalThis !== 'undefined' ? globalThis : this;

  const HERSHEY_BASELINE = 22;   // Hershey units, y down
  const HERSHEY_SPACE = 16;      // Hershey units, advance of ' '
  const STROKE_WIDTH = 0.1;      // mm, display only: strokes are centrelines
  const DEFAULTS = Object.freeze({
    text: 'Text',
    font: 'hershey:futural',
    size: 10,          // cap height, mm
    spacing: 0,        // extra mm between letters
    lineSpacing: 1.6,  // line pitch as a multiple of the cap height
    align: 'left'
  });

  const fmt = (v) => {
    const s = (Math.abs(v) < 1e-9 ? 0 : v).toFixed(4);
    return s.indexOf('.') >= 0 ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
  };
  const escapeXml = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

  // ────────────────────────────────────────────────────────────────────
  // Hershey
  // ────────────────────────────────────────────────────────────────────

  const hersheyCache = new Map();

  /** Parsed glyph table: code → { half, strokes: [[{x,y}...]] } with y up from the baseline. */
  function hersheyFont(id) {
    if (hersheyCache.has(id)) return hersheyCache.get(id);
    const data = ROOT.HERSHEY_FONTS?.[id];
    if (!data) return null;
    const glyphs = new Map();
    data.glyphs.forEach((entry, i) => {
      const bar = entry.indexOf('|');
      const half = parseFloat(entry.slice(0, bar)) || 0;
      const d = entry.slice(bar + 1);
      const strokes = [];
      let cur = null;
      const tokens = d.match(/[ML]|-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?/g) || [];
      for (const tok of tokens) {
        if (tok === 'M') { cur = []; strokes.push(cur); continue; }
        if (tok === 'L') continue;
        const [x, y] = tok.split(',').map(Number);
        if (!cur) { cur = []; strokes.push(cur); }
        cur.push({ x, y: HERSHEY_BASELINE - y });
      }
      glyphs.set(33 + i, { half, strokes: strokes.filter(s => s.length > 1) });
    });
    // Cap height from 'H'.
    const H = glyphs.get(72);
    let cap = 21;
    if (H) {
      const ys = H.strokes.flat().map(p => p.y);
      if (ys.length) cap = Math.max(...ys) - Math.min(0, ...ys);
    }
    const font = { id, label: data.label, glyphs, cap };
    hersheyCache.set(id, font);
    return font;
  }

  function hersheyFontList() {
    return Object.entries(ROOT.HERSHEY_FONTS || {}).map(([id, f]) => ({ value: `hershey:${id}`, label: f.label }));
  }

  // ────────────────────────────────────────────────────────────────────
  // Layout
  // ────────────────────────────────────────────────────────────────────

  /**
   * Lays out spec.text. resolveFont(name) returns a parsed opentype font for
   * 'outline:<name>' specs.
   * @returns {{success:boolean, svg?:string, warnings:Array, error?:Object, glyphCount:number, bounds?:Object}}
   */
  function layout(spec, resolveFont = () => null) {
    const s = { ...DEFAULTS, ...spec };
    const warnings = [];
    const size = Number(s.size);
    if (!(size > 0)) return { success: false, warnings, error: { key: 'messages.text.badSize' }, glyphCount: 0 };
    const text = String(s.text ?? '').replace(/\r\n?/g, '\n');
    if (!text.trim()) return { success: false, warnings, error: { key: 'messages.text.empty' }, glyphCount: 0 };
    const [kind, ...rest] = String(s.font).split(':');
    const fontName = rest.join(':');
    const spacing = Number(s.spacing) || 0;
    const pitch = size * (Number(s.lineSpacing) > 0 ? Number(s.lineSpacing) : DEFAULTS.lineSpacing);
    const lines = text.split('\n');
    let glyphCount = 0;
    const elements = [];
    const missing = new Set();
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const grow = (x, y) => { if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; };

    // Pen positions are worked out per line first so alignment can shift them.
    const placeLines = (measure) => lines.map((line, li) => {
      const { width, items } = measure(line);
      const shift = s.align === 'center' ? -width / 2 : s.align === 'right' ? -width : 0;
      return { items, shift, baseline: -li * pitch };
    });

    if (kind === 'hershey') {
      const font = hersheyFont(fontName) || hersheyFont('futural');
      if (!font) return { success: false, warnings, error: { key: 'messages.text.noFont' }, glyphCount: 0 };
      const k = size / font.cap;
      const placed = placeLines((line) => {
        let x = 0;
        const items = [];
        const chars = Array.from(line);
        chars.forEach((ch, ci) => {
          const code = ch.codePointAt(0);
          if (ch === ' ' || ch === '\t') { x += HERSHEY_SPACE * k * (ch === '\t' ? 4 : 1) + spacing; return; }
          let g = font.glyphs.get(code);
          if (!g) { missing.add(ch); g = font.glyphs.get(63); } // '?'
          items.push({ g, x });
          x += 2 * g.half * k + (ci < chars.length - 1 ? spacing : 0);
        });
        return { width: x, items };
      });
      for (const { items, shift, baseline } of placed) {
        for (const { g, x } of items) {
          if (!g.strokes.length) continue;
          let d = '';
          for (const stroke of g.strokes) {
            stroke.forEach((p, i) => {
              const X = shift + x + p.x * k, Y = baseline + p.y * k;
              grow(X, Y);
              d += `${i === 0 ? 'M' : 'L'} ${fmt(X)} ${fmt(-Y)} `;
            });
          }
          elements.push(`    <path d="${d.trim()}" fill="none" stroke="#000" stroke-width="${STROKE_WIDTH}"/>`);
          glyphCount++;
        }
      }
    } else if (kind === 'outline') {
      const font = resolveFont(fontName);
      if (!font) return { success: false, warnings, error: { key: 'messages.text.fontMissing', values: { font: fontName } }, glyphCount: 0 };
      const upm = font.unitsPerEm || 1000;
      let capUnits = font.tables?.os2?.sCapHeight || 0;
      if (!capUnits) {
        const H = font.charToGlyph('H');
        const bb = H?.getBoundingBox?.();
        capUnits = bb && bb.y2 > 0 ? bb.y2 : upm * 0.7;
      }
      const fontSize = size * upm / capUnits;
      const k = fontSize / upm;
      const placed = placeLines((line) => {
        const glyphs = font.stringToGlyphs(line);
        let x = 0;
        const items = [];
        glyphs.forEach((g, gi) => {
          if (g.index === 0 && line[gi] && line[gi] !== ' ') missing.add(line[gi]);
          items.push({ g, x });
          x += (g.advanceWidth || 0) * k;
          const next = glyphs[gi + 1];
          if (next) x += (font.getKerningValue(g, next) || 0) * k + spacing;
        });
        return { width: x, items };
      });
      for (const { items, shift, baseline } of placed) {
        for (const { g, x } of items) {
          // opentype draws y down from the baseline: give it the SVG baseline.
          const path = g.getPath(shift + x, -baseline, fontSize);
          if (!path.commands.length) continue;
          const bb = path.getBoundingBox();
          grow(bb.x1, -bb.y2); grow(bb.x2, -bb.y1);
          elements.push(`    <path d="${path.toPathData(4)}" fill="#000" stroke="none"/>`);
          glyphCount++;
        }
      }
    } else {
      return { success: false, warnings, error: { key: 'messages.text.noFont' }, glyphCount: 0 };
    }

    if (missing.size) warnings.push({ key: 'messages.text.missingGlyphs', values: { chars: [...missing].join(' ') } });
    if (glyphCount === 0) return { success: false, warnings, error: { key: 'messages.text.empty' }, glyphCount: 0 };
    const bounds = { minX, minY, maxX, maxY };
    const body = `  <g data-name="${escapeXml(labelFor(s))}">\n${elements.join('\n')}\n  </g>\n`;
    return { success: true, svg: ROOT.DXFConverter.svgDocument(body, bounds), warnings, glyphCount, bounds };
  }

  function labelFor(spec) {
    const firstLine = String(spec.text || '').split(/\r?\n/)[0].trim();
    const short = firstLine.length > 24 ? `${firstLine.slice(0, 23)}…` : firstLine;
    return `"${short}"`;
  }

  // ────────────────────────────────────────────────────────────────────
  // Fonts loaded by the user
  // ────────────────────────────────────────────────────────────────────

  function bytesToBase64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function base64ToBytes(b64) {
    const s = atob(b64);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  const isFontFile = (file) => /\.(ttf|otf|woff)$/i.test(file?.name || '');

  /** Parses font bytes and registers them on the controller under the file name. */
  function registerFont(ctrl, name, bytes) {
    if (!ROOT.opentype) throw new Error('opentype.js is not loaded');
    const copy = new Uint8Array(bytes);
    const font = ROOT.opentype.parse(copy.buffer);
    if (!font.supported) throw new Error('unsupported font format');
    ctrl.textFonts = ctrl.textFonts || new Map();
    ctrl.textFonts.set(name, { font, bytes: copy });
    return font;
  }

  function resolverFor(ctrl, spec) {
    return (name) => {
      const hit = ctrl.textFonts?.get(name);
      if (hit) return hit.font;
      // A project carries its font bytes in the spec.
      if (spec?.fontData && spec.font === `outline:${name}`) {
        try { return registerFont(ctrl, name, base64ToBytes(spec.fontData)); }
        catch (e) { console.warn('[ShapeText] Embedded font failed:', e); }
      }
      return null;
    };
  }

  // ────────────────────────────────────────────────────────────────────
  // Scene
  // ────────────────────────────────────────────────────────────────────

  /** A file-group name no other import uses. */
  function uniqueName(ctrl, spec) {
    const base = i18n.t('panels.scene.textName', { text: labelFor(spec) });
    let name = base, n = 1;
    while (ctrl.scene.fileRoots.has(name)) name = `${base} (${++n})`;
    return name;
  }

  /**
   * Builds text shapes from a spec and adds them to the scene as their own
   * file group. No status, no history.
   * @returns {{success:boolean, shapes?:Array, group?:Object, warnings:Array, error?:Object, name?:string}}
   */
  function addTextContent(ctrl, spec, name = null, sourceKey = null) {
    const full = { ...DEFAULTS, ...spec };
    // Embed outline font bytes so the project can rebuild the text anywhere.
    if (String(full.font).startsWith('outline:') && !full.fontData) {
      const hit = ctrl.textFonts?.get(full.font.slice('outline:'.length));
      if (hit) full.fontData = bytesToBase64(hit.bytes);
    }
    const res = layout(full, resolverFor(ctrl, full));
    if (!res.success) return { success: false, warnings: res.warnings, error: res.error };
    const groupName = name || uniqueName(ctrl, full);
    const parseResult = new SVGParser().parse(res.svg);
    if (!parseResult.success) return { success: false, warnings: res.warnings, error: { key: 'messages.files.parseError', values: { errors: parseResult.errors } } };
    const plotResult = new ParserPlotter({ markStrokes: true }).plot(parseResult);
    if (!plotResult.success) return { success: false, warnings: res.warnings, error: { key: 'messages.files.plotterError', values: { error: plotResult.error } } };
    ctrl.scene.addShapesFromPlot(plotResult.primitives, groupName);
    const shapes = ctrl.registerProjectSource(groupName, 'text', { text: JSON.stringify(full) }, sourceKey);
    const group = ctrl.scene.fileRoots.get(groupName);
    markTextGroup(group, full, groupName);
    return { success: true, shapes, group, warnings: res.warnings, name: groupName };
  }

  function markTextGroup(group, spec, name) {
    if (!group) return;
    group.textSpec = spec;
    group.textSourceName = name;
  }

  /** The text group a node belongs to (itself, or the nearest text ancestor). */
  function textGroupOf(node) {
    for (let n = node; n; n = n.parent) if (n.textSpec) return n;
    return null;
  }

  function selectedTextGroup(ctrl) {
    const ids = ctrl.selection?.toArray?.() || [];
    for (const id of ids) {
      const g = textGroupOf(ctrl.scene.findNode(id));
      if (g) return g;
    }
    return null;
  }

  /**
   * Replaces a text group's shapes with the new spec's, keeping its place in
   * the tree, its transform and the operations that used its shapes.
   */
  function applyEdit(ctrl, group, spec) {
    const oldIds = ctrl.scene.collectShapeIds(group);
    const parent = group.parent;
    const index = parent ? parent.children.indexOf(group) : -1;
    const res = addTextContent(ctrl, spec);
    if (!res.success) return res;
    const fresh = res.group;
    if (parent && fresh) {
      parent.addChild(fresh);
      parent.children.splice(parent.children.indexOf(fresh), 1);
      parent.children.splice(index, 0, fresh);
      Object.assign(fresh.transform, JSON.parse(JSON.stringify(group.transform)));
      fresh.label = group.label === group.textSourceName ? fresh.label : group.label;
      fresh.visible = group.visible;
      fresh.markDirty();
    }
    // Operations follow the text: old shape ids → new ones.
    const newIds = res.shapes.map(s => s.id);
    const oldSet = new Set(oldIds);
    for (const bucket of ctrl.ui.opsPanel?.getAllBuckets?.() || []) {
      if (!bucket.shapeRefs.some(id => oldSet.has(id))) continue;
      bucket.shapeRefs = [...bucket.shapeRefs.filter(id => !oldSet.has(id)), ...newIds];
      try {
        bucket.syncPrimitives(ctrl.core, ctrl.scene);
        // The text changed: everything generated from the old shapes is stale.
        ctrl.ui.opsPanel.clearBucketStage?.(bucket.id, 'offsets', ctrl.core);
      } catch (e) { console.warn('[ShapeText] Bucket resync failed:', e); }
    }
    const oldName = group.textSourceName;
    ctrl.scene.removeNode(group.id);
    if (oldName && ctrl.scene.fileRoots.get(oldName) === group) ctrl.scene.fileRoots.delete(oldName);
    ctrl.selection?.replace?.(newIds);
    return res;
  }

  // ────────────────────────────────────────────────────────────────────
  // Dialog
  // ────────────────────────────────────────────────────────────────────

  const LOAD_FONT = '__load__';

  function fillFontSelect(ctrl, select, current) {
    select.replaceChildren();
    const add = (value, label) => {
      const o = document.createElement('option');
      o.value = value; o.textContent = label;
      select.appendChild(o);
      return o;
    };
    const single = document.createElement('optgroup');
    single.label = i18n.t('modals.textTool.singleLine');
    for (const f of hersheyFontList()) single.appendChild(Object.assign(document.createElement('option'), { value: f.value, textContent: f.label }));
    select.appendChild(single);
    const loaded = [...(ctrl.textFonts?.keys() || [])];
    if (loaded.length) {
      const outline = document.createElement('optgroup');
      outline.label = i18n.t('modals.textTool.outline');
      for (const n of loaded) outline.appendChild(Object.assign(document.createElement('option'), { value: `outline:${n}`, textContent: n }));
      select.appendChild(outline);
    }
    add(LOAD_FONT, i18n.t('modals.textTool.loadFont'));
    select.value = [...select.options].some(o => o.value === current) ? current : DEFAULTS.font;
  }

  /** Opens the text dialog: a new text, or the selected one's settings when editing. */
  function openDialog(ctrl, { edit = false, font = null } = {}) {
    const modal = document.getElementById('text-tool-modal');
    if (!modal) return;
    const group = edit ? selectedTextGroup(ctrl) : null;
    if (edit && !group) { ctrl.ui.setStatus(i18n.t('messages.text.noneSelected'), 'warning'); return; }
    const spec = { ...DEFAULTS, ...(group?.textSpec || ctrl.lastTextSpec || {}) };
    if (font) spec.font = `outline:${font}`;
    const $ = (id) => document.getElementById(id);
    $('text-tool-title').textContent = i18n.t(group ? 'modals.textTool.editTitle' : 'modals.textTool.title');
    $('text-tool-text').value = group ? spec.text : (ctrl.lastTextSpec ? spec.text : DEFAULTS.text);
    $('text-tool-size').value = spec.size;
    $('text-tool-spacing').value = spec.spacing;
    $('text-tool-line').value = spec.lineSpacing;
    $('text-tool-align').value = spec.align;
    const select = $('text-tool-font');
    // Fonts embedded in an edited text become selectable again.
    if (group && String(spec.font).startsWith('outline:') && spec.fontData) resolverFor(ctrl, spec)(spec.font.slice(8));
    fillFontSelect(ctrl, select, spec.font);
    $('text-tool-note').textContent = '';
    modal._textGroup = group;
    wireDialog(ctrl, modal);
    ctrl.modalManager.showModal('textTool');
    requestAnimationFrame(() => $('text-tool-text')?.focus());
  }

  function readDialog() {
    const $ = (id) => document.getElementById(id);
    return {
      text: $('text-tool-text').value,
      font: $('text-tool-font').value,
      size: parseFloat($('text-tool-size').value),
      spacing: parseFloat($('text-tool-spacing').value) || 0,
      lineSpacing: parseFloat($('text-tool-line').value) || DEFAULTS.lineSpacing,
      align: $('text-tool-align').value
    };
  }

  function wireDialog(ctrl, modal) {
    if (modal._wired) return;
    modal._wired = true;
    const $ = (id) => document.getElementById(id);
    const select = $('text-tool-font');
    const fileInput = $('text-tool-font-file');
    let previousFont = select.value;
    select.addEventListener('focus', () => { previousFont = select.value; });
    select.addEventListener('change', () => {
      if (select.value !== LOAD_FONT) { previousFont = select.value; return; }
      select.value = previousFont;
      fileInput.value = '';
      fileInput.click();
    });
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      try {
        registerFont(ctrl, file.name, new Uint8Array(await file.arrayBuffer()));
        fillFontSelect(ctrl, select, `outline:${file.name}`);
        previousFont = select.value;
        $('text-tool-note').textContent = '';
      } catch (e) {
        $('text-tool-note').textContent = i18n.t('messages.text.fontFailed', { file: file.name, error: e.message || e });
      }
    });
    modal.querySelectorAll('[data-text-cancel]').forEach(b => b.addEventListener('click', () => ctrl.modalManager.closeModal()));
    $('text-tool-apply').addEventListener('click', () => {
      const spec = readDialog();
      if (spec.font === LOAD_FONT) spec.font = DEFAULTS.font;
      const group = modal._textGroup && ctrl.scene.findNode(modal._textGroup.id) ? modal._textGroup : null;
      const res = group ? applyEdit(ctrl, group, spec) : addTextContent(ctrl, spec);
      if (!res.success) {
        const e = res.error || { key: 'messages.text.failed' };
        $('text-tool-note').textContent = i18n.t(e.key, e.values);
        return;
      }
      ctrl.lastTextSpec = { ...spec };
      ctrl.history?.clear?.();
      ctrl.scene.recomputeBoardBoundsFromShapes();
      if (!group) ctrl.selection?.replace?.(res.shapes.map(s => s.id));
      ctrl.ui.renderAll();
      ctrl.modalManager.closeModal();
      const msg = i18n.t(group ? 'messages.text.updated' : 'messages.text.added', { count: res.shapes.length });
      if (res.warnings?.length) ctrl.ui.setStatus(`${msg} ${res.warnings.map(w => i18n.t(w.key, w.values)).join(' ')}`, 'warning');
      else ctrl.ui.setStatus(msg, 'success');
    });
  }

  /** A dropped font file: register it and open the dialog with it selected. */
  async function loadDroppedFont(ctrl, file) {
    try {
      registerFont(ctrl, file.name, new Uint8Array(await file.arrayBuffer()));
      ctrl.ui.setStatus(i18n.t('messages.text.fontLoaded', { file: file.name }), 'success');
      openDialog(ctrl, { font: file.name });
    } catch (e) {
      ctrl.ui.setStatus(i18n.t('messages.text.fontFailed', { file: file.name, error: e.message || e }), 'error');
    }
  }

  const ShapeText = {
    DEFAULTS, layout, hersheyFont, hersheyFontList, labelFor,
    registerFont, addTextContent, applyEdit, markTextGroup, textGroupOf, selectedTextGroup,
    openDialog, loadDroppedFont, isFontFile, bytesToBase64, base64ToBytes
  };
  ROOT.ShapeText = ShapeText;
  if (typeof module !== 'undefined' && module.exports) module.exports = ShapeText;
})();
