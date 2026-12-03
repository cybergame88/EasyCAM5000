/*!
 * @file        ui/ui-tool-manager.js
 * @description Tool Manager: browse, add, edit, duplicate and delete the
 *              tools of the library, choose which operations list each
 *              tool (with ToolCompat marking what suits what), audit the
 *              whole library, and save it. Saving goes through CustomFiles
 *              as a custom tool library, so it is checked, stored and
 *              restored exactly like a dropped tools.json; Reset returns
 *              to the built-in library.
 * @license     AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const ROOT = globalThis;

  /** Geometry each type needs (ToolLibrary TYPES), then the optional fields offered. */
  const TYPE_GEOMETRY = {
    flat: ['diameter'],
    ball: ['diameter'],
    bull: ['diameter', 'cornerRadius'],
    corn: ['diameter'],
    drill: ['diameter'],
    vbit: ['diameter', 'tipDiameter', 'angle'],
    taperedBall: ['diameter', 'tipDiameter', 'halfAngle']
  };
  const TYPES = Object.keys(TYPE_GEOMETRY);
  const OPTIONAL_GEOMETRY = ['flutes', 'cuttingLength', 'shankDiameter'];
  const TAPERED_OPTIONAL = ['effectiveDiameter'];
  const CUTTING_REQUIRED = ['feedRate', 'plungeRate', 'spindleSpeed'];
  const CUTTING_OPTIONAL = ['maxDepthPerPass', 'stepOver'];
  const UNITS = {
    diameter: 'mm', cornerRadius: 'mm', tipDiameter: 'mm', angle: '°', halfAngle: '°',
    effectiveDiameter: 'mm', flutes: '', cuttingLength: 'mm', shankDiameter: 'mm',
    feedRate: 'mm/min', plungeRate: 'mm/min', spindleSpeed: 'RPM', maxDepthPerPass: 'mm', stepOver: '%'
  };
  const MARK = { ok: '✓', warn: '⚠', no: '✗' };

  const t = (key, values) => i18n.t(`modals.toolManager.${key}`, values);
  const fmt = (descriptor) => (descriptor == null ? '' : typeof descriptor === 'string' ? descriptor : i18n.format(descriptor));
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const el = (tag, props = {}, children = []) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k === 'dataset') Object.assign(node.dataset, v);
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v === true ? '' : v);
    }
    for (const child of [].concat(children)) if (child != null) node.append(child);
    return node;
  };

  const ToolManager = {
    ctrl: null,
    tools: [],        // working copy
    selectedId: null,
    filterOp: '',
    search: '',
    dirty: false,
    fresh: new Set(), // ids added this session: their id is still editable
    auditOpen: false,

    /** Operation types of this app that take a tool. */
    opTypes() {
      const reg = this.ctrl.core.registry;
      return (reg?.types() || []).filter(type => {
        const entry = reg.get(type);
        return entry && !entry.virtual && ROOT.ToolCompat.knows(type);
      });
    },

    open(ctrl) {
      this.ctrl = ctrl;
      const modal = document.getElementById('tool-manager-modal');
      if (!modal) return;
      this.tools = clone(ctrl.core.toolLibrary.tools);
      this.selectedId = this.tools[0]?.id ?? null;
      this.filterOp = '';
      this.search = '';
      this.dirty = false;
      this.fresh = new Set();
      this.render();
      ctrl.modalManager.showModal('toolManager');
    },

    isCustom() {
      try { return this.ctrl.customFiles?.occupants('toolLibrary').length > 0; } catch (e) { return false; }
    },

    selected() {
      return this.tools.find(tool => tool.id === this.selectedId) || null;
    },

    touch() {
      this.dirty = true;
      const save = document.getElementById('tool-manager-save');
      if (save) save.disabled = false;
    },

    // ─── Rendering ───────────────────────────────────────────────────

    render() {
      const body = document.getElementById('tool-manager-body');
      const sub = document.getElementById('tool-manager-subtitle');
      if (!body) return;
      if (sub) sub.textContent = t(this.isCustom() ? 'customLibrary' : 'builtInLibrary', { count: this.tools.length });
      body.replaceChildren(
        el('div', { class: 'tool-manager__main' }, [this.renderList(), this.renderEditor()]),
        this.renderAudit()
      );
      this.renderFooter();
    },

    rerender(keepFocus = false) {
      const active = keepFocus ? document.activeElement?.id : null;
      this.render();
      if (active) document.getElementById(active)?.focus();
    },

    visibleTools() {
      const q = this.search.trim().toLowerCase();
      return this.tools.filter(tool => {
        if (this.filterOp && !(tool.operations || []).includes(this.filterOp)) return false;
        if (!q) return true;
        return `${tool.id} ${this.toolName(tool)} ${tool.type}`.toLowerCase().includes(q);
      });
    },

    toolName(tool) {
      // A generated name needs the type's geometry; until it is filled in, the id stands in.
      const complete = (TYPE_GEOMETRY[tool.type] || []).every(f => tool.geometry?.[f] > 0);
      if (tool.name == null && !complete) return tool.id;
      try { return fmt(ROOT.ToolLibrary.label(tool)); } catch (e) { return tool.id; }
    },

    renderList() {
      const ops = this.opTypes();
      const filter = el('select', {
        id: 'tool-manager-filter', 'aria-label': t('filter'),
        onchange: e => { this.filterOp = e.target.value; this.rerender(true); }
      }, [el('option', { value: '', text: t('allOperations') }),
        ...ops.map(op => el('option', { value: op, text: i18n.t(`ops.${op}.label`), selected: op === this.filterOp }))]);
      const search = el('input', {
        id: 'tool-manager-search', type: 'search', value: this.search, placeholder: t('search'), 'aria-label': t('search'),
        oninput: e => { this.search = e.target.value; this.renderListRows(); }
      });
      const actions = el('div', { class: 'tool-manager__list-actions' }, [
        el('button', { type: 'button', class: 'btn btn--secondary', text: t('add'), onclick: () => this.addTool() }),
        el('button', { type: 'button', class: 'btn btn--secondary', text: t('duplicate'), disabled: !this.selected(), onclick: () => this.duplicateTool() }),
        el('button', { type: 'button', class: 'btn btn--secondary', text: t('delete'), disabled: !this.selected(), onclick: () => this.deleteTool() })
      ]);
      const rows = el('div', { class: 'tool-manager__rows', id: 'tool-manager-rows', role: 'listbox', 'aria-label': t('tools') });
      const wrap = el('div', { class: 'tool-manager__list' }, [el('div', { class: 'tool-manager__filters' }, [filter, search]), rows, actions]);
      setTimeout(() => this.renderListRows(), 0);
      return wrap;
    },

    renderListRows() {
      const rows = document.getElementById('tool-manager-rows');
      if (!rows) return;
      const ops = this.opTypes();
      const errors = this.errorsById();
      const list = this.visibleTools();
      rows.replaceChildren(...list.map(tool => {
        const appOps = (tool.operations || []).filter(op => ops.includes(op));
        const worst = appOps.reduce((w, op) => {
          const level = ROOT.ToolCompat.check(tool, op).level;
          return level === 'no' ? 'no' : (level === 'warn' && w !== 'no') ? 'warn' : w;
        }, 'ok');
        const flag = errors.has(tool.id) ? 'no' : worst;
        return el('button', {
          type: 'button', role: 'option', class: `tool-manager__row${tool.id === this.selectedId ? ' is-selected' : ''}`,
          'aria-selected': String(tool.id === this.selectedId),
          onclick: () => { this.selectedId = tool.id; this.rerender(); }
        }, [
          el('span', { class: `tool-manager__flag is-${flag}`, text: MARK[flag], title: errors.get(tool.id) || '' }),
          el('span', { class: 'tool-manager__row-name', text: this.toolName(tool) }),
          el('span', { class: 'tool-manager__row-meta', text: `${tool.toolNumber != null ? 'T' + tool.toolNumber + ' · ' : ''}${appOps.length} ${t('opsShort')}` })
        ]);
      }));
      if (list.length === 0) rows.append(el('div', { class: 'tool-manager__empty', text: t('noMatch') }));
    },

    numberField(tool, group, field, required) {
      const id = `tm-${group}-${field}`;
      const value = tool[group]?.[field];
      const input = el('input', {
        id, type: 'number', step: 'any', min: '0', value: value ?? '', required: required || undefined,
        onchange: e => {
          const raw = e.target.value.trim();
          tool[group] ||= {};
          if (raw === '') delete tool[group][field];
          else tool[group][field] = Number(raw);
          this.touch();
          this.rerender(true);
        }
      });
      return el('label', { class: 'tool-manager__field', for: id }, [
        el('span', { text: `${t(`fields.${field}`)}${UNITS[field] ? ' (' + UNITS[field] + ')' : ''}${required ? ' *' : ''}` }),
        input
      ]);
    },

    renderEditor() {
      const tool = this.selected();
      const pane = el('div', { class: 'tool-manager__editor' });
      if (!tool) {
        pane.append(el('p', { class: 'tool-manager__empty', text: t('selectTool') }));
        return pane;
      }
      const error = this.errorsById().get(tool.id);
      if (error) pane.append(el('div', { class: 'tool-manager__error', role: 'alert', text: error }));

      // Identity
      const idInput = el('input', {
        id: 'tm-id', type: 'text', value: tool.id, readonly: !this.fresh.has(tool.id) || undefined,
        title: this.fresh.has(tool.id) ? '' : t('idLocked'),
        onchange: e => {
          const next = e.target.value.trim();
          if (!next || next === tool.id) return;
          this.fresh.delete(tool.id); this.fresh.add(next);
          tool.id = next; this.selectedId = next; this.touch(); this.rerender(true);
        }
      });
      const nameInput = el('input', {
        id: 'tm-name', type: 'text', value: tool.name ?? '', placeholder: this.toolName({ ...tool, name: undefined }),
        onchange: e => { const v = e.target.value.trim(); if (v) tool.name = v; else delete tool.name; this.touch(); this.rerender(true); }
      });
      const typeSelect = el('select', {
        id: 'tm-type',
        onchange: e => { tool.type = e.target.value; this.touch(); this.rerender(true); }
      }, TYPES.map(type => el('option', { value: type, text: t(`types.${type}`), selected: type === tool.type })));
      const numberInput = el('input', {
        id: 'tm-toolNumber', type: 'number', min: '1', step: '1', value: tool.toolNumber ?? '',
        onchange: e => { const v = e.target.value.trim(); if (v === '') delete tool.toolNumber; else tool.toolNumber = Number(v); this.touch(); this.rerender(true); }
      });
      pane.append(el('fieldset', { class: 'tool-manager__group' }, [
        el('legend', { text: t('identity') }),
        el('div', { class: 'tool-manager__grid' }, [
          el('label', { class: 'tool-manager__field', for: 'tm-id' }, [el('span', { text: t('fields.id') + ' *' }), idInput]),
          el('label', { class: 'tool-manager__field', for: 'tm-name' }, [el('span', { text: t('fields.name') }), nameInput]),
          el('label', { class: 'tool-manager__field', for: 'tm-type' }, [el('span', { text: t('fields.type') + ' *' }), typeSelect]),
          el('label', { class: 'tool-manager__field', for: 'tm-toolNumber', title: t('toolNumberTip') }, [el('span', { text: t('fields.toolNumber') + ' (T)' }), numberInput])
        ])
      ]));

      // Geometry and cutting data
      const required = TYPE_GEOMETRY[tool.type] || ['diameter'];
      const optional = [...(ROOT.ToolLibrary.isTapered(tool) ? TAPERED_OPTIONAL : []), ...OPTIONAL_GEOMETRY];
      pane.append(el('fieldset', { class: 'tool-manager__group' }, [
        el('legend', { text: t('geometry') }),
        el('div', { class: 'tool-manager__grid' }, [
          ...required.map(f => this.numberField(tool, 'geometry', f, true)),
          ...optional.map(f => this.numberField(tool, 'geometry', f, false))
        ])
      ]));
      pane.append(el('fieldset', { class: 'tool-manager__group' }, [
        el('legend', { text: t('cutting') }),
        el('div', { class: 'tool-manager__grid' }, [
          ...CUTTING_REQUIRED.map(f => this.numberField(tool, 'cutting', f, true)),
          ...CUTTING_OPTIONAL.map(f => this.numberField(tool, 'cutting', f, false))
        ])
      ]));

      // Operations, each marked by ToolCompat
      const ops = this.opTypes();
      const listed = new Set(tool.operations || []);
      const opsBox = el('div', { class: 'tool-manager__ops' }, ops.map(op => {
        const result = ROOT.ToolCompat.check(tool, op);
        const id = `tm-op-${op}`;
        const checked = listed.has(op);
        const box = el('input', {
          id, type: 'checkbox', checked: checked || undefined,
          // An unsuitable type cannot be newly listed; one already listed can be cleared.
          disabled: (result.level === 'no' && !checked) || undefined,
          onchange: e => {
            const set = new Set(tool.operations || []);
            if (e.target.checked) set.add(op); else set.delete(op);
            tool.operations = [...set];
            this.touch();
            this.rerender(true);
          }
        });
        const why = result.reason ? fmt(result.reason) : t('suits');
        return el('label', { class: `tool-manager__op is-${result.level}`, for: id, title: why }, [
          box,
          el('span', { class: `tool-manager__flag is-${result.level}`, text: MARK[result.level], 'aria-hidden': 'true' }),
          el('span', { class: 'tool-manager__op-name', text: i18n.t(`ops.${op}.label`) }),
          el('span', { class: 'tool-manager__op-why', text: result.level === 'ok' ? '' : why })
        ]);
      }));
      const others = (tool.operations || []).filter(op => !ops.includes(op));
      pane.append(el('fieldset', { class: 'tool-manager__group' }, [
        el('legend', { text: t('operations') }),
        el('p', { class: 'tool-manager__hint', text: t('operationsHint') }),
        opsBox,
        others.length ? el('p', { class: 'tool-manager__hint', text: t('otherApp', { ops: others.join(', ') }) }) : null,
        el('div', { class: 'tool-manager__list-actions' }, [
          el('button', { type: 'button', class: 'btn btn--secondary', text: t('autoAssign'), title: t('autoAssignTip'), onclick: () => this.autoAssign(tool) })
        ])
      ]));
      return pane;
    },

    renderAudit() {
      const ops = this.opTypes();
      const { issues, uncovered } = ROOT.ToolCompat.audit(this.tools, ops);
      const errors = this.errorsById();
      const items = [];
      for (const [id, message] of errors) items.push({ level: 'no', id, text: `${id}: ${message}` });
      for (const op of uncovered) items.push({ level: 'warn', id: null, text: t('uncovered', { op: i18n.t(`ops.${op}.label`) }) });
      for (const issue of issues) {
        const tool = this.tools.find(x => x.id === issue.toolId);
        items.push({ level: issue.level, id: issue.toolId, text: `${tool ? this.toolName(tool) : issue.toolId} → ${i18n.t(`ops.${issue.op}.label`)}: ${fmt(issue.reason)}` });
      }
      const head = el('div', { class: 'tool-manager__audit-head' }, [
        el('strong', { text: t('audit') }),
        el('span', { text: items.length === 0 ? t('auditClean') : t('auditCount', { count: items.length }) })
      ]);
      const list = el('ul', { class: 'tool-manager__audit-list' }, items.slice(0, 200).map(item => el('li', { class: `is-${item.level}` }, [
        el('span', { class: `tool-manager__flag is-${item.level}`, text: MARK[item.level] }),
        item.id
          ? el('button', { type: 'button', class: 'tool-manager__link', text: item.text, onclick: () => { this.selectedId = item.id; this.filterOp = ''; this.search = ''; this.rerender(); } })
          : el('span', { text: item.text })
      ])));
      // Folded unless something blocks saving, or the user opened it.
      const open = this.auditOpen || items.some(item => item.level === 'no');
      return el('details', { class: 'tool-manager__audit', open: open || undefined, ontoggle: e => { this.auditOpen = e.target.open; } }, [el('summary', {}, [head]), list]);
    },

    renderFooter() {
      const footer = document.getElementById('tool-manager-footer');
      if (!footer) return;
      const hasErrors = this.errorsById().size > 0;
      footer.replaceChildren(
        el('button', { type: 'button', class: 'btn btn--secondary', text: t('reset'), disabled: !this.isCustom() || undefined, title: t('resetTip'), onclick: () => this.reset() }),
        el('button', { type: 'button', class: 'btn btn--secondary', text: t('export'), onclick: () => this.exportJson() }),
        el('span', { class: 'tool-manager__spacer' }),
        el('button', { type: 'button', class: 'btn btn--secondary', text: i18n.t('common.cancel'), onclick: () => this.ctrl.modalManager.closeModal() }),
        el('button', { type: 'button', id: 'tool-manager-save', class: 'btn btn--primary', text: t('save'), disabled: (!this.dirty || hasErrors) || undefined, title: hasErrors ? t('fixErrors') : '', onclick: () => this.save() })
      );
    },

    // ─── Checks ──────────────────────────────────────────────────────

    /** id → first problem, from ToolLibrary.validateTool plus library-wide rules. */
    errorsById() {
      const errors = new Map();
      const checker = new ROOT.ToolLibrary();
      const ids = new Map(), slots = new Map();
      for (const tool of this.tools) {
        try {
          checker.validateTool(tool);
        } catch (e) {
          errors.set(tool.id, e.i18n ? i18n.t(e.i18n.key, e.i18n.values) : e.message);
          continue;
        }
        if (ids.has(tool.id)) { errors.set(tool.id, t('duplicateId')); continue; }
        ids.set(tool.id, true);
        if (tool.toolNumber != null) {
          if (slots.has(tool.toolNumber)) errors.set(tool.id, t('duplicateNumber', { number: tool.toolNumber, id: slots.get(tool.toolNumber) }));
          else slots.set(tool.toolNumber, tool.id);
        }
      }
      return errors;
    },

    // ─── Actions ─────────────────────────────────────────────────────

    uniqueId(base) {
      const taken = new Set(this.tools.map(tool => tool.id));
      let id = base, n = 2;
      while (taken.has(id)) id = `${base}_${n++}`;
      return id;
    },

    addTool() {
      const tool = {
        id: this.uniqueId('custom_flat_1mm'),
        type: 'flat',
        geometry: { diameter: 1, flutes: 2, cuttingLength: 4, shankDiameter: 3.175 },
        cutting: { feedRate: 300, plungeRate: 100, spindleSpeed: 12000, maxDepthPerPass: 0.5, stepOver: 40 },
        operations: []
      };
      tool.operations = ROOT.ToolCompat.suggest(tool, this.opTypes());
      this.tools.push(tool);
      this.fresh.add(tool.id);
      this.selectedId = tool.id;
      this.filterOp = '';
      this.search = '';
      this.touch();
      this.rerender();
      document.getElementById('tm-id')?.select();
    },

    duplicateTool() {
      const source = this.selected();
      if (!source) return;
      const copy = clone(source);
      copy.id = this.uniqueId(`${source.id}_copy`);
      delete copy.toolNumber;
      if (copy.name) copy.name = `${copy.name} (2)`;
      this.tools.splice(this.tools.indexOf(source) + 1, 0, copy);
      this.fresh.add(copy.id);
      this.selectedId = copy.id;
      this.touch();
      this.rerender();
    },

    deleteTool() {
      const tool = this.selected();
      if (!tool) return;
      const inUse = this.ctrl.core.operations.filter(op => this.ctrl.parameterStore.getAllParameters(op.id).tool === tool.id).length;
      const message = inUse > 0 ? t('confirmDeleteInUse', { name: this.toolName(tool), count: inUse }) : t('confirmDelete', { name: this.toolName(tool) });
      if (!confirm(message)) return;
      const index = this.tools.indexOf(tool);
      this.tools.splice(index, 1);
      this.selectedId = this.tools[Math.min(index, this.tools.length - 1)]?.id ?? null;
      this.touch();
      this.rerender();
    },

    autoAssign(tool) {
      const ops = this.opTypes();
      const keep = (tool.operations || []).filter(op => !ops.includes(op)); // the other app's choices stay
      tool.operations = [...keep, ...ROOT.ToolCompat.suggest(tool, ops)];
      this.touch();
      this.rerender();
    },

    libraryData() {
      return { meta: { kind: 'toolLibrary' }, tools: clone(this.tools) };
    },

    async save() {
      if (this.errorsById().size > 0) return;
      const data = this.libraryData();
      const file = new File([JSON.stringify(data, null, 2)], 'tool-manager.json', { type: 'application/json' });
      let result;
      try {
        [result] = await this.ctrl.customFiles.importFiles([file]);
      } catch (e) {
        alert(t('saveFailed', { error: e.message }));
        return;
      }
      if (!result || result.problems.length > 0) {
        alert(t('saveRefused', { reasons: (result?.problems || []).map(p => i18n.t(p.key, p.values)).join('\n') }));
        return;
      }
      const notes = result.notes.map(n => i18n.t(n.key, n.values));
      const synced = this.syncToolNumbers();
      if (synced > 0) notes.push(t('numbersSynced', { count: synced }));
      this.dirty = false;
      this.fresh = new Set();
      this.refreshPanels();
      this.ctrl.ui?.setStatus(t('saved', { count: data.tools.length }) + (notes.length ? ' ' + notes.join(' ') : ''), 'success');
      this.ctrl.modalManager.closeModal();
    },

    async reset() {
      if (!confirm(t('confirmReset'))) return;
      await this.ctrl.customFiles.remove('toolLibrary', 'library');
      this.tools = clone(this.ctrl.core.toolLibrary.tools);
      this.selectedId = this.tools[0]?.id ?? null;
      this.dirty = false;
      this.fresh = new Set();
      this.refreshPanels();
      this.ctrl.ui?.setStatus(t('resetDone'), 'info');
      this.rerender();
    },

    async exportJson() {
      const data = this.libraryData();
      const blob = new Blob([JSON.stringify(data, null, 2) + '\n'], { type: 'application/json' });
      if (typeof this.ctrl.saveBlob === 'function') await this.ctrl.saveBlob(blob, 'tools.json');
    },

    /**
     * Operations (and drill-table rows) cut with a library tool that has a
     * tool number take that number, so the program calls the changer slot
     * the library names. Tools without a number leave the operation's own.
     * @returns {number} operations changed
     */
    syncToolNumbers() {
      const { core, parameterStore } = this.ctrl;
      const def = parameterStore.parameterDefinitions.toolNumber;
      let changed = 0;
      for (const op of core.operations) {
        let touched = false;
        const params = parameterStore.getAllParameters(op.id);
        const tool = core.toolLibrary.getTool(params.tool);
        const number = tool?.toolNumber;
        if (def && Number.isInteger(number) && number > 0 && Number(params.toolNumber) !== number &&
          (!def.operationTypes || def.operationTypes.includes(op.type))) {
          parameterStore.setParameter(op.id, def.stage, 'toolNumber', number);
          touched = true;
        }
        for (const row of Object.values(op.drillTable?.rows || {})) {
          const rowNumber = core.toolLibrary.getTool(row.toolId)?.toolNumber;
          if (Number.isInteger(rowNumber) && rowNumber > 0 && row.toolNumber !== rowNumber) {
            row.toolNumber = rowNumber;
            touched = true;
          }
        }
        if (touched) changed++;
      }
      return changed;
    },

    /** Tool pickers in an open operation form read the new library. */
    refreshPanels() {
      const panel = this.ctrl.ui?.operationPanel;
      const op = panel?.resolveCurrentOperation?.();
      if (op && typeof panel.refreshOperationPanel === 'function') panel.refreshOperationPanel(this.ctrl.core.store.getOperation(op.id) || op);
    }
  };

  ROOT.ToolManager = ToolManager;
})();
