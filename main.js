/* 段落狀態 Section Status — made by whatghost_design (https://whatghostdesign.com/) */
'use strict';

const {
  Plugin, PluginSettingTab, Setting, ItemView, MarkdownView, Menu, Notice,
  editorLivePreviewField, debounce,
} = require('obsidian');
const { EditorView, Decoration, WidgetType, layer } = require('@codemirror/view');
const { StateField, StateEffect, RangeSetBuilder, EditorState } = require('@codemirror/state');

const VIEW_TYPE = 'wg-section-status-panel';

const DEFAULT_SETTINGS = {
  levels: 'h2', // h2 | h2h3 | all
  showCard: true, // 右下角總覽卡
  cardExpanded: false, // 平常只顯示精簡列
  cardSkip: '快速摘要', // 總覽不算進度的標題（逗號分隔）
  statuses: [
    { name: '架構', color: '#8b919a', cycle: true, tint: false },
    { name: '白話', color: '#d4a017', cycle: true, tint: false },
    { name: '潤過', color: '#3b82f6', cycle: true, tint: false },
    { name: '完成', color: '#22a06b', cycle: true, tint: true },
    { name: '待補', color: '#e5484d', cycle: false, tint: false },
  ],
};

// 狀態寫在標題下一行：%%狀態：白話%%（Obsidian 註解，閱讀模式看不到）
const MARKER_RE = /^[ \t]*%%[ \t]*狀態[:：][ \t]*(.*?)[ \t]*%%[ \t]*$/;
const HEADING_RE = /^(#{1,6})[ \t]+(.*)$/;
const FENCE_RE = /^[ \t]*(`{3,}|~{3,})/;

const markerText = (name) => `%%狀態：${name}%%`;

/* ---------- 解析：找出每個標題和它的狀態 ---------- */

// lines: 取第 i 行文字（1 起算）的函式；count: 總行數
function parseSections(getLine, count, maxLevel) {
  const sections = [];
  const strays = []; // 不在標題正下方的狀態行
  let fence = null;
  let i = 1;

  // 跳過 frontmatter
  if (count >= 1 && getLine(1).text.trim() === '---') {
    for (let j = 2; j <= count; j++) {
      if (getLine(j).text.trim() === '---') { i = j + 1; break; }
    }
  }

  for (; i <= count; i++) {
    const line = getLine(i);
    const f = line.text.match(FENCE_RE);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      continue;
    }
    if (f) { fence = f[1]; continue; }

    const h = line.text.match(HEADING_RE);
    if (h && h[1].length <= maxLevel && h[1].length >= 2) {
      const sec = {
        level: h[1].length,
        title: h[2].replace(/[ \t]+#+[ \t]*$/, '').trim(),
        line: i,
        from: line.from,
        to: line.to,
        status: null,
        marker: null, // { line, from, to, adjacent }
      };
      if (i + 1 <= count) {
        const next = getLine(i + 1);
        const m = next.text.match(MARKER_RE);
        if (m) {
          sec.status = m[1];
          sec.marker = { line: i + 1, from: next.from, to: next.to, adjacent: true };
          i++;
        }
      }
      sections.push(sec);
      continue;
    }

    const m = line.text.match(MARKER_RE);
    if (m) {
      const owner = sections[sections.length - 1] || null;
      const stray = { line: i, from: line.from, to: line.to, status: m[1], owner };
      if (owner && !owner.marker) {
        owner.status = m[1];
        owner.marker = { line: i, from: line.from, to: line.to, adjacent: false };
      }
      strays.push(stray);
    }
  }
  return { sections, strays };
}

function maxLevelOf(settings) {
  return settings.levels === 'all' ? 6 : settings.levels === 'h2h3' ? 3 : 2;
}

function parseDoc(doc, settings) {
  return parseSections((n) => doc.line(n), doc.lines, maxLevelOf(settings));
}

function parseText(text, settings) {
  const raw = text.split('\n');
  const lines = [];
  let pos = 0;
  for (const t of raw) {
    lines.push({ text: t, from: pos, to: pos + t.length });
    pos += t.length + 1;
  }
  return parseSections((n) => lines[n - 1], lines.length, maxLevelOf(settings));
}

/* ---------- 改狀態（直接改文字） ---------- */

function changesForStatus(sec, name, settings) {
  if (settings && name === defaultStatus(settings)) name = null;
  if (name === null) {
    if (!sec.marker) return null;
    // 連同前面的換行一起刪掉
    return { from: sec.marker.from - 1, to: sec.marker.to, insert: '' };
  }
  if (sec.marker) return { from: sec.marker.from, to: sec.marker.to, insert: markerText(name) };
  return { from: sec.to, to: sec.to, insert: '\n' + markerText(name) };
}

function nextStatus(settings, current) {
  const flow = settings.statuses.filter((s) => s.cycle);
  if (!flow.length) return null;
  if (current == null) current = defaultStatus(settings);
  const idx = flow.findIndex((s) => s.name === current);
  if (idx === -1) return flow[0].name; // 沒狀態或「待補」→ 回到第一個
  return flow[(idx + 1) % flow.length].name;
}

function colorOf(settings, name) {
  const s = settings.statuses.find((x) => x.name === name);
  return s && /^#[0-9a-f]{3,8}$/i.test(s.color) ? s.color : '#8b919a';
}

// #rrggbb → rgba()，直接寫在元素上，不靠 CSS 變數（有些主題會擋）
function rgba(hex, alpha) {
  let h = hex.replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = parseInt(h.slice(0, 6), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

// 沒標狀態的段落一律當成第一個狀態（預設「架構」），不寫進檔案
function defaultStatus(settings) {
  const flow = settings.statuses.filter((s) => s.cycle);
  return (flow[0] || settings.statuses[0] || { name: null }).name;
}
function effectiveStatus(settings, sec) {
  return sec.status ?? defaultStatus(settings);
}

function paintPill(el, color) {
  el.style.color = color;
  el.style.backgroundColor = rgba(color, 0.14);
}
function paintDot(el, color) {
  el.style.backgroundColor = color;
}

function buildMenu(plugin, current, apply) {
  const menu = new Menu();
  for (const s of plugin.settings.statuses) {
    menu.addItem((item) => {
      item.setTitle(s.name).setChecked(s.name === current).onClick(() => apply(s.name));
      const dot = createSpan({ cls: 'wg-ss-menu-dot' });
      paintDot(dot, colorOf(plugin.settings, s.name));
      item.dom?.querySelector('.menu-item-title')?.prepend(dot);
    });
  }
  return menu;
}

/* ---------- 編輯器裡的標籤 ---------- */

const refreshEffect = StateEffect.define();

class PillWidget extends WidgetType {
  constructor(plugin, status, headingLine, color) {
    super();
    this.plugin = plugin;
    this.status = status; // null = 還沒設定（滑過標題才出現的「＋ 狀態」）
    this.headingLine = headingLine;
    this.color = color;
  }

  eq(other) {
    return other.status === this.status && other.headingLine === this.headingLine && other.color === this.color;
  }

  toDOM(view) {
    const el = document.createElement('span');
    el.className = 'wg-ss-pill';
    paintPill(el, this.color);
    paintDot(el.createSpan({ cls: 'wg-ss-dot' }), this.color);
    el.createSpan({ text: this.status });
    el.setAttribute('aria-label', '點一下換下一個狀態，右鍵選擇');

    const findSection = () => {
      const { sections } = parseDoc(view.state.doc, this.plugin.settings);
      return sections.find((s) => s.line === this.headingLine) || null;
    };
    const apply = (name) => {
      const sec = findSection();
      if (!sec) return;
      const change = changesForStatus(sec, name, this.plugin.settings);
      if (change) view.dispatch({ changes: change });
    };

    el.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    el.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      apply(nextStatus(this.plugin.settings, this.status));
    });
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      buildMenu(this.plugin, this.status, apply).showAtMouseEvent(e);
    });
    return el;
  }

  ignoreEvent() {
    return true;
  }
}

function buildDecorations(state, plugin) {
  let live = true;
  try {
    live = state.field(editorLivePreviewField);
  } catch (e) { /* 不是 Obsidian 筆記編輯器 */ }
  if (!live) return { widgets: Decoration.none, tints: [] };

  const settings = plugin.settings;
  const { sections, strays } = parseDoc(state.doc, settings);
  const items = [];

  for (const sec of sections) {
    const eff = effectiveStatus(settings, sec);
    if (eff == null) continue;
    if (sec.marker && sec.marker.adjacent) {
      // 標題＋下一行的狀態行合成一行：狀態行藏起來，標籤接在標題後面
      items.push({
        from: sec.to,
        to: sec.marker.to,
        deco: Decoration.replace({ widget: new PillWidget(plugin, eff, sec.line, colorOf(settings, eff)) }),
      });
    } else if (!sec.marker) {
      items.push({
        from: sec.to,
        to: sec.to,
        deco: Decoration.widget({ widget: new PillWidget(plugin, eff, sec.line, colorOf(settings, eff)), side: 1 }),
      });
    }
  }
  // 不在標題正下方的狀態行：原地顯示成標籤
  for (const st of strays) {
    if (!st.owner) continue;
    items.push({
      from: st.from,
      to: st.to,
      deco: Decoration.replace({ widget: new PillWidget(plugin, st.status, st.owner.line, colorOf(settings, st.status)) }),
    });
  }

  items.sort((a, b) => a.from - b.from || a.to - b.to);
  const builder = new RangeSetBuilder();
  for (const it of items) builder.add(it.from, it.to, it.deco);
  return { widgets: builder.finish(), tints: buildTints(state.doc, sections, settings) };
}

// 有底色的狀態（預設只有「完成」）：整段範圍，之後畫成一塊圓角色塊
function buildTints(doc, sections, settings) {
  const out = [];
  sections.forEach((sec, idx) => {
    const eff = effectiveStatus(settings, sec);
    const st = settings.statuses.find((x) => x.name === eff);
    if (!st || !st.tint) return;
    let endLine = doc.lines;
    for (let j = idx + 1; j < sections.length; j++) {
      if (sections[j].level <= sec.level) { endLine = sections[j].line - 1; break; }
    }
    while (endLine > sec.line && !doc.line(endLine).text.trim()) endLine--; // 段尾空行不算
    out.push({ from: sec.from, lastFrom: doc.line(endLine).from, to: doc.line(endLine).to, color: colorOf(settings, eff) });
  });
  return out;
}

class TintMarker {
  constructor(left, top, width, height, color) {
    Object.assign(this, { left, top, width, height, color });
  }
  eq(o) {
    return o.left === this.left && o.top === this.top && o.width === this.width && o.height === this.height && o.color === this.color;
  }
  draw() {
    const el = document.createElement('div');
    el.className = 'wg-ss-tint';
    this.update(el);
    return el;
  }
  update(el) {
    el.style.left = this.left + 'px';
    el.style.top = this.top + 'px';
    el.style.width = this.width + 'px';
    el.style.height = this.height + 'px';
    el.style.backgroundColor = rgba(this.color, 0.07);
    return true;
  }
}

const PAD_X = 20;
const PAD_Y = 10;

function tintMarkers(view, field) {
  let data;
  try { data = view.state.field(field).tints; } catch (e) { return []; }
  if (!data || !data.length) return [];
  const lineEl = view.contentDOM.querySelector('.cm-line');
  if (!lineEl) return [];
  const lineRect = lineEl.getBoundingClientRect();
  const sRect = view.scrollDOM.getBoundingClientRect();
  const baseLeft = sRect.left - view.scrollDOM.scrollLeft;
  const baseTop = sRect.top - view.scrollDOM.scrollTop;
  const { from: vpFrom, to: vpTo } = view.viewport;
  const markers = [];
  for (const t of data) {
    if (t.to < vpFrom || t.from > vpTo) continue;
    const head = view.coordsAtPos(t.from, 1);
    const topY = head ? head.top : view.documentTop + view.lineBlockAt(t.from).top;
    const bottomY = view.documentTop + view.lineBlockAt(t.lastFrom).bottom;
    markers.push(new TintMarker(
      lineRect.left - baseLeft - PAD_X,
      topY - baseTop - PAD_Y,
      lineRect.width + PAD_X * 2,
      bottomY - topY + PAD_Y * 2,
      t.color,
    ));
  }
  return markers;
}

function makeField(plugin) {
  return StateField.define({
    create: (state) => buildDecorations(state, plugin),
    update(value, tr) {
      let livePreviewChanged = false;
      try {
        livePreviewChanged = tr.startState.field(editorLivePreviewField) !== tr.state.field(editorLivePreviewField);
      } catch (e) { /* ignore */ }
      if (tr.docChanged || livePreviewChanged || tr.effects.some((e) => e.is(refreshEffect))) {
        return buildDecorations(tr.state, plugin);
      }
      return value;
    },
    provide: (f) => {
      const exts = [
        EditorView.decorations.from(f, (v) => v.widgets),
        EditorView.atomicRanges.of((view) => view.state.field(f).widgets),
      ];
      if (layer) {
        exts.push(layer({
          above: false,
          class: 'wg-ss-tint-layer',
          markers: (view) => tintMarkers(view, f),
          update: (u) => u.docChanged || u.viewportChanged || u.geometryChanged ||
            u.transactions.some((tr) => tr.effects.some((e) => e.is(refreshEffect))),
        }));
      }
      return exts;
    },
  });
}

// 標題和狀態行在畫面上合成一行，游標停在標題結尾時：
// 打字 → 打進標題；Enter → 換到狀態行下面；Backspace → 刪標題最後一個字
function makeEditGuard(plugin) {
  return EditorState.transactionFilter.of((tr) => {
    if (!tr.docChanged || tr.startState.selection.ranges.length !== 1) return tr;
    const isInput = tr.isUserEvent('input');
    const isDelete = tr.isUserEvent('delete');
    if (!isInput && !isDelete) return tr;

    let live = true;
    try { live = tr.startState.field(editorLivePreviewField); } catch (e) { /* ignore */ }
    if (!live) return tr;

    const changes = [];
    tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => changes.push({ fromA, toA, text: inserted.toString() }));
    if (changes.length !== 1) return tr;
    const c = changes[0];

    const { sections } = parseDoc(tr.startState.doc, plugin.settings);
    const sec = sections.find((s) => s.marker && s.marker.adjacent &&
      c.fromA <= s.marker.to && c.toA >= s.to && (c.fromA >= s.to || c.toA > s.to));
    if (!sec) return tr;
    const userEvent = isInput ? 'input' : 'delete';

    if (isInput && c.fromA === c.toA) {
      if (c.text.startsWith('\n')) {
        if (c.fromA === sec.marker.to) return tr;
        return { changes: { from: sec.marker.to, insert: c.text }, selection: { anchor: sec.marker.to + c.text.length }, userEvent };
      }
      if (c.fromA === sec.to) return tr;
      return { changes: { from: sec.to, insert: c.text }, selection: { anchor: sec.to + c.text.length }, userEvent };
    }

    if (isDelete && !c.text) {
      // 往回刪碰到狀態標籤 → 改刪標題最後一個字
      if (tr.isUserEvent('delete.backward') && c.fromA >= sec.to - 1 && c.toA >= sec.to) {
        const headingTextStart = sec.from + (tr.startState.doc.line(sec.line).text.match(/^#{1,6}[ \t]+/) || [''])[0].length;
        if (sec.to <= headingTextStart) return [];
        return { changes: { from: sec.to - 1, to: sec.to }, selection: { anchor: sec.to - 1 }, userEvent };
      }
      // 其他刪除只要沒把整個標題一起刪，就不要動到狀態行
      if (c.fromA >= sec.to && c.toA <= sec.marker.to) return [];
    }
    return tr;
  });
}

/* ---------- 側邊欄：整篇進度 ---------- */

class StatusPanel extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.lastView = null;
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return '段落狀態'; }
  getIcon() { return 'list-checks'; }

  async onOpen() {
    this.contentEl.addClass('wg-ss-panel');
    this.render();
  }

  currentView() {
    const v = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (v) this.lastView = v;
    if (this.lastView && !this.lastView.file) this.lastView = null;
    return this.lastView;
  }

  render() {
    const el = this.contentEl;
    el.empty();
    const view = this.currentView();
    if (!view) {
      el.createDiv({ cls: 'wg-ss-empty', text: '打開一篇筆記就會顯示每段的狀態。' });
      return;
    }
    const settings = this.plugin.settings;
    const editor = view.editor;
    const { sections } = parseText(editor.getValue(), settings);

    el.createDiv({ cls: 'wg-ss-file', text: view.file.basename });

    if (!sections.length) {
      el.createDiv({ cls: 'wg-ss-empty', text: '這篇還沒有 H2 標題。' });
      return;
    }

    // 進度條＋各狀態數量
    const counts = new Map();
    for (const s of sections) {
      const key = effectiveStatus(settings, s) ?? '';
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    const order = [...settings.statuses.map((s) => s.name), ''];
    const bar = el.createDiv({ cls: 'wg-ss-bar' });
    for (const name of order) {
      const n = counts.get(name);
      if (!n) continue;
      const seg = bar.createDiv({ cls: 'wg-ss-seg' });
      seg.style.flexGrow = String(n);
      seg.style.backgroundColor = name ? colorOf(settings, name) : 'var(--background-modifier-border)';
    }
    const legend = el.createDiv({ cls: 'wg-ss-legend' });
    for (const name of order) {
      const n = counts.get(name);
      if (!n) continue;
      const item = legend.createDiv({ cls: 'wg-ss-legend-item' });
      const dot = item.createSpan({ cls: 'wg-ss-dot' });
      if (name) paintDot(dot, colorOf(settings, name));
      item.createSpan({ text: `${name || '未設定'} ${n}` });
    }

    // 每段一列
    const list = el.createDiv({ cls: 'wg-ss-list' });
    for (const sec of sections) {
      const row = list.createDiv({ cls: 'wg-ss-row' });
      if (sec.level > 2) row.style.paddingLeft = `${(sec.level - 2) * 14 + 8}px`;
      const title = row.createDiv({ cls: 'wg-ss-title', text: sec.title || '（無標題）' });
      title.addEventListener('click', () => {
        const pos = { line: sec.line - 1, ch: 0 };
        editor.setCursor(pos);
        editor.scrollIntoView({ from: pos, to: pos }, true);
        this.app.workspace.setActiveLeaf(view.leaf, { focus: true });
      });

      const eff = effectiveStatus(settings, sec);
      const pill = row.createSpan({ cls: 'wg-ss-pill' });
      const c = colorOf(settings, eff);
      paintPill(pill, c);
      paintDot(pill.createSpan({ cls: 'wg-ss-dot' }), c);
      pill.createSpan({ text: eff ?? '' });
      const apply = (name) => {
        const fresh = parseText(editor.getValue(), settings).sections.find((s) => s.line === sec.line);
        if (!fresh) return;
        const change = changesForStatus(fresh, name, settings);
        if (!change) return;
        editor.replaceRange(change.insert, editor.offsetToPos(change.from), editor.offsetToPos(change.to));
      };
      pill.addEventListener('click', (e) => {
        apply(nextStatus(settings, eff));
      });
      pill.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        buildMenu(this.plugin, eff, apply).showAtMouseEvent(e);
      });
    }
  }
}

/* ---------- 右下角總覽卡 ----------
 * 參考 Apple 即時動態：平常一條精簡版，點開才展開；每個階段只回答那個階段的問題。
 * 參考 Linear 狀態圖示：階段用形狀（虛線圈 → ¼ → ½ → ¾ → 打勾）區分，不只靠顏色。
 */

const MARK_RE = /<mark\b/gi;
const STAGE_VERB = { '白話': '寫白話', '潤過': '潤稿', '完成': '最後確認' };

function summarize(text, settings, frontmatter) {
  const skip = (settings.cardSkip || '').split(/[,，、]/).map((t) => t.trim()).filter(Boolean);
  const sections = parseText(text, settings).sections.filter((s) => !skip.includes(s.title));
  if (!sections.length) return null;

  const flow = settings.statuses.filter((s) => s.cycle).map((s) => s.name);
  const effs = sections.map((s) => effectiveStatus(settings, s));
  const idxs = effs.map((e) => flow.indexOf(e)); // 待補 = -1
  const inFlow = idxs.filter((i) => i !== -1);
  const lowest = inFlow.length ? Math.min(...inFlow) : flow.length - 1;

  const blocked = sections.filter((s, i) => idxs[i] === -1);
  const marks = [];
  MARK_RE.lastIndex = 0;
  let m;
  while ((m = MARK_RE.exec(text))) marks.push(m.index);

  const base = { sections, effs, flow, blocked, marks, total: sections.length };

  // 全部完成 → 收尾檢查
  if (lowest >= flow.length - 1 && !blocked.length) {
    const checks = [{ label: '段落全部完成', ok: true }];
    checks.push({ label: marks.length ? `紅標清空（剩 ${marks.length}）` : '紅標清空', ok: !marks.length, offset: marks[0] });
    if (frontmatter && 'google_doc' in frontmatter) checks.push({ label: '上傳 Google 文件', ok: !!frontmatter.google_doc });
    const ready = checks.every((c) => c.ok);
    return { ...base, kind: ready ? 'ready' : 'wrap', checks };
  }

  // 目標＝把最落後那批推到下一個狀態
  const targetIdx = Math.min(lowest + 1, flow.length - 1);
  const reached = idxs.filter((i) => i >= targetIdx).length;
  if (targetIdx === 1 && reached === 0) return { ...base, kind: 'outline', targetIdx: 0 };
  return {
    ...base,
    kind: 'work',
    targetIdx,
    target: flow[targetIdx],
    reached,
    todo: sections.filter((s, i) => idxs[i] !== -1 && idxs[i] < targetIdx),
  };
}

function jumpTo(app, view, line0) {
  if (view.getMode && view.getMode() === 'preview') {
    view.currentMode?.applyScroll?.(line0);
    return;
  }
  const pos = { line: line0, ch: 0 };
  view.editor.setCursor(pos);
  view.editor.scrollIntoView({ from: pos, to: pos }, true);
  app.workspace.setActiveLeaf(view.leaf, { focus: true });
}

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs, parent) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const k in attrs) el.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(el);
  return el;
}

// 階段圖示：fraction 0 = 虛線圈、0~1 = 扇形、'check' = 實心圈打勾、'alert' = 驚嘆號
function stageIcon(parent, kind, color) {
  const svg = svgEl('svg', { viewBox: '0 0 16 16', width: 14, height: 14, class: 'wg-ss-icon' });
  parent.appendChild(svg);
  if (kind === 'check' || kind === 'alert') {
    svgEl('circle', { cx: 8, cy: 8, r: 7, fill: color }, svg);
    if (kind === 'check') svgEl('path', { d: 'M4.8 8.3l2.1 2.1 4.3-4.6', fill: 'none', stroke: '#fff', 'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, svg);
    else {
      svgEl('rect', { x: 7.1, y: 3.8, width: 1.8, height: 5.2, rx: 0.9, fill: '#fff' }, svg);
      svgEl('circle', { cx: 8, cy: 11.4, r: 1.05, fill: '#fff' }, svg);
    }
    return svg;
  }
  const f = kind;
  svgEl('circle', { cx: 8, cy: 8, r: 6.5, fill: 'none', stroke: color, 'stroke-width': 1.5, 'stroke-dasharray': f === 0 ? '2.2 2' : 'none' }, svg);
  if (f > 0) {
    const a = f * 2 * Math.PI;
    const r = 4;
    const x = 8 + r * Math.sin(a);
    const y = 8 - r * Math.cos(a);
    const d = f >= 1 ? `M8 4a4 4 0 1 1 0 8a4 4 0 1 1 0-8z` : `M8 8V4A4 4 0 ${f > 0.5 ? 1 : 0} 1 ${x.toFixed(2)} ${y.toFixed(2)}z`;
    svgEl('path', { d, fill: color }, svg);
  }
  return svg;
}

function cursorSection(view, sections) {
  if (!view.editor || (view.getMode && view.getMode() === 'preview')) return null;
  const line = view.editor.getCursor().line + 1;
  let cur = null;
  for (const s of sections) if (s.line <= line) cur = s;
  return cur;
}

function linkRow(parent, plugin, view, text, line0, cls) {
  const row = parent.createDiv({ cls: 'wg-ss-card-row is-link' + (cls ? ' ' + cls : '') });
  row.createSpan({ cls: 'wg-ss-card-row-text', text });
  row.createSpan({ cls: 'wg-ss-card-chev', text: '›' });
  row.addEventListener('click', (e) => { e.stopPropagation(); jumpTo(plugin.app, view, line0); });
  return row;
}

function sectionList(parent, plugin, view, secs, max) {
  secs.slice(0, max).forEach((s) => linkRow(parent, plugin, view, s.title || '（無標題）', s.line - 1));
  if (secs.length > max) parent.createDiv({ cls: 'wg-ss-card-more', text: `還有 ${secs.length - max} 段` });
}

function renderCard(plugin, view) {
  const host = view.containerEl;
  let card = host.querySelector(':scope > .wg-ss-card');
  const settings = plugin.settings;
  const sum = settings.showCard && view.file
    ? summarize(view.getViewData(), settings, plugin.app.metadataCache.getFileCache(view.file)?.frontmatter)
    : null;

  if (!sum) { card?.remove(); return; }
  if (!card) {
    host.addClass('wg-ss-card-host');
    card = host.createDiv({ cls: 'wg-ss-card' });
  }
  card.empty();
  const open = !!settings.cardExpanded;
  card.toggleClass('is-open', open);

  const flow = sum.flow;
  const green = colorOf(settings, flow[flow.length - 1]);
  const red = colorOf(settings, '待補');

  // ---- 精簡列（永遠在）----
  const bar = card.createDiv({ cls: 'wg-ss-card-compact' });
  bar.setAttribute('aria-label', open ? '收合' : '展開');
  bar.addEventListener('click', async () => {
    settings.cardExpanded = !settings.cardExpanded;
    await plugin.saveData(settings);
    plugin.refreshCards();
  });

  const main = bar.createSpan({ cls: 'wg-ss-card-main' });
  if (sum.kind === 'outline') {
    stageIcon(main, 0, colorOf(settings, flow[0]));
    main.createSpan({ cls: 'wg-ss-card-stage', text: flow[0] });
    main.createSpan({ cls: 'wg-ss-card-num', text: `${sum.total} 段` });
  } else if (sum.kind === 'work') {
    const c = colorOf(settings, sum.target);
    stageIcon(main, sum.targetIdx / flow.length, c);
    main.createSpan({ cls: 'wg-ss-card-stage', text: sum.target });
    main.createSpan({ cls: 'wg-ss-card-num', text: `${sum.reached}/${sum.total}` });
  } else if (sum.kind === 'wrap') {
    stageIcon(main, 1, green);
    main.createSpan({ cls: 'wg-ss-card-stage', text: '收尾' });
    main.createSpan({ cls: 'wg-ss-card-num', text: `${sum.checks.filter((c) => c.ok).length}/${sum.checks.length}` });
  } else {
    stageIcon(main, 'check', green);
    main.createSpan({ cls: 'wg-ss-card-stage', text: '可以交稿' });
  }
  if (sum.blocked.length) {
    const b = bar.createSpan({ cls: 'wg-ss-card-alert' });
    stageIcon(b, 'alert', red);
    const t = b.createSpan({ text: `待補 ${sum.blocked.length}` });
    t.style.color = red;
  }

  if (!open) return;

  // ---- 展開：每個階段只回答一個問題 ----
  const body = card.createDiv({ cls: 'wg-ss-card-body' });

  if (sum.blocked.length) {
    const g = body.createDiv({ cls: 'wg-ss-card-group' });
    const h = g.createDiv({ cls: 'wg-ss-card-h', text: '待補' });
    h.style.color = red;
    sectionList(g, plugin, view, sum.blocked, 3);
  }

  if (sum.kind === 'outline') {
    const g = body.createDiv({ cls: 'wg-ss-card-group' });
    g.createDiv({ cls: 'wg-ss-card-h', text: '骨架' });
    sectionList(g, plugin, view, sum.sections, 8);
  } else if (sum.kind === 'work') {
    const g = body.createDiv({ cls: 'wg-ss-card-group' });
    g.createDiv({ cls: 'wg-ss-card-h', text: STAGE_VERB[sum.target] || `推進到「${sum.target}」` });
    const c = colorOf(settings, sum.target);
    const track = g.createDiv({ cls: 'wg-ss-card-track' });
    sum.sections.forEach((s, i) => {
      const seg = track.createDiv({ cls: 'wg-ss-card-seg' });
      const done = flow.indexOf(sum.effs[i]) >= sum.targetIdx;
      if (done) seg.style.backgroundColor = c;
      else if (sum.effs[i] === '待補') seg.style.backgroundColor = rgba(red, 0.55);
      seg.setAttribute('aria-label', `${s.title}｜${sum.effs[i]}`);
      seg.addEventListener('click', (e) => { e.stopPropagation(); jumpTo(plugin.app, view, s.line - 1); });
    });
    if (sum.target === flow[1]) {
      const cur = cursorSection(view, sum.sections);
      if (cur) {
        const now = g.createDiv({ cls: 'wg-ss-card-now' });
        now.createSpan({ cls: 'wg-ss-card-dim', text: '你現在在' });
        now.createSpan({ cls: 'wg-ss-card-now-title', text: cur.title || '（無標題）' });
      }
    }
    const t = body.createDiv({ cls: 'wg-ss-card-group' });
    t.createDiv({ cls: 'wg-ss-card-h', text: `還沒到「${sum.target}」` });
    sectionList(t, plugin, view, sum.todo, 4);
    if (sum.target !== flow[1] && sum.marks.length) {
      linkRow(body.createDiv({ cls: 'wg-ss-card-group' }), plugin, view, `紅標 ${sum.marks.length} 個`,
        view.editor.offsetToPos(sum.marks[0]).line);
    }
  } else {
    const g = body.createDiv({ cls: 'wg-ss-card-group' });
    for (const ck of sum.checks) {
      const row = ck.offset != null && !ck.ok
        ? linkRow(g, plugin, view, ck.label, view.editor.offsetToPos(ck.offset).line)
        : g.createDiv({ cls: 'wg-ss-card-row' });
      if (!row.querySelector('.wg-ss-card-row-text')) row.createSpan({ cls: 'wg-ss-card-row-text', text: ck.label });
      row.addClass(ck.ok ? 'is-ok' : 'is-todo');
      const icon = createSpan({ cls: 'wg-ss-card-check' });
      row.prepend(icon);
      if (ck.ok) stageIcon(icon, 'check', green);
      else stageIcon(icon, 0, 'var(--text-faint)');
    }
  }
}

/* ---------- 設定頁 ---------- */

class StatusSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const el = this.containerEl;
    el.empty();
    const p = this.plugin;

    new Setting(el)
      .setName('哪些標題要有狀態')
      .addDropdown((d) => d
        .addOption('h2', '只有 H2')
        .addOption('h2h3', 'H2 和 H3')
        .addOption('all', '所有標題（H2–H6）')
        .setValue(p.settings.levels)
        .onChange(async (v) => { p.settings.levels = v; await p.saveSettings(); }));

    new Setting(el)
      .setName('右下角總覽卡')
      .setDesc('平常只顯示一條「◔ 白話 5/8」，點一下展開這個階段的細節。')
      .addToggle((t) => t.setValue(p.settings.showCard).onChange(async (v) => { p.settings.showCard = v; await p.saveSettings(); }));

    new Setting(el)
      .setName('總覽不算進度的標題')
      .setDesc('例如上稿時才產生的「快速摘要」。多個用逗號分開，要跟標題完全一樣。')
      .addText((t) => t.setValue(p.settings.cardSkip).onChange(async (v) => { p.settings.cardSkip = v; await p.saveSettings(); }));

    new Setting(el)
      .setName('狀態')
      .setDesc('第一個開關：點一下標籤時會輪到它（關掉的像「待補」只能右鍵選）。第二個開關：整段加淡淡的底色。改名稱不會改到已經標好的文章。')
      .setHeading();

    p.settings.statuses.forEach((s, i) => {
      const row = new Setting(el)
        .addText((t) => t.setValue(s.name).onChange(async (v) => {
          s.name = v.trim() || s.name;
          await p.saveSettings();
        }))
        .addColorPicker((c) => c.setValue(s.color).onChange(async (v) => { s.color = v; await p.saveSettings(); }))
        .addToggle((t) => t.setTooltip('點一下會輪到').setValue(s.cycle).onChange(async (v) => { s.cycle = v; await p.saveSettings(); }))
        .addToggle((t) => t.setTooltip('整段加底色').setValue(!!s.tint).onChange(async (v) => { s.tint = v; await p.saveSettings(); }))
        .addExtraButton((b) => b.setIcon('arrow-up').setTooltip('往上移').setDisabled(i === 0).onClick(async () => {
          const arr = p.settings.statuses;
          [arr[i - 1], arr[i]] = [arr[i], arr[i - 1]];
          await p.saveSettings();
          this.display();
        }))
        .addExtraButton((b) => b.setIcon('trash').setTooltip('刪除').onClick(async () => {
          p.settings.statuses.splice(i, 1);
          await p.saveSettings();
          this.display();
        }));
      row.setName(`${i + 1}.`);
    });

    new Setting(el).addButton((b) => b.setButtonText('新增狀態').onClick(async () => {
      p.settings.statuses.push({ name: '新狀態', color: '#8b5cf6', cycle: true, tint: false });
      await p.saveSettings();
      this.display();
    }));
  }
}

/* ---------- 外掛本體 ---------- */

module.exports = class SectionStatusPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    const cursorRefresh = debounce(() => { if (this.settings.cardExpanded) this.refreshCards(); }, 250, true);
    this.registerEditorExtension([makeField(this), makeEditGuard(this), EditorView.updateListener.of((u) => { if (u.selectionSet && !u.docChanged) cursorRefresh(); })]);
    this.registerView(VIEW_TYPE, (leaf) => new StatusPanel(leaf, this));
    this.addSettingTab(new StatusSettingTab(this.app, this));

    this.addRibbonIcon('list-checks', '段落狀態', () => this.openPanel());

    this.addCommand({
      id: 'open-panel',
      name: '開啟段落狀態面板',
      callback: () => this.openPanel(),
    });

    this.addCommand({
      id: 'cycle-current',
      name: '游標所在段落：換下一個狀態',
      editorCallback: (editor) => this.changeAtCursor(editor, (cur) => nextStatus(this.settings, cur)),
    });

    for (const s of this.settings.statuses) {
      // 只在載入時建立；改名後重開 Obsidian 才會更新指令名稱
      this.addCommand({
        id: `set-${encodeURIComponent(s.name)}`,
        name: `游標所在段落：設為「${s.name}」`,
        editorCallback: (editor) => this.changeAtCursor(editor, () => s.name),
      });
    }

    this.addCommand({
      id: 'remove-all',
      name: '移除這篇所有段落狀態',
      editorCallback: (editor) => {
        const { sections } = parseText(editor.getValue(), this.settings);
        const changes = sections.map((s) => changesForStatus(s, null)).filter(Boolean)
          .sort((a, b) => b.from - a.from);
        if (!changes.length) return new Notice('這篇沒有段落狀態');
        for (const c of changes) editor.replaceRange('', editor.offsetToPos(c.from), editor.offsetToPos(c.to));
        new Notice(`已移除 ${changes.length} 個段落狀態`);
      },
    });

    this.addCommand({
      id: 'toggle-card',
      name: '顯示／隱藏右下角總覽卡',
      callback: async () => {
        this.settings.showCard = !this.settings.showCard;
        await this.saveSettings();
      },
    });

    const refreshPanel = debounce(() => { this.refreshPanels(); this.refreshCards(); }, 300, true);
    this.registerEvent(this.app.workspace.on('editor-change', refreshPanel));
    this.registerEvent(this.app.workspace.on('active-leaf-change', refreshPanel));
    this.registerEvent(this.app.workspace.on('file-open', refreshPanel));
    this.registerEvent(this.app.workspace.on('layout-change', refreshPanel));
    this.registerEvent(this.app.metadataCache.on('changed', refreshPanel)); // google_doc 填好後更新
    this.app.workspace.onLayoutReady(() => this.refreshCards());
  }

  onunload() {
    document.querySelectorAll('.wg-ss-card').forEach((el) => el.remove());
    document.querySelectorAll('.wg-ss-card-host').forEach((el) => el.removeClass('wg-ss-card-host'));
  }

  refreshCards() {
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (leaf.view instanceof MarkdownView) renderCard(this, leaf.view);
    });
  }

  changeAtCursor(editor, pick) {
    const { sections } = parseText(editor.getValue(), this.settings);
    const cursorLine = editor.getCursor().line + 1;
    let sec = null;
    for (const s of sections) if (s.line <= cursorLine) sec = s;
    if (!sec) return new Notice('游標上方沒有標題');
    const change = changesForStatus(sec, pick(effectiveStatus(this.settings, sec)), this.settings);
    if (change) editor.replaceRange(change.insert, editor.offsetToPos(change.from), editor.offsetToPos(change.to));
  }

  async openPanel() {
    let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false);
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    this.app.workspace.revealLeaf(leaf);
  }

  refreshPanels() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof StatusPanel) leaf.view.render();
    }
  }

  refreshEditors() {
    this.app.workspace.iterateAllLeaves((leaf) => {
      const cm = leaf.view instanceof MarkdownView && leaf.view.editor && leaf.view.editor.cm;
      if (cm && cm.dispatch) cm.dispatch({ effects: refreshEffect.of(null) });
    });
  }

  async loadSettings() {
    const data = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
    this.settings.statuses = (data.statuses || DEFAULT_SETTINGS.statuses).map((s) => ({
      ...s,
      tint: s.tint ?? (s.name === '完成'),
    }));
    delete this.settings.tint;
  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.refreshEditors();
    this.refreshPanels();
    this.refreshCards();
  }
};
