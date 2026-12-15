/*!
 * @file        easytrace5000/trace-ds-diagram.js
 * @description Live SVG sketch of the double-sided setup in the Placement
 *              panel: where the board sits for Side 1 and Side 2 against the
 *              jig stops, or where the alignment pins land on the flip axis.
 * @license     AGPL-3.0-or-later
 */
(function() {
  'use strict';

  const NS = 'http://www.w3.org/2000/svg';
  const W = 260, H = 170, PAD = 22;
  const KEY = 'panels.placement.doubleSided.diagram.';

  const t = (key, fallback, params) => {
    const out = window.i18n?.t ? window.i18n.t(KEY + key, params) : null;
    return out && out !== KEY + key ? out : fallback;
  };
  const fmt = v => (Math.round(v * 10) / 10).toString();

  function el(tag, attrs, text) {
    const n = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, v);
    if (text != null) n.textContent = text;
    return n;
  }

  /** Fit world rects into the SVG with Y up. */
  function makeView(boxes) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const b of boxes) {
      minX = Math.min(minX, b.x0); maxX = Math.max(maxX, b.x1);
      minY = Math.min(minY, b.y0); maxY = Math.max(maxY, b.y1);
    }
    const s = Math.min((W - 2 * PAD) / Math.max(maxX - minX, 1), (H - 2 * PAD) / Math.max(maxY - minY, 1));
    const ox = PAD + ((W - 2 * PAD) - (maxX - minX) * s) / 2;
    const oy = PAD + ((H - 2 * PAD) - (maxY - minY) * s) / 2;
    return {
      x: v => ox + (v - minX) * s,
      y: v => H - (oy + (v - minY) * s),
      s
    };
  }

  function rect(svg, v, r, attrs) {
    svg.appendChild(el('rect', {
      x: v.x(r.x0), y: v.y(r.y1),
      width: Math.max(1, (r.x1 - r.x0) * v.s), height: Math.max(1, (r.y1 - r.y0) * v.s),
      ...attrs
    }));
  }

  function label(svg, x, y, text, attrs) {
    svg.appendChild(el('text', { x, y, 'font-size': 10, fill: 'currentColor', ...attrs }, text));
  }

  /** L-shaped stop at p; dx/dy say which way the board extends from it. */
  function stop(svg, v, p, dx, dy, color) {
    const L = 14;
    const x = v.x(p.x), y = v.y(p.y);
    svg.appendChild(el('path', {
      d: `M ${x + dx * L} ${y} L ${x} ${y} L ${x} ${y - dy * L}`,
      fill: 'none', stroke: color, 'stroke-width': 4, 'stroke-linecap': 'square'
    }));
    svg.appendChild(el('circle', { cx: x, cy: y, r: 2.5, fill: color }));
  }

  function renderJig(svg, notes, ds, w, h) {
    const s1 = ds.jig.side1, s2 = ds.jig.side2;
    const horiz = ds.flipAxis !== 'vertical';
    const b1 = { x0: s1.x, y0: s1.y, x1: s1.x + w, y1: s1.y + h };
    const b2 = horiz
      ? { x0: s2.x - w, y0: s2.y, x1: s2.x, y1: s2.y + h }
      : { x0: s2.x, y0: s2.y - h, x1: s2.x + w, y1: s2.y };
    const v = makeView([b1, b2, { x0: Math.min(0, s1.x), y0: Math.min(0, s1.y), x1: s1.x, y1: s1.y }]);

    // Machine zero.
    svg.appendChild(el('path', { d: `M ${v.x(0)} ${v.y(0)} h 10 M ${v.x(0)} ${v.y(0)} v -10`, stroke: '#888', 'stroke-width': 1 }));
    label(svg, v.x(0) - 4, v.y(0) + 11, 'X0Y0', { 'font-size': 8, fill: '#888' });

    rect(svg, v, b2, { fill: 'rgba(245,158,11,0.12)', stroke: '#f59e0b', 'stroke-dasharray': '4 3' });
    rect(svg, v, b1, { fill: 'rgba(59,130,246,0.15)', stroke: '#3b82f6' });
    label(svg, v.x(b1.x0) + 4, v.y(b1.y1) + 12, t('side1', 'Side 1 (Top)'), { fill: '#3b82f6' });
    label(svg, v.x(b2.x1) - 4, v.y(b2.y1) + (horiz ? 24 : 12), t('side2', 'Side 2 (Flipped)'), { fill: '#f59e0b', 'text-anchor': 'end' });

    stop(svg, v, s1, 1, 1, '#3b82f6');
    if (horiz) stop(svg, v, s2, -1, 1, '#f59e0b');
    else stop(svg, v, s2, 1, -1, '#f59e0b');
    label(svg, v.x(s1.x), v.y(s1.y) + 13, `A (${fmt(s1.x)}, ${fmt(s1.y)})`, { 'font-size': 9, 'text-anchor': 'middle', fill: '#3b82f6' });
    label(svg, v.x(s2.x), v.y(s2.y) + (horiz ? 13 : -6), `A (${fmt(s2.x)}, ${fmt(s2.y)})`, { 'font-size': 9, 'text-anchor': 'middle', fill: '#f59e0b' });

    notes.push(t('jigNote', 'Corner A of the board seats at stop 1 for Side 1; flip the board and seat the same corner A at stop 2. Do not re-zero X/Y.'));
    const gap = horiz ? s2.x - s1.x : s1.y - s2.y;
    const size = horiz ? w : h;
    if (gap > 0 && size > gap + 0.01) {
      notes.push({ warn: true, text: t('tooBig', 'The board ({size} mm) is larger than the stop spacing ({gap} mm): Side 2 overlaps stop 1.', { size: fmt(size), gap: fmt(gap) }) });
    }
    if (b2.x0 < -0.01 || b2.y0 < -0.01) {
      notes.push({ warn: true, text: t('negative', 'Side 2 reaches negative machine coordinates.') });
    }
  }

  function renderPins(svg, notes, ds, b, center, pin, toMachine) {
    const horiz = ds.flipAxis !== 'vertical';
    const asym = pin.asymmetric ? 5 : 0;
    const pins = horiz
      ? [{ x: center.x, y: b.minY - pin.margin }, { x: center.x, y: b.maxY + pin.margin + asym }]
      : [{ x: b.minX - pin.margin, y: center.y }, { x: b.maxX + pin.margin + asym, y: center.y }];
    const box = { x0: b.minX, y0: b.minY, x1: b.maxX, y1: b.maxY };
    const v = makeView([box, ...pins.map(p => ({ x0: p.x - 2, y0: p.y - 2, x1: p.x + 2, y1: p.y + 2 }))]);

    rect(svg, v, box, { fill: 'rgba(59,130,246,0.15)', stroke: '#3b82f6' });
    // Flip axis.
    const axis = horiz
      ? { x1: v.x(center.x), y1: 4, x2: v.x(center.x), y2: H - 4 }
      : { x1: 4, y1: v.y(center.y), x2: W - 4, y2: v.y(center.y) };
    svg.appendChild(el('line', { ...axis, stroke: '#ef4444', 'stroke-dasharray': '6 4', 'stroke-width': 1.5 }));
    label(svg, horiz ? axis.x1 + 4 : 6, horiz ? 12 : axis.y1 - 4, t('axis', 'Flip axis'), { fill: '#ef4444', 'font-size': 9 });

    // Flip arrow across the axis.
    const cy = v.y((b.minY + b.maxY) / 2), cx = v.x((b.minX + b.maxX) / 2);
    const d = horiz
      ? `M ${cx - 30} ${cy} Q ${cx} ${cy - 28} ${cx + 30} ${cy}`
      : `M ${cx} ${cy + 22} Q ${cx + 34} ${cy} ${cx} ${cy - 22}`;
    svg.appendChild(el('path', { d, fill: 'none', stroke: '#f59e0b', 'stroke-width': 1.5, 'marker-end': 'url(#ds-arrow)' }));

    // Labels in machine coordinates (Side 1 workspace), which is what the operator jogs to.
    const m = toMachine;
    pins.forEach((p, i) => {
      const q = m ? m(p) : p;
      svg.appendChild(el('circle', { cx: v.x(p.x), cy: v.y(p.y), r: 5, fill: '#10b981', stroke: '#064e3b' }));
      label(svg, v.x(p.x) + 8, v.y(p.y) + 4, `${t('pin', 'Pin')} ${i + 1} (${fmt(q.x)}, ${fmt(q.y)})`, { 'font-size': 9, fill: '#10b981' });
    });
    notes.push(t('pinsNote', 'Side 1 drills both pin holes through the board into the spoilboard. Put pins in the spoilboard, flip the board over the red axis onto them, and run Side 2 without re-zeroing X/Y.'));
    if (!pin.asymmetric) notes.push({ warn: true, text: t('symmetric', 'Symmetric pins: the board can also fit rotated 180°. Enable Asymmetric to prevent it.') });
  }

  /** Source point -> Side 1 machine coordinates (workspace matrix, then origin). */
  function machineMapper(scene) {
    if (!window.TransformMath || !scene.getWorkspaceMatrixForSide || !scene.getEffectiveTransform) return null;
    const m = scene.getWorkspaceMatrixForSide('top');
    const o = scene.getEffectiveTransform('top').origin || { x: 0, y: 0 };
    return p => {
      const q = window.TransformMath.applyToPoint(m, p);
      return { x: q.x - o.x, y: q.y - o.y };
    };
  }

  const DoubleSidedDiagram = {
    render(container, scene, pin) {
      if (!container) return;
      const ds = scene.getDoubleSided();
      container.replaceChildren();
      container.classList.toggle('hidden', !ds.enabled);
      if (!ds.enabled) return;
      const b = scene.getBoardBounds?.();
      if (!b || !(b.maxX > b.minX)) {
        const hint = document.createElement('small');
        hint.className = 'field-hint';
        hint.textContent = t('noBoard', 'Load a board to see the setup sketch.');
        container.appendChild(hint);
        return;
      }
      const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, width: '100%', role: 'img', 'aria-label': t('title', 'Double-sided setup sketch') });
      const defs = el('defs');
      const marker = el('marker', { id: 'ds-arrow', viewBox: '0 0 10 10', refX: 8, refY: 5, markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse' });
      marker.appendChild(el('path', { d: 'M0,0 L10,5 L0,10 z', fill: '#f59e0b' }));
      defs.appendChild(marker);
      svg.appendChild(defs);
      const notes = [];
      if (ds.alignmentMode === 'jig') renderJig(svg, notes, ds, b.maxX - b.minX, b.maxY - b.minY);
      else renderPins(svg, notes, ds, b, scene.getEffectiveFlipCenter(), pin, machineMapper(scene));
      container.appendChild(svg);
      for (const n of notes) {
        const p = document.createElement('small');
        p.className = 'field-hint' + (n.warn ? ' ds-diagram__warn' : '');
        p.textContent = n.warn ? '⚠ ' + n.text : n;
        container.appendChild(p);
      }
    }
  };

  window.DoubleSidedDiagram = DoubleSidedDiagram;
})();
