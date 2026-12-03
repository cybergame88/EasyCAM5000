/*!
 * @file        parsers/parser-pcb-cad.js
 * @description PCB CAD board import: KiCad .kicad_pcb (S-expression, KiCad
 *              5-9) and IPC-2581 (.xml/.cvg) boards are converted into
 *              per-layer Gerber X2 / Excellon text, which then loads through
 *              the regular Gerber and Excellon parsers - one source of truth
 *              for apertures, regions, arcs and slots. Pure: no DOM.
 * @license     AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const ROOT = globalThis;
  const EPS = 1e-9;

  // ────────────────────────────────────────────────────────────────────
  // Board model
  // ────────────────────────────────────────────────────────────────────
  //
  // All coordinates are millimetres in the Gerber frame (Y up). A layer
  // holds shapes:
  //   { kind: 'stroke', start, segs: [{to, mid?}], width }   open path, round ends
  //   { kind: 'circle', at, d }                              flashed round pad
  //   { kind: 'region', start, segs: [{to, mid?}] }          filled contour
  // A segment with `mid` is a circular arc through mid.
  // Drills: { at, d, plated } and slots { from, to, d, plated }.

  class BoardModel {
    constructor() {
      this.layers = new Map(); // key 'copper:top' etc. → shapes[]
      this.drills = [];
      this.slots = [];
      this.warnings = [];
    }
    add(key, shape) {
      if (!this.layers.has(key)) this.layers.set(key, []);
      this.layers.get(key).push(shape);
    }
    warn(message) {
      if (!this.warnings.includes(message)) this.warnings.push(message);
    }
  }

  const LAYER_FILES = [
    // key, file suffix, Gerber X2 file function
    ['copper:top', 'F_Cu.gbr', 'Copper,L1,Top'],
    ['copper:bottom', 'B_Cu.gbr', 'Copper,L2,Bot'],
    ['mask:top', 'F_Mask.gbr', 'Soldermask,Top'],
    ['mask:bottom', 'B_Mask.gbr', 'Soldermask,Bot'],
    ['paste:top', 'F_Paste.gbr', 'Paste,Top'],
    ['paste:bottom', 'B_Paste.gbr', 'Paste,Bot'],
    ['silk:top', 'F_Silkscreen.gbr', 'Legend,Top'],
    ['silk:bottom', 'B_Silkscreen.gbr', 'Legend,Bot'],
    ['outline', 'Edge_Cuts.gbr', 'Profile,NP'],
  ];

  // ────────────────────────────────────────────────────────────────────
  // Geometry helpers
  // ────────────────────────────────────────────────────────────────────

  const pt = (x, y) => ({ x, y });
  const rad = (deg) => (deg || 0) * Math.PI / 180;

  /** Rotates (u, v) by `deg` counter-clockwise (Y-up frame). */
  function rotate(u, v, deg) {
    const a = rad(deg);
    const c = Math.cos(a), s = Math.sin(a);
    return pt(u * c - v * s, u * s + v * c);
  }

  /** Circle through three points, or null when they are collinear. */
  function circleFrom3(a, b, c) {
    const d = 2 * (a.x * (b.y - c.y) + b.x * (c.y - a.y) + c.x * (a.y - b.y));
    if (Math.abs(d) < EPS) return null;
    const a2 = a.x * a.x + a.y * a.y, b2 = b.x * b.x + b.y * b.y, c2 = c.x * c.x + c.y * c.y;
    const x = (a2 * (b.y - c.y) + b2 * (c.y - a.y) + c2 * (a.y - b.y)) / d;
    const y = (a2 * (c.x - b.x) + b2 * (a.x - c.x) + c2 * (b.x - a.x)) / d;
    return { center: pt(x, y), r: Math.hypot(a.x - x, a.y - y) };
  }

  /** Midpoint of the arc from start around center by sweep (radians, CCW +). */
  function arcMid(center, start, sweep) {
    const a0 = Math.atan2(start.y - center.y, start.x - center.x) + sweep / 2;
    const r = Math.hypot(start.x - center.x, start.y - center.y);
    return pt(center.x + r * Math.cos(a0), center.y + r * Math.sin(a0));
  }

  function arcEnd(center, start, sweep) {
    const a0 = Math.atan2(start.y - center.y, start.x - center.x) + sweep;
    const r = Math.hypot(start.x - center.x, start.y - center.y);
    return pt(center.x + r * Math.cos(a0), center.y + r * Math.sin(a0));
  }

  /** Closed polygon (points) → region shape. */
  function polygonRegion(points) {
    if (points.length < 3) return null;
    return { kind: 'region', start: points[0], segs: points.slice(1).concat([points[0]]).map(to => ({ to })) };
  }

  /** Full circle contour as two half arcs. */
  function circleRegion(c, r) {
    const s = pt(c.x + r, c.y);
    return { kind: 'region', start: s, segs: [{ mid: pt(c.x, c.y + r), to: pt(c.x - r, c.y) }, { mid: pt(c.x, c.y - r), to: s }] };
  }

  /**
   * Rounded rectangle (w × h, corner radius r) centred at the origin,
   * rotated by deg and moved to `at`. r = 0 gives a plain rectangle.
   */
  function roundRectRegion(at, w, h, r, deg) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    const hw = w / 2, hh = h / 2;
    const place = (u, v) => { const p = rotate(u, v, deg); return pt(at.x + p.x, at.y + p.y); };
    if (r < 1e-6) return polygonRegion([place(-hw, -hh), place(hw, -hh), place(hw, hh), place(-hw, hh)]);
    const k = Math.SQRT1_2 * r;
    const start = place(-hw + r, -hh);
    const segs = [
      { to: place(hw - r, -hh) },
      { mid: place(hw - r + k, -hh + r - k), to: place(hw, -hh + r) },
      { to: place(hw, hh - r) },
      { mid: place(hw - r + k, hh - r + k), to: place(hw - r, hh) },
      { to: place(-hw + r, hh) },
      { mid: place(-hw + r - k, hh - r + k), to: place(-hw, hh - r) },
      { to: place(-hw, -hh + r) },
      { mid: place(-hw + r - k, -hh + r - k), to: start },
    ];
    return { kind: 'region', start, segs };
  }

  /** Obround w × h: a round-capped stroke along its long axis. */
  function ovalShapes(at, w, h, deg) {
    if (Math.abs(w - h) < 1e-6) return [{ kind: 'circle', at, d: w }];
    const long = Math.max(w, h), d = Math.min(w, h);
    const half = (long - d) / 2;
    const a = w > h ? rotate(-half, 0, deg) : rotate(0, -half, deg);
    const b = w > h ? rotate(half, 0, deg) : rotate(0, half, deg);
    return [{ kind: 'stroke', start: pt(at.x + a.x, at.y + a.y), segs: [{ to: pt(at.x + b.x, at.y + b.y) }], width: d }];
  }

  // ────────────────────────────────────────────────────────────────────
  // Gerber / Excellon writers
  // ────────────────────────────────────────────────────────────────────

  const fmt6 = (v) => String(Math.round(v * 1e6));
  const xy = (p) => `X${fmt6(p.x)}Y${fmt6(p.y)}`;

  /** Gerber G02/G03 move from `from` to seg.to through seg.mid, or a G01. */
  function moveCode(from, seg) {
    if (seg.mid) {
      const c = circleFrom3(from, seg.mid, seg.to);
      if (c && c.r < 1e5) {
        const cross = (seg.mid.x - from.x) * (seg.to.y - seg.mid.y) - (seg.mid.y - from.y) * (seg.to.x - seg.mid.x);
        const g = cross < 0 ? 'G02' : 'G03';
        return `${g}${xy(seg.to)}I${fmt6(c.center.x - from.x)}J${fmt6(c.center.y - from.y)}D01*`;
      }
    }
    return `G01${xy(seg.to)}D01*`;
  }

  function writeGerber(shapes, fileFunction, generator) {
    const apertures = new Map(); // diameter (µm) → D code
    const apFor = (d) => {
      const key = Math.max(1, Math.round(d * 1000));
      if (!apertures.has(key)) apertures.set(key, 10 + apertures.size);
      return apertures.get(key);
    };
    for (const s of shapes) {
      if (s.kind === 'stroke') apFor(s.width);
      else if (s.kind === 'circle') apFor(s.d);
    }
    const out = [
      `G04 Converted by EasyTrace5000 from ${generator}*`,
      `%TF.GenerationSoftware,EasyTrace5000,PCB CAD import*%`,
      `%TF.FileFunction,${fileFunction}*%`,
      '%FSLAX46Y46*%',
      '%MOMM*%',
      '%LPD*%',
      'G75*',
    ];
    for (const [key, code] of apertures) out.push(`%ADD${code}C,${(key / 1000).toFixed(3)}*%`);
    let current = null;
    const select = (d) => { const code = apFor(d); if (code !== current) { out.push(`D${code}*`); current = code; } };
    // Regions first, then strokes and flashes on top (all dark).
    for (const s of shapes) {
      if (s.kind !== 'region') continue;
      out.push('G36*');
      out.push(`G01${xy(s.start)}D02*`);
      let from = s.start;
      for (const seg of s.segs) { out.push(moveCode(from, seg)); from = seg.to; }
      out.push('G37*');
    }
    for (const s of shapes) {
      if (s.kind === 'stroke') {
        select(s.width);
        out.push(`G01${xy(s.start)}D02*`);
        let from = s.start;
        for (const seg of s.segs) { out.push(moveCode(from, seg)); from = seg.to; }
      } else if (s.kind === 'circle') {
        select(s.d);
        out.push(`${xy(s.at)}D03*`);
      }
    }
    out.push('M02*');
    return out.join('\n') + '\n';
  }

  function writeExcellon(drills, slots, generator) {
    const tools = new Map(); // diameter (µm) → T number
    const toolFor = (d) => {
      const key = Math.max(1, Math.round(d * 1000));
      if (!tools.has(key)) tools.set(key, tools.size + 1);
      return tools.get(key);
    };
    const all = [...drills.map(h => ({ ...h, slot: false })), ...slots.map(s => ({ ...s, slot: true }))];
    all.forEach(h => toolFor(h.d));
    const f = (v) => v.toFixed(4);
    const out = ['M48', `; Converted by EasyTrace5000 from ${generator}`, 'METRIC,000.000'];
    const sorted = [...tools.entries()].sort((a, b) => a[1] - b[1]);
    for (const [key, n] of sorted) out.push(`T${n}C${(key / 1000).toFixed(3)}`);
    out.push('%', 'G90', 'G05');
    for (const [key, n] of sorted) {
      const mine = all.filter(h => Math.max(1, Math.round(h.d * 1000)) === key);
      if (mine.length === 0) continue;
      out.push(`T${n}`);
      for (const h of mine) {
        if (h.slot) out.push(`X${f(h.from.x)}Y${f(h.from.y)}G85X${f(h.to.x)}Y${f(h.to.y)}`);
        else out.push(`X${f(h.at.x)}Y${f(h.at.y)}`);
      }
    }
    out.push('M30');
    return out.join('\n') + '\n';
  }

  /** Board model → [{name, text}] per non-empty layer plus one drill file. */
  function boardToFiles(model, baseName, generator) {
    const files = [];
    for (const [key, suffix, fn] of LAYER_FILES) {
      const shapes = model.layers.get(key);
      if (!shapes || shapes.length === 0) continue;
      files.push({ name: `${baseName}-${suffix}`, text: writeGerber(shapes, fn, generator), layer: key });
    }
    if (model.drills.length + model.slots.length > 0) {
      files.push({ name: `${baseName}-drill.drl`, text: writeExcellon(model.drills, model.slots, generator), layer: 'drill' });
    }
    return files;
  }

  // ────────────────────────────────────────────────────────────────────
  // KiCad S-expression
  // ────────────────────────────────────────────────────────────────────

  /** S-expression text → nested arrays; strings and atoms both as strings. */
  function parseSexpr(text) {
    let i = 0;
    const n = text.length;
    const stack = [[]];
    while (i < n) {
      const ch = text[i];
      if (ch === '(') { const list = []; stack[stack.length - 1].push(list); stack.push(list); i++; }
      else if (ch === ')') { if (stack.length > 1) stack.pop(); i++; }
      else if (ch === '"') {
        let s = ''; i++;
        while (i < n && text[i] !== '"') {
          if (text[i] === '\\' && i + 1 < n) { const e = text[i + 1]; s += e === 'n' ? '\n' : e; i += 2; }
          else s += text[i++];
        }
        i++;
        stack[stack.length - 1].push(s);
      } else if (ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t') i++;
      else {
        let j = i;
        while (j < n && !' \n\r\t()"'.includes(text[j])) j++;
        stack[stack.length - 1].push(text.slice(i, j));
        i = j;
      }
    }
    return stack[0][0] || null;
  }

  const head = (node) => Array.isArray(node) ? node[0] : null;
  const children = (node, name) => Array.isArray(node) ? node.filter(c => Array.isArray(c) && c[0] === name) : [];
  const child = (node, name) => children(node, name)[0] || null;
  const num = (v, fallback = 0) => { const x = parseFloat(v); return Number.isFinite(x) ? x : fallback; };
  /** (name x y [angle]) → {x, y, a} in KiCad's frame. */
  const xyOf = (node) => node ? { x: num(node[1]), y: num(node[2]), a: num(node[3]) } : null;
  const valueOf = (node, name, fallback = null) => { const c = child(node, name); return c ? num(c[1], fallback) : fallback; };
  const layersOf = (node) => {
    const single = child(node, 'layer');
    if (single) return [single[1]];
    const multi = child(node, 'layers');
    return multi ? multi.slice(1) : [];
  };

  /**
   * KiCad → Gerber frame. KiCad's Y grows down and angles turn
   * counter-clockwise on screen; flipping Y keeps that visual sense, so
   * an angle reads as plain CCW in the Gerber frame.
   */
  class KiCadFrame {
    constructor(at = null) {
      this.ox = at ? at.x : 0;
      this.oy = at ? at.y : 0;
      this.a = at ? at.a : 0;
    }
    /** Local footprint point (KiCad frame) → Gerber point. */
    map(x, y) {
      const a = rad(this.a);
      const c = Math.cos(a), s = Math.sin(a);
      // Rotate visually CCW in KiCad's Y-down frame, then flip Y.
      const kx = this.ox + x * c + y * s;
      const ky = this.oy - x * s + y * c;
      return pt(kx, -ky);
    }
  }

  const SIDE_LAYERS = {
    'F.Cu': 'copper:top', 'B.Cu': 'copper:bottom',
    'F.Mask': 'mask:top', 'B.Mask': 'mask:bottom',
    'F.Paste': 'paste:top', 'B.Paste': 'paste:bottom',
    'F.SilkS': 'silk:top', 'B.SilkS': 'silk:bottom',
    'F.Silkscreen': 'silk:top', 'B.Silkscreen': 'silk:bottom',
    'Edge.Cuts': 'outline',
  };

  /** Model keys a KiCad layer list touches (wildcards and F&B expanded). */
  function layerKeys(names) {
    const keys = new Set();
    for (const raw of names) {
      const name = String(raw);
      const expand = (suffix) => {
        if (name === `*.${suffix}` || name === `F&B.${suffix}`) return [`F.${suffix}`, `B.${suffix}`];
        return [name];
      };
      for (const n of [...expand('Cu'), ...expand('Mask'), ...expand('Paste'), ...expand('SilkS')]) {
        if (SIDE_LAYERS[n]) keys.add(SIDE_LAYERS[n]);
      }
    }
    return keys;
  }

  /** Graphic item (gr_* / fp_*) → stroke or region shapes in the Gerber frame. */
  function kicadGraphic(node, frame, model) {
    const kind = String(head(node)).replace(/^(gr|fp)_/, '');
    const stroke = child(node, 'stroke');
    const width = Math.max(0.01, stroke ? valueOf(stroke, 'width', 0.1) : valueOf(node, 'width', 0.1));
    const fillNode = child(node, 'fill');
    const filled = fillNode && ['yes', 'solid', 'true'].includes(String(fillNode[1]));
    const P = (n) => { const v = xyOf(child(node, n)); return v ? frame.map(v.x, v.y) : null; };
    switch (kind) {
      case 'line': {
        const s = P('start'), e = P('end');
        return s && e ? [{ kind: 'stroke', start: s, segs: [{ to: e }], width }] : [];
      }
      case 'arc': {
        const s = P('start'), m = P('mid'), e = P('end');
        if (s && m && e) return [{ kind: 'stroke', start: s, segs: [{ mid: m, to: e }], width }];
        // KiCad 5: (start = centre) (end = arc start) (angle = sweep, CW on screen = CCW in Gerber)
        const angle = valueOf(node, 'angle', null);
        if (s && e && angle !== null) {
          const sweep = rad(angle);
          return [{ kind: 'stroke', start: e, segs: [{ mid: arcMid(s, e, sweep), to: arcEnd(s, e, sweep) }], width }];
        }
        return [];
      }
      case 'circle': {
        const c = P('center'), e = P('end');
        if (!c || !e) return [];
        const r = Math.hypot(e.x - c.x, e.y - c.y);
        if (filled) return [circleRegion(c, r + width / 2)];
        const s = pt(c.x + r, c.y);
        return [{ kind: 'stroke', start: s, segs: [{ mid: pt(c.x, c.y + r), to: pt(c.x - r, c.y) }, { mid: pt(c.x, c.y - r), to: s }], width }];
      }
      case 'rect': {
        const s = xyOf(child(node, 'start')), e = xyOf(child(node, 'end'));
        if (!s || !e) return [];
        const corners = [frame.map(s.x, s.y), frame.map(e.x, s.y), frame.map(e.x, e.y), frame.map(s.x, e.y)];
        if (filled) return [polygonRegion(corners)];
        return [{ kind: 'stroke', start: corners[0], segs: [corners[1], corners[2], corners[3], corners[0]].map(to => ({ to })), width }];
      }
      case 'poly': {
        const pts = kicadPts(child(node, 'pts'), frame);
        if (pts.points.length < 2) return [];
        if (filled) return [{ kind: 'region', start: pts.points[0], segs: pts.segs.concat([{ to: pts.points[0] }]) }];
        return [{ kind: 'stroke', start: pts.points[0], segs: pts.segs.concat([{ to: pts.points[0] }]), width }];
      }
      case 'curve':
        model.warn('kicad: Bézier curves were skipped');
        return [];
      default:
        return [];
    }
  }

  /** (pts (xy ..) (arc (start)(mid)(end)) ..) → first point + segments. */
  function kicadPts(ptsNode, frame) {
    const points = [];
    const segs = [];
    if (!ptsNode) return { points, segs };
    for (const item of ptsNode.slice(1)) {
      if (head(item) === 'xy') {
        const p = frame.map(num(item[1]), num(item[2]));
        if (points.length > 0) segs.push({ to: p });
        points.push(p);
      } else if (head(item) === 'arc') {
        const s = xyOf(child(item, 'start')), m = xyOf(child(item, 'mid')), e = xyOf(child(item, 'end'));
        if (!s || !m || !e) continue;
        const ps = frame.map(s.x, s.y);
        if (points.length === 0) points.push(ps); else segs.push({ to: ps });
        const pe = frame.map(e.x, e.y);
        segs.push({ mid: frame.map(m.x, m.y), to: pe });
        points.push(pe);
      }
    }
    return { points, segs };
  }

  /**
   * One pad's copper outline, grown by `grow` (mask or paste margin):
   * shapes in the Gerber frame.
   */
  function padShapes(pad, at, angle, grow, model) {
    const shape = String(pad[3]);
    const size = child(pad, 'size');
    const w = Math.max(0.001, num(size?.[1]) + 2 * grow);
    const h = Math.max(0.001, num(size?.[2] ?? size?.[1]) + 2 * grow);
    switch (shape) {
      case 'circle': return [{ kind: 'circle', at, d: w }];
      case 'oval': return ovalShapes(at, w, h, angle);
      case 'rect': return [roundRectRegion(at, w, h, Math.max(0, grow), angle)];
      case 'roundrect': {
        const ratio = valueOf(pad, 'roundrect_rratio', 0.25);
        const base = Math.min(num(size?.[1]), num(size?.[2] ?? size?.[1]));
        return [roundRectRegion(at, w, h, ratio * base + grow, angle)];
      }
      case 'trapezoid': {
        const delta = child(pad, 'rect_delta');
        const ddx = num(delta?.[1]) / 2, ddy = num(delta?.[2]) / 2;
        const dx = w / 2, dy = h / 2;
        // KiCad corners in the pad frame (Y down) → flip v for the Gerber frame.
        const corners = [[-dx - ddy, dy + ddx], [dx + ddy, dy - ddx], [dx - ddy, -dy + ddx], [-dx + ddy, -dy - ddx]]
          .map(([u, v]) => { const p = rotate(u, -v, angle); return pt(at.x + p.x, at.y + p.y); });
        return [polygonRegion(corners)];
      }
      case 'custom': {
        const out = [];
        const anchor = child(child(pad, 'options'), 'anchor');
        const anchorShape = anchor ? String(anchor[1]) : 'circle';
        out.push(...padShapes([pad[0], pad[1], pad[2], anchorShape, ...pad.slice(4)], at, angle, grow, model));
        const prims = child(pad, 'primitives');
        if (grow !== 0 && prims) model.warn('kicad: custom pad primitives are not grown by mask/paste margins');
        // Primitives are in the pad frame (KiCad Y down), rotated with the pad.
        const padFrame = { map: (x, y) => { const p = rotate(x, -y, angle); return pt(at.x + p.x, at.y + p.y); } };
        for (const prim of (prims || []).slice(1)) {
          if (!Array.isArray(prim)) continue;
          if (head(prim) === 'gr_poly') {
            const pts = kicadPts(child(prim, 'pts'), padFrame);
            if (pts.points.length >= 3) out.push({ kind: 'region', start: pts.points[0], segs: pts.segs.concat([{ to: pts.points[0] }]) });
          } else {
            const isFilled = child(prim, 'fill') && ['yes', 'solid', 'true'].includes(String(child(prim, 'fill')[1]));
            const forced = isFilled ? prim : [...prim, ['fill', 'no']];
            out.push(...kicadGraphic(forced, padFrame, model));
          }
        }
        return out;
      }
      case 'chamfered_rect':
      default:
        if (shape !== 'rect') model.warn(`kicad: pad shape "${shape}" imported as a rectangle`);
        return [roundRectRegion(at, w, h, Math.max(0, grow), angle)];
    }
  }

  function parseKiCad(text) {
    const tree = parseSexpr(text);
    if (!tree || head(tree) !== 'kicad_pcb') throw new Error('Not a KiCad board (.kicad_pcb)');
    const model = new BoardModel();
    const board = new KiCadFrame();
    const setup = child(tree, 'setup');
    const maskClear = valueOf(setup, 'pad_to_mask_clearance', 0);
    const pasteClear = valueOf(setup, 'pad_to_paste_clearance', 0);
    const pasteRatio = valueOf(setup, 'pad_to_paste_clearance_ratio', 0);

    // Tracks
    for (const seg of children(tree, 'segment')) {
      const keys = layerKeys(layersOf(seg));
      const s = xyOf(child(seg, 'start')), e = xyOf(child(seg, 'end'));
      if (!s || !e) continue;
      const shape = { kind: 'stroke', start: board.map(s.x, s.y), segs: [{ to: board.map(e.x, e.y) }], width: valueOf(seg, 'width', 0.25) };
      for (const k of keys) if (k.startsWith('copper')) model.add(k, shape);
    }
    for (const arc of children(tree, 'arc')) {
      const keys = layerKeys(layersOf(arc));
      const s = xyOf(child(arc, 'start')), m = xyOf(child(arc, 'mid')), e = xyOf(child(arc, 'end'));
      if (!s || !m || !e) continue;
      const shape = { kind: 'stroke', start: board.map(s.x, s.y), segs: [{ mid: board.map(m.x, m.y), to: board.map(e.x, e.y) }], width: valueOf(arc, 'width', 0.25) };
      for (const k of keys) if (k.startsWith('copper')) model.add(k, shape);
    }

    // Vias: a ring on each outer copper layer they reach, plus the hole.
    for (const via of children(tree, 'via')) {
      const at = xyOf(child(via, 'at'));
      if (!at) continue;
      const p = board.map(at.x, at.y);
      const size = valueOf(via, 'size', 0.6);
      const names = layersOf(via);
      const reaches = (side) => names.includes(side) || names.length === 0 || (head(via) === 'via' && !child(via, 'blind') && !child(via, 'micro'));
      if (reaches('F.Cu')) model.add('copper:top', { kind: 'circle', at: p, d: size });
      if (reaches('B.Cu')) model.add('copper:bottom', { kind: 'circle', at: p, d: size });
      const drill = valueOf(via, 'drill', 0);
      if (drill > 0) model.drills.push({ at: p, d: drill, plated: true, via: true });
    }

    // Zone fills
    for (const zone of children(tree, 'zone')) {
      for (const fp of children(zone, 'filled_polygon')) {
        const names = layersOf(fp);
        const pts = kicadPts(child(fp, 'pts'), board);
        if (pts.points.length < 3) continue;
        const region = { kind: 'region', start: pts.points[0], segs: pts.segs.concat([{ to: pts.points[0] }]) };
        for (const k of layerKeys(names.length ? names : layersOf(zone))) if (k.startsWith('copper')) model.add(k, region);
      }
    }

    // Board graphics: outline and silkscreen (text is skipped).
    const addGraphic = (node, frame) => {
      const keys = layerKeys(layersOf(node));
      const target = [...keys].find(k => k === 'outline' || k.startsWith('silk') || k.startsWith('copper') || k.startsWith('mask'));
      if (!target) return;
      for (const shape of kicadGraphic(node, frame, model)) model.add(target, shape);
    };
    for (const g of tree) {
      if (Array.isArray(g) && /^gr_(line|arc|circle|rect|poly|curve)$/.test(head(g))) addGraphic(g, board);
      if (Array.isArray(g) && /^gr_text/.test(head(g))) model.warn('kicad: text items were skipped');
    }

    // Footprints (KiCad 6+ "footprint", KiCad 5 "module")
    for (const fpNode of [...children(tree, 'footprint'), ...children(tree, 'module')]) {
      const fat = xyOf(child(fpNode, 'at')) || { x: 0, y: 0, a: 0 };
      const frame = new KiCadFrame(fat);
      const fpMask = valueOf(fpNode, 'solder_mask_margin', null);
      const fpPaste = valueOf(fpNode, 'solder_paste_margin', null);
      const fpPasteRatio = valueOf(fpNode, 'solder_paste_ratio', valueOf(fpNode, 'solder_paste_margin_ratio', null));
      for (const g of fpNode) {
        if (Array.isArray(g) && /^fp_(line|arc|circle|rect|poly|curve)$/.test(head(g))) addGraphic(g, frame);
      }
      for (const pad of children(fpNode, 'pad')) {
        const type = String(pad[2]);
        const pat = xyOf(child(pad, 'at')) || { x: 0, y: 0, a: 0 };
        const center = frame.map(pat.x, pat.y);
        // The pad's own angle in the file is already absolute (footprint + pad).
        const angle = pat.a;
        const keys = layerKeys(layersOf(pad));
        const size = child(pad, 'size');
        const minSide = Math.min(num(size?.[1]), num(size?.[2] ?? size?.[1]));

        if (type !== 'np_thru_hole') {
          for (const side of ['top', 'bottom']) {
            if (keys.has(`copper:${side}`)) padShapes(pad, center, angle, 0, model).forEach(s => model.add(`copper:${side}`, s));
          }
        }
        const maskGrow = valueOf(pad, 'solder_mask_margin', fpMask ?? maskClear);
        for (const side of ['top', 'bottom']) {
          if (keys.has(`mask:${side}`)) padShapes(pad, center, angle, maskGrow, model).forEach(s => model.add(`mask:${side}`, s));
        }
        if (type === 'smd') {
          const ratio = valueOf(pad, 'solder_paste_margin_ratio', fpPasteRatio ?? pasteRatio);
          const pasteGrow = valueOf(pad, 'solder_paste_margin', fpPaste ?? pasteClear) + ratio * minSide;
          for (const side of ['top', 'bottom']) {
            if (keys.has(`paste:${side}`)) padShapes(pad, center, angle, pasteGrow, model).forEach(s => model.add(`paste:${side}`, s));
          }
        }

        const drill = child(pad, 'drill');
        if (drill && (type === 'thru_hole' || type === 'np_thru_hole')) {
          const oval = drill[1] === 'oval';
          const dw = num(oval ? drill[2] : drill[1]);
          const dh = oval ? num(drill[3] ?? drill[2]) : dw;
          const off = xyOf(child(drill, 'offset'));
          const o = off ? rotate(off.x, -off.y, angle) : pt(0, 0);
          const hc = pt(center.x + o.x, center.y + o.y);
          const plated = type === 'thru_hole';
          if (!oval || Math.abs(dw - dh) < 1e-6) {
            if (dw > 0) model.drills.push({ at: hc, d: dw, plated });
          } else {
            const d = Math.min(dw, dh), half = (Math.max(dw, dh) - d) / 2;
            const a = dw > dh ? rotate(-half, 0, angle) : rotate(0, -half, angle);
            const b = dw > dh ? rotate(half, 0, angle) : rotate(0, half, angle);
            model.slots.push({ from: pt(hc.x + a.x, hc.y + a.y), to: pt(hc.x + b.x, hc.y + b.y), d, plated });
          }
        }
      }
      if (children(fpNode, 'fp_text').length || children(fpNode, 'property').length) {
        // Reference/value text on silkscreen is not converted.
        if (children(fpNode, 'fp_text').some(t => /SilkS|Silkscreen/.test(String(child(t, 'layer')?.[1])))) model.warn('kicad: footprint text on silkscreen was skipped');
      }
    }
    return model;
  }

  // ────────────────────────────────────────────────────────────────────
  // Minimal XML reader (IPC-2581 is plain elements and attributes)
  // ────────────────────────────────────────────────────────────────────

  function parseXml(text) {
    const root = { name: '#root', attrs: {}, children: [] };
    const stack = [root];
    const re = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<![^>]*>|<\?[\s\S]*?\?>|<\/\s*([^\s>]+)\s*>|<([^\s/>!?]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
    const attrRe = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let m;
    while ((m = re.exec(text))) {
      if (m[1]) {
        const name = local(m[1]);
        // Pop to the matching element (tolerant of stray close tags).
        for (let i = stack.length - 1; i > 0; i--) {
          if (stack[i].name === name) { stack.length = i; break; }
        }
      } else if (m[2]) {
        const el = { name: local(m[2]), attrs: {}, children: [] };
        let a;
        attrRe.lastIndex = 0;
        while ((a = attrRe.exec(m[3] || ''))) el.attrs[local(a[1])] = decode(a[2] ?? a[3] ?? '');
        stack[stack.length - 1].children.push(el);
        if (!m[4]) stack.push(el);
      }
    }
    return root;
  }
  const local = (name) => String(name).replace(/^.*:/, '');
  const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const kids = (el, name) => el ? el.children.filter(c => !name || c.name === name) : [];
  const kid = (el, name) => kids(el, name)[0] || null;
  function* walk(el) { yield el; for (const c of el.children) yield* walk(c); }
  const findFirst = (el, name) => { for (const e of walk(el)) if (e.name === name) return e; return null; };
  const findAll = (el, name) => { const out = []; for (const e of walk(el)) if (e.name === name) out.push(e); return out; };

  // ────────────────────────────────────────────────────────────────────
  // IPC-2581
  // ────────────────────────────────────────────────────────────────────

  const UNIT_SCALE = { MILLIMETER: 1, MM: 1, MICRON: 0.001, INCH: 25.4, MIL: 0.0254 };

  function ipcLayerKey(layer) {
    const fn = String(layer?.attrs.layerFunction || '').toUpperCase();
    const side = String(layer?.attrs.side || '').toUpperCase();
    const s = side === 'BOTTOM' ? 'bottom' : side === 'TOP' ? 'top' : null;
    if (['SIGNAL', 'CONDUCTOR', 'PLANE', 'MIXED', 'CONDFILM', 'CONDFOIL'].includes(fn)) return s ? `copper:${s}` : null;
    if (fn === 'SOLDERMASK') return s ? `mask:${s}` : null;
    if (fn === 'SOLDERPASTE' || fn === 'PASTEMASK') return s ? `paste:${s}` : null;
    if (fn === 'SILKSCREEN' || fn === 'LEGEND') return s ? `silk:${s}` : null;
    if (fn === 'DRILL') return 'drill';
    if (fn === 'BOARD_OUTLINE' || fn === 'ROUT' || fn === 'PROFILE') return 'outline';
    return null;
  }

  function parseIpc2581(text) {
    const doc = parseXml(text);
    const top = findFirst(doc, 'IPC-2581');
    if (!top) throw new Error('Not an IPC-2581 file');
    const model = new BoardModel();
    const cadHeader = findFirst(top, 'CadHeader');
    const baseUnits = String(cadHeader?.attrs.units || 'MILLIMETER').toUpperCase();
    const k = UNIT_SCALE[baseUnits] ?? 1;
    const n = (v, scale = k) => (parseFloat(v) || 0) * scale;

    // Dictionaries: standard primitives (pads) and line descriptions.
    const prims = new Map();
    for (const dict of findAll(top, 'DictionaryStandard')) {
      const dk = UNIT_SCALE[String(dict.attrs.units || baseUnits).toUpperCase()] ?? k;
      for (const entry of kids(dict, 'EntryStandard')) {
        const shape = entry.children[0];
        if (shape) prims.set(entry.attrs.id, { shape, k: dk });
      }
    }
    const lineDescs = new Map();
    for (const dict of findAll(top, 'DictionaryLineDesc')) {
      const dk = UNIT_SCALE[String(dict.attrs.units || baseUnits).toUpperCase()] ?? k;
      for (const entry of kids(dict, 'EntryLineDesc')) {
        const ld = kid(entry, 'LineDesc');
        if (ld) lineDescs.set(entry.attrs.id, n(ld.attrs.lineWidth, dk));
      }
    }
    const widthOf = (el, fallback = 0.1) => {
      const ld = kid(el, 'LineDesc');
      if (ld) return Math.max(0.01, n(ld.attrs.lineWidth));
      const ref = kid(el, 'LineDescRef');
      if (ref && lineDescs.has(ref.attrs.id)) return Math.max(0.01, lineDescs.get(ref.attrs.id));
      return fallback;
    };

    const layers = new Map();
    for (const layer of findAll(top, 'Layer')) layers.set(layer.attrs.name, layer);

    /** Polygon / Polyline steps → start + segs. */
    const polySteps = (el, xf) => {
      let start = null;
      const segs = [];
      let last = null;
      for (const step of el.children) {
        if (step.name === 'PolyBegin') { start = xf(n(step.attrs.x), n(step.attrs.y)); last = start; }
        else if (step.name === 'PolyStepSegment') { const p = xf(n(step.attrs.x), n(step.attrs.y)); segs.push({ to: p }); last = p; }
        else if (step.name === 'PolyStepCurve' && last) {
          const p = xf(n(step.attrs.x), n(step.attrs.y));
          const c = xf(n(step.attrs.centerX), n(step.attrs.centerY));
          const cw = String(step.attrs.clockwise).toLowerCase() === 'true';
          segs.push({ mid: ipcArcMid(last, p, c, cw), to: p });
          last = p;
        }
      }
      return start ? { start, segs } : null;
    };

    /** Standard primitive → shapes at (x, y), rotated by deg. */
    const primShapes = (id, at, deg, mirror) => {
      const entry = prims.get(id);
      if (!entry) { model.warn(`ipc-2581: unknown pad primitive "${id}"`); return []; }
      const { shape, k: pk } = entry;
      const a = (name) => (parseFloat(shape.attrs[name]) || 0) * pk;
      switch (shape.name) {
        case 'Circle': return [{ kind: 'circle', at, d: a('diameter') }];
        case 'RectCenter': return [roundRectRegion(at, a('width'), a('height'), 0, deg)];
        case 'RectRound': return [roundRectRegion(at, a('width'), a('height'), a('radius'), deg)];
        case 'RectCham': return [roundRectRegion(at, a('width'), a('height'), 0, deg)];
        case 'Oval': return ovalShapes(at, a('width'), a('height'), deg);
        case 'Contour': {
          const poly = kid(shape, 'Polygon');
          const xf = (x, y) => { const p = rotate(mirror ? -x : x, y, deg); return pt(at.x + p.x * pk / k, at.y + p.y * pk / k); };
          const steps = poly && polySteps(poly, xf);
          return steps ? [{ kind: 'region', start: steps.start, segs: steps.segs }] : [];
        }
        default:
          model.warn(`ipc-2581: pad primitive ${shape.name} imported as its bounding circle`);
          return [{ kind: 'circle', at, d: Math.max(a('diameter'), a('width'), a('height')) }];
      }
    };

    const xformOf = (el) => {
      const xf = kid(el, 'Xform');
      return {
        rot: parseFloat(xf?.attrs.rotation) || 0,
        mirror: String(xf?.attrs.mirror).toLowerCase() === 'true',
        dx: n(xf?.attrs.xOffset), dy: n(xf?.attrs.yOffset),
      };
    };

    const step = findFirst(top, 'Step');
    if (!step) throw new Error('IPC-2581 file has no Step');

    // Board outline from the step profile.
    const profile = kid(step, 'Profile');
    if (profile) {
      for (const poly of [...kids(profile, 'Polygon'), ...kids(profile, 'Cutout')]) {
        const steps = polySteps(poly, pt);
        if (steps) model.add('outline', { kind: 'stroke', start: steps.start, segs: steps.segs, width: 0.05 });
      }
    }

    for (const lf of kids(step, 'LayerFeature')) {
      const layer = layers.get(lf.attrs.layerRef);
      const key = ipcLayerKey(layer);
      if (!key) continue;
      for (const set of kids(lf, 'Set')) {
        // Holes (drill layers carry them; some writers put them on copper sets)
        for (const hole of kids(set, 'Hole')) {
          const d = n(hole.attrs.diameter);
          if (d > 0) model.drills.push({ at: pt(n(hole.attrs.x), n(hole.attrs.y)), d, plated: String(hole.attrs.platingStatus || '').toUpperCase() !== 'NONPLATED' });
        }
        if (kids(set, 'SlotCavity').length) model.warn('ipc-2581: slot cavities were skipped');
        if (key === 'drill') continue;
        // Pads
        for (const pad of kids(set, 'Pad')) {
          const loc = kid(pad, 'Location');
          const ref = kid(pad, 'StandardPrimitiveRef');
          if (!loc || !ref) continue;
          const xf = xformOf(pad);
          const at = pt(n(loc.attrs.x) + xf.dx, n(loc.attrs.y) + xf.dy);
          for (const s of primShapes(ref.attrs.id, at, xf.rot, xf.mirror)) model.add(key, s);
        }
        // Features
        for (const features of kids(set, 'Features')) {
          const xf = xformOf(features);
          const loc = kid(features, 'Location');
          const ox = loc ? n(loc.attrs.x) : 0, oy = loc ? n(loc.attrs.y) : 0;
          const map = (x, y) => { const p = rotate(xf.mirror ? -x : x, y, xf.rot); return pt(ox + xf.dx + p.x, oy + xf.dy + p.y); };
          for (const f of features.children) {
            if (f.name === 'Line') {
              model.add(key, { kind: 'stroke', start: map(n(f.attrs.startX), n(f.attrs.startY)), segs: [{ to: map(n(f.attrs.endX), n(f.attrs.endY)) }], width: widthOf(f) });
            } else if (f.name === 'Arc') {
              const s = map(n(f.attrs.startX), n(f.attrs.startY));
              const e = map(n(f.attrs.endX), n(f.attrs.endY));
              const c = map(n(f.attrs.centerX), n(f.attrs.centerY));
              const cw = String(f.attrs.clockwise).toLowerCase() === 'true';
              const full = Math.hypot(s.x - e.x, s.y - e.y) < 1e-6;
              if (full) {
                const r = Math.hypot(s.x - c.x, s.y - c.y);
                const opp = pt(2 * c.x - s.x, 2 * c.y - s.y);
                model.add(key, { kind: 'stroke', start: s, segs: [{ mid: ipcArcMid(s, opp, c, cw, r), to: opp }, { mid: ipcArcMid(opp, s, c, cw, r), to: s }], width: widthOf(f) });
              } else {
                model.add(key, { kind: 'stroke', start: s, segs: [{ mid: ipcArcMid(s, e, c, cw), to: e }], width: widthOf(f) });
              }
            } else if (f.name === 'Polyline') {
              const steps = polySteps(f, map);
              if (steps) model.add(key, { kind: 'stroke', start: steps.start, segs: steps.segs, width: widthOf(f) });
            } else if (f.name === 'Contour') {
              const poly = kid(f, 'Polygon');
              const steps = poly && polySteps(poly, map);
              if (steps) model.add(key, { kind: 'region', start: steps.start, segs: steps.segs });
              if (kids(f, 'Cutout').length) model.warn('ipc-2581: contour cutouts (holes in pours) were dropped');
            } else if (f.name === 'StandardPrimitiveRef') {
              for (const s of primShapes(f.attrs.id, map(0, 0), xf.rot, xf.mirror)) model.add(key, s);
            } else if (f.name === 'Text' || f.name === 'UserSpecial') {
              model.warn(`ipc-2581: ${f.name} features were skipped`);
            }
          }
        }
      }
    }
    return model;
  }

  /** Midpoint of an IPC arc (centre + direction), for the 3-point model. */
  function ipcArcMid(s, e, c, cw, rOverride = null) {
    const r = rOverride ?? Math.hypot(s.x - c.x, s.y - c.y);
    const a0 = Math.atan2(s.y - c.y, s.x - c.x);
    let a1 = Math.atan2(e.y - c.y, e.x - c.x);
    let sweep = a1 - a0;
    if (cw) { while (sweep >= 0) sweep -= 2 * Math.PI; }
    else { while (sweep <= 0) sweep += 2 * Math.PI; }
    if (Math.hypot(s.x - e.x, s.y - e.y) < 1e-9) sweep = cw ? -Math.PI : Math.PI;
    const am = a0 + sweep / 2;
    return pt(c.x + r * Math.cos(am), c.y + r * Math.sin(am));
  }

  // ────────────────────────────────────────────────────────────────────
  // Public API
  // ────────────────────────────────────────────────────────────────────

  const PcbCadImport = {
    extensions: ['.kicad_pcb', '.xml', '.cvg'],

    /** Whether a file name could be a CAD board this importer reads. */
    isCadName(name) {
      const lower = String(name || '').toLowerCase();
      return this.extensions.some(ext => lower.endsWith(ext));
    },

    /** Detects the format from name and content: 'kicad' | 'ipc2581' | null. */
    detect(name, text) {
      const lower = String(name || '').toLowerCase();
      const headText = String(text || '').slice(0, 4096);
      if (lower.endsWith('.kicad_pcb') || /^\s*\(kicad_pcb\b/.test(headText)) return 'kicad';
      if (/<(?:\w+:)?IPC-2581\b/.test(headText)) return 'ipc2581';
      return null;
    },

    /**
     * Converts a board file's text into per-layer fabrication files.
     * @returns {{format: string, files: Array<{name, text, layer}>, warnings: string[]}}
     */
    convert(name, text) {
      const format = this.detect(name, text);
      if (!format) throw new Error('Unrecognised board file (expected KiCad .kicad_pcb or IPC-2581)');
      const base = String(name || 'board').replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}._-]+/gu, '_') || 'board';
      const model = format === 'kicad' ? parseKiCad(text) : parseIpc2581(text);
      const generator = format === 'kicad' ? 'KiCad board' : 'IPC-2581';
      return { format, files: boardToFiles(model, base, generator), warnings: model.warnings };
    },

    // Exposed for tests
    _parseSexpr: parseSexpr,
    _parseXml: parseXml,
    _parseKiCad: parseKiCad,
    _parseIpc2581: parseIpc2581,
    _writeGerber: writeGerber,
    _writeExcellon: writeExcellon,
  };

  ROOT.PcbCadImport = PcbCadImport;
  if (typeof module !== 'undefined' && module.exports) module.exports = PcbCadImport;
})();
