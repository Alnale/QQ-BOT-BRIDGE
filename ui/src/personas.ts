// Unified persona cards: bind any card to any AI backend (at most one card per backend), or unbind cleanly.
import { app, on } from './app.ts';
import { api, inHost, onEvent, post } from './bridge.ts';
import { confirmDialog, fmtWhen, h, toast } from './util.ts';
import { EASE_IN, EASE_OUT, reduced, SPRING_SOFT, stagger } from './motion.ts';

const targets = {
  claude: { label: 'Claude', effect: '新启动的 Claude 会话会载入这套人设，已运行的 Claude 常驻进程需要重启。' },
  gemini: { label: 'Gemini', effect: '从下一条 Gemini QQ 消息生效，已连接的 Gemini MCP 客户端重连后生效。' },
  deepseek: { label: 'DeepSeek', effect: '从下一条 DeepSeek QQ 消息生效。' },
  'third-party': { label: '第三方', effect: '通过 QQ Bot MCP 发送给第三方客户端，重连后生效。' },
} as const;
type Target = keyof typeof targets;
const targetOrder: Target[] = ['claude', 'gemini', 'deepseek', 'third-party'];

type Bindings = Record<Target, string>;
type Row = { id: string; name: string; revision?: number; updated_at?: number; active?: boolean; targets?: Target[] };
type Item = Row & { text: string; bindings?: Bindings; restartRequired?: boolean };
type Listing = { items: Row[]; active: string; bindings: Bindings };
type MutateResult = {
  ok?: boolean;
  id?: string;
  target?: Target | 'all';
  targets?: Target[];
  unboundTargets?: Target[];
  bindings?: Bindings;
  restartRequired?: boolean;
};
type Fields = {
  id?: string;
  name?: string;
  text?: string;
  if_revision?: number;
  query?: string;
  target?: Target | 'all';
  targets?: Target[];
};

const emptyBindings = (): Bindings => ({ claude: '', gemini: '', deepseek: '', 'third-party': '' });
const personas = <T>(action: string, fields: Fields = {}) =>
  api<T & { error?: string; restartRequired?: boolean }>('/api/personas', { action, ...fields });
const revision = (item: Row) => item.revision ?? 0;
const meta = (item: Row, ...extra: string[]) => [`第 ${revision(item)} 版`, fmtWhen(item.updated_at), ...extra].map((part) => h('span', null, part));

// ---- binding, made visible ----
//   - Binding: the card's name lifts off its bind button as a chip and flies in an arc up to the
//     backend's slot. The slot takes it with a ring of light while the name that was there lifts away.
//   - Unbinding: the name leaves the slot, falling back to the card (when the card is open), and the
//     slot settles to its default.
//   - The badges on the card list pop in and shrink out to match.
// Nothing is rebuilt: the slots, rows and bind panel update in place, so a change that arrives from
// elsewhere (the MCP tools, another window) animates the same way and the details pane never flashes.
// Everything here yields to prefers-reduced-motion.
const still = () => reduced.matches;
const FLIGHT_MS = 600;

// Flies a chip carrying `label` from one element to another along an arc. Returns when it lands (ms
// from now), or 0 when nothing flew.
function fly(from: Element | null | undefined, to: Element | null | undefined, label: string, kind: 'in' | 'out', delay = 0): number {
  if (still() || !label || !from?.isConnected || !to?.isConnected) return 0;
  const a = from.getBoundingClientRect();
  const b = to.getBoundingClientRect();
  if (!a.width || !b.width) return 0;
  const chip = h('div', { class: `persona-flight ${kind}`, 'aria-hidden': 'true' }, label);
  document.body.append(chip);
  const w = chip.offsetWidth;
  const ht = chip.offsetHeight;
  const sx = a.left + a.width / 2 - w / 2;
  const sy = a.top + a.height / 2 - ht / 2;
  const ex = kind === 'in' ? b.left + Math.min(w, b.width) / 2 - w / 2 : b.left + b.width / 2 - w / 2;
  const ey = b.top + b.height / 2 - ht / 2;
  // a quadratic arc whose top sits above both ends, higher for longer trips
  const cx = (sx + ex) / 2 + (ex - sx) * 0.1;
  const cy = Math.min(sy, ey) - Math.min(120, 30 + Math.hypot(ex - sx, ey - sy) * 0.22);
  const frames: Keyframe[] = [];
  const steps = 14;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = (1 - t) * (1 - t) * sx + 2 * (1 - t) * t * cx + t * t * ex;
    const y = (1 - t) * (1 - t) * sy + 2 * (1 - t) * t * cy + t * t * ey;
    const scale = kind === 'in' ? 0.82 + Math.sin(t * Math.PI) * 0.22 + t * 0.14 : 1 + Math.sin(t * Math.PI) * 0.12 - t * 0.35;
    const opacity = t < 0.12 ? t / 0.12 : t > 0.86 ? (1 - t) / 0.14 : 1;
    frames.push({ transform: `translate(${x}px, ${y}px) scale(${scale})`, opacity, offset: t });
  }
  const anim = chip.animate(frames, { duration: FLIGHT_MS, delay, easing: 'cubic-bezier(.5,0,.25,1)', fill: 'both' });
  void anim.finished.catch(() => undefined).finally(() => chip.remove());
  return delay + FLIGHT_MS * 0.84;
}

// A ring of light around an element (CSS persona-ring / persona-ring-off), after `delay` ms.
function ring(el: HTMLElement | null | undefined, cls: 'persona-ring' | 'persona-ring-off', delay = 0): void {
  if (!el || still()) return;
  el.classList.remove('persona-ring', 'persona-ring-off');
  void el.offsetWidth;
  el.style.setProperty('--ring-delay', `${Math.round(delay)}ms`);
  el.classList.add(cls);
  const done = (e: AnimationEvent) => {
    if (e.target !== el) return;
    el.classList.remove(cls);
    el.removeEventListener('animationend', done);
  };
  el.addEventListener('animationend', done);
}

function popIn(el: Element, delay = 0): void {
  if (still()) return;
  el.animate(
    [
      { opacity: 0, transform: 'scale(0.4)' },
      { opacity: 1, transform: 'scale(1.12)', offset: 0.6 },
      { opacity: 1, transform: 'none' },
    ],
    { duration: 440, delay, easing: EASE_OUT, fill: 'backwards' },
  );
}

function popOut(el: HTMLElement, delay = 0): void {
  if (still()) {
    el.remove();
    return;
  }
  el.classList.add('leaving');
  const anim = el.animate(
    [
      { opacity: 1, transform: 'none' },
      { opacity: 0, transform: 'scale(0.5)' },
    ],
    { duration: 240, delay, easing: EASE_IN, fill: 'forwards' },
  );
  void anim.finished.catch(() => undefined).finally(() => el.remove());
}

// Puts `next` into a stack (one grid cell holding old and new on top of each other). The old content
// leaves one way while the new arrives from the other: dir 1 = the new rises from below (a binding
// landing), -1 = it comes down from above while the old one falls away (an unbinding).
function swap(stack: HTMLElement, next: HTMLElement, dir: 1 | -1, delay = 0): void {
  const old = [...stack.children].filter((c) => !c.classList.contains('leaving')) as HTMLElement[];
  stack.append(next);
  if (still()) {
    for (const o of old) o.remove();
    return;
  }
  for (const o of old) {
    o.classList.add('leaving');
    const out = o.animate(
      [
        { opacity: 1, transform: 'none', filter: 'blur(0)' },
        { opacity: 0, transform: `translateY(${-9 * dir}px)`, filter: 'blur(4px)' },
      ],
      { duration: 280, delay, easing: EASE_IN, fill: 'forwards' },
    );
    void out.finished.catch(() => undefined).finally(() => o.remove());
  }
  next.animate(
    [
      { opacity: 0, transform: `translateY(${10 * dir}px)`, filter: 'blur(4px)' },
      { opacity: 1, transform: 'none', filter: 'blur(0)' },
    ],
    { duration: 460, delay: delay + 110, easing: SPRING_SOFT, fill: 'backwards' },
  );
}

// The badges on a card's row, in target order: new ones pop in, dropped ones shrink away.
function syncBadges(box: HTMLElement, want: Target[], animate: boolean, delay: number): void {
  const live = new Map<string, HTMLElement>();
  for (const el of box.querySelectorAll<HTMLElement>('.persona-badge:not(.leaving)')) live.set(el.dataset.target ?? '', el);
  for (const [t, el] of live) {
    if (want.includes(t as Target)) continue;
    if (animate) popOut(el);
    else el.remove();
  }
  let prev: HTMLElement | null = null;
  for (const t of want) {
    let el = live.get(t);
    if (!el) {
      el = h('span', { class: 'persona-badge', 'data-target': t }, targets[t].label);
      if (prev) prev.after(el);
      else box.prepend(el);
      if (animate) popIn(el, delay);
    }
    prev = el;
  }
}

export function initPersonas(root: HTMLElement): void {
  let rows: Row[] = [];
  let allNames = new Map<string, string>();
  let bindings: Bindings = emptyBindings();
  let selected = '';
  let current: Item | undefined;
  let listVersion = 0;
  let detailVersion = 0;
  let searchTimer = 0;
  let changeTimer = 0;
  let listing = false;
  let listKey = '';
  let detailLoading = false;
  let detailError = '';

  const add = h('button', { class: 'primary', onclick: () => edit() }, '新建人设卡');
  const refreshButton = h('button', { onclick: () => void refresh(true) }, '刷新');
  const search = h('input', {
    type: 'search', placeholder: '搜索名称', 'aria-label': '搜索人设卡名称', maxlength: 512,
    oninput: () => {
      clearTimeout(searchTimer);
      searchTimer = window.setTimeout(reset, 220);
    },
  });
  const bindingsBar = h('div', { class: 'persona-bindings', 'aria-label': 'AI 后端当前绑定' });
  const note = h('p', { class: 'note' }, '每个 AI 后端最多绑定一张人设卡，未绑定或无人设卡时按后端默认设置运行。');
  const rowList = h('div', { class: 'library-rows' });
  const summary = h('div', { class: 'library-summary', role: 'status' });
  const detail = h('div', { class: 'library-detail', 'aria-label': '人设卡详情' });

  root.append(
    h('div', { class: 'library-heading' }, h('h1', null, '人设卡'), refreshButton, add),
    bindingsBar,
    h('div', { class: 'library-toolbar' }, note, search),
    h('div', { class: 'library-workspace' }, h('div', { class: 'library-results' }, summary, rowList), detail),
  );

  const editor = h('dialog', { class: 'library-editor', 'aria-labelledby': 'persona-editor-title' });
  document.body.append(editor);

  function cardName(id: string): string {
    if (!id) return '';
    return rows.find((r) => r.id === id)?.name ?? allNames.get(id) ?? '已绑定人设卡';
  }

  function boundTargetsOf(item: Row): Target[] {
    if (item.targets) return item.targets;
    return targetOrder.filter((t) => bindings[t] === item.id);
  }

  function reset(): void {
    clearTimeout(searchTimer);
    rows = [];
    selected = '';
    current = undefined;
    detailError = '';
    detailLoading = false;
    detailVersion++;
    listKey = '';
    renderBindings();
    renderRows();
    renderDetail();
    void refresh();
  }

  // the four slots at the top and the rows of the card list are built once and then kept in step
  type Slot = { el: HTMLElement; head: HTMLElement; stack: HTMLElement; unbindBtn: HTMLButtonElement | null; id: string | null; name: string };
  const slots = new Map<Target, Slot>();
  type RowRef = { el: HTMLButtonElement; name: HTMLElement; badges: HTMLElement; meta: HTMLElement; sig: string };
  const rowRefs = new Map<string, RowRef>();

  function slotBody(id: string, name: string): HTMLElement {
    if (!id) return h('span', { class: 'persona-slot-empty' }, '未绑定（默认）');
    return h('button', {
      type: 'button', class: 'persona-slot-card', title: name,
      onclick: () => {
        if (!rows.some((r) => r.id === id) && search.value.trim()) {
          search.value = '';
          selected = id;
          void refresh(true);
        } else {
          void select(id);
        }
      },
    }, name);
  }

  // Brings the slots in line with `bindings`. land[t] holds a slot's change back until a chip flying
  // to it arrives.
  function renderBindings(land: Partial<Record<Target, number>> = {}): void {
    if (!slots.size) {
      for (const t of targetOrder) {
        const head = h('div', { class: 'persona-slot-head' }, h('span', { class: 'persona-slot-label' }, targets[t].label));
        const stack = h('div', { class: 'persona-slot-stack' });
        slots.set(t, { el: h('div', { class: 'persona-slot', 'data-target': t }, head, stack), head, stack, unbindBtn: null, id: null, name: '' });
      }
      bindingsBar.replaceChildren(...[...slots.values()].map((s) => s.el));
    }
    for (const t of targetOrder) {
      const s = slots.get(t)!;
      const id = bindings[t];
      const name = cardName(id);
      if (s.id === id && s.name === name) continue;
      const moved = s.id !== null && s.id !== id;
      const delay = land[t] ?? 0;
      s.id = id;
      s.name = name;
      if (moved) swap(s.stack, slotBody(id, name), id ? 1 : -1, delay);
      else s.stack.replaceChildren(slotBody(id, name));
      const settle = () => {
        if (s.id !== id) return;
        s.el.classList.toggle('bound', !!id);
        if (moved) ring(s.el, id ? 'persona-ring' : 'persona-ring-off');
      };
      if (moved && delay && !still()) window.setTimeout(settle, delay);
      else settle();
      if (id && !s.unbindBtn) {
        s.unbindBtn = h('button', { type: 'button', class: 'persona-slot-unbind', onclick: () => void unbind(t) }, '解绑');
        s.head.append(s.unbindBtn);
        if (moved) popIn(s.unbindBtn, delay + 120);
      } else if (!id && s.unbindBtn) {
        const btn = s.unbindBtn;
        s.unbindBtn = null;
        if (moved) popOut(btn);
        else btn.remove();
      }
    }
  }

  // Brings the card list in line with `rows`, keeping each row's element so its badges can animate.
  function renderRows(badgeDelay = 0): void {
    const keep = new Set<string>();
    const order: HTMLButtonElement[] = [];
    for (const item of rows) {
      keep.add(item.id);
      let r = rowRefs.get(item.id);
      const fresh = !r;
      if (!r) {
        const name = h('span', { class: 'library-row-name' });
        const badges = h('span', { class: 'persona-badges' });
        const metaEl = h('span', { class: 'library-meta' });
        const id = item.id;
        r = {
          el: h('button', { class: 'library-row', 'data-id': id, type: 'button', onclick: () => void select(id) }, name, badges, metaEl),
          name, badges, meta: metaEl, sig: '',
        };
        rowRefs.set(id, r);
      }
      const sig = JSON.stringify([item.name, revision(item), item.updated_at ?? 0]);
      if (r.sig !== sig) {
        r.sig = sig;
        r.name.textContent = item.name;
        r.name.title = item.name;
        r.meta.replaceChildren(...meta(item));
      }
      r.el.setAttribute('aria-pressed', selected === item.id ? 'true' : 'false');
      syncBadges(r.badges, boundTargetsOf(item), !fresh, badgeDelay);
      order.push(r.el);
    }
    for (const [id, r] of rowRefs) {
      if (keep.has(id)) continue;
      r.el.remove();
      rowRefs.delete(id);
    }
    order.forEach((el, i) => {
      if (rowList.children[i] !== el) rowList.insertBefore(el, rowList.children[i] ?? null);
    });
    summary.textContent = rows.length ? '共 ' + rows.length + ' 张'
      : search.value.trim() ? '没有匹配的人设卡' : '还没有人设卡';
  }

  async function refresh(forceDetail = false, quiet = false): Promise<void> {
    if (!inHost) {
      summary.textContent = '请在 QQ Bot 桌面程序中管理人设卡';
      return;
    }
    const version = ++listVersion;
    listing = true;
    if (!rows.length && !quiet) summary.textContent = '正在读取人设卡…';
    const q = search.value.trim();
    const r = await personas<Listing>('list', q ? { query: q } : {});
    if (version !== listVersion) return;
    listing = false;
    if (r.status !== 200) {
      listKey = '';
      summary.textContent = r.body?.error ?? '无法读取人设卡';
      return;
    }
    rows = r.body.items;
    bindings = { ...emptyBindings(), ...(r.body.bindings ?? {}) };
    if (!q) {
      allNames = new Map(rows.map((row) => [row.id, row.name]));
    } else {
      for (const row of rows) allNames.set(row.id, row.name);
    }
    const entry = rows.find((row) => row.id === selected) ?? rows[0];
    const changedSelection = selected !== (entry?.id ?? '');
    const key = JSON.stringify([rows, bindings]);
    if (changedSelection) selected = entry?.id ?? '';
    if (changedSelection || key !== listKey) {
      renderBindings();
      renderRows();
    }
    listKey = key;
    if (!entry) {
      current = undefined;
      detailLoading = false;
      detailError = '';
      detailVersion++;
      if (!quiet || changedSelection) renderDetail();
    } else if (forceDetail || changedSelection || (!detailLoading && (!current || revision(entry) !== revision(current)))) {
      await select(entry.id);
    } else if (current) {
      current.targets = boundTargetsOf(entry);
      syncDetail(current);
    }
  }

  async function select(id: string): Promise<void> {
    selected = id;
    for (const row of rowList.querySelectorAll('button')) row.setAttribute('aria-pressed', String(row.dataset.id === id));
    const version = ++detailVersion;
    current = undefined;
    detailError = '';
    detailLoading = true;
    renderDetail();
    const r = await personas<Item>('get', { id });
    if (version !== detailVersion) return;
    detailLoading = false;
    if (r.status === 200) {
      current = r.body;
      if (r.body.bindings) {
        bindings = { ...emptyBindings(), ...r.body.bindings };
        renderBindings();
      }
    } else {
      detailError = r.body?.error ?? '无法读取人设卡';
    }
    renderDetail();
  }

  // the bind panel of the open card, kept so a change of bindings updates it in place
  type BindRef = { el: HTMLElement; state: HTMLElement; action: HTMLElement; mode: string };
  type DetailRefs = { id: string; items: Map<Target, BindRef>; head: HTMLElement; allBtn: HTMLButtonElement | null; metaEl: HTMLElement; metaKey: string };
  let detailRefs: DetailRefs | null = null;

  function renderDetail(): void {
    const item = current;
    detailRefs = null;
    if (!item) {
      detail.replaceChildren(h('div', { class: 'library-placeholder' },
        detailLoading ? '正在读取人设卡…' : detailError || (rows.length ? '选择一张人设卡查看内容' : '还没有人设卡，可点击右上角「新建人设卡」；无人设卡时各 AI 后端将正常使用默认设置')));
      return;
    }
    const actions = h('div', { class: 'library-actions' },
      h('button', { onclick: () => edit(item) }, '编辑'),
      h('button', { onclick: () => {
        post({ kind: 'copy', text: item.text });
        toast('已复制');
      } }, '复制'),
      h('button', { class: 'danger', onclick: () => void remove(item) }, '删除'),
    );

    const items = new Map<Target, BindRef>();
    const head = h('div', { class: 'persona-bind-head' },
      h('div', null,
        h('strong', null, '绑定 AI 后端'),
        h('span', { class: 'persona-bind-hint' }, '每个 AI 后端同时仅绑定一张人设卡'),
      ),
    );
    const grid = h('div', { class: 'persona-bind-grid' }, ...targetOrder.map((t) => {
      const state = h('span', { class: 'persona-bind-state' });
      const action = h('div', { class: 'persona-bind-action' });
      const el = h('div', { class: 'persona-bind-item', 'data-target': t },
        h('div', { class: 'persona-bind-info' }, h('span', { class: 'persona-bind-name' }, targets[t].label), state),
        action,
      );
      items.set(t, { el, state, action, mode: '' });
      return el;
    }));
    const metaEl = h('div', { class: 'library-meta' });
    detailRefs = { id: item.id, items, head, allBtn: null, metaEl, metaKey: '' };

    detail.replaceChildren(
      h('div', { class: 'library-item-head' },
        h('div', { class: 'library-item-title' }, h('h2', { class: 'selectable' }, item.name), metaEl),
        actions,
      ),
      h('div', { class: 'persona-bind-panel' }, head, grid),
      h('div', { class: 'library-preview' }, h('pre', { class: 'selectable' }, item.text)),
    );
    syncDetail(item, false);
    stagger(detail, '.library-item-head, .persona-bind-panel, .library-preview', 0);
  }

  // Brings the open card's bind panel in line with `bindings`. delays[t] holds a backend's change back
  // until a chip flying to it arrives.
  function syncDetail(item: Item, animate = true, delays: Partial<Record<Target, number>> = {}): void {
    const refs = detailRefs;
    if (!refs || refs.id !== item.id || !refs.metaEl.isConnected) {
      renderDetail();
      return;
    }
    const itemTargets = boundTargetsOf(item);
    const status = itemTargets.length ? `已绑定：${itemTargets.map((t) => targets[t].label).join('、')}` : '未绑定任何后端';
    const metaKey = JSON.stringify([revision(item), item.updated_at ?? 0, status]);
    if (refs.metaKey !== metaKey) {
      const was = refs.metaKey;
      refs.metaKey = metaKey;
      refs.metaEl.replaceChildren(...meta(item, status));
      const last = refs.metaEl.lastElementChild;
      if (animate && was && last && !still())
        last.animate([{ opacity: 0, filter: 'blur(5px)' }, { opacity: 1, filter: 'blur(0)' }], { duration: 360, easing: EASE_OUT });
    }

    for (const t of targetOrder) {
      const r = refs.items.get(t)!;
      const curId = bindings[t];
      const isHere = curId === item.id;
      const otherName = curId && !isHere ? cardName(curId) : '';
      const mode = isHere ? 'here' : otherName ? `other:${otherName}` : 'free';
      if (r.mode === mode) continue;
      const was = r.mode;
      r.mode = mode;
      const btn = isHere
        ? h('button', { type: 'button', onclick: () => void unbind(t, item) }, '解绑')
        : h('button', { type: 'button', class: otherName ? '' : 'primary', onclick: () => void bind(t, item, otherName) }, otherName ? '改绑至此' : '绑定');
      const delay = delays[t] ?? 0;
      const apply = () => {
        if (r.mode !== mode) return;
        const hadFocus = r.action.contains(document.activeElement);
        r.state.textContent = isHere ? '已绑定此卡' : otherName ? `当前：${otherName}` : '未绑定';
        r.action.replaceChildren(btn);
        r.el.classList.toggle('bound', isHere);
        if (hadFocus) btn.focus({ preventScroll: true });
        if (!animate || !was || still()) return;
        r.state.animate([{ opacity: 0, transform: 'translateY(4px)', filter: 'blur(4px)' }, { opacity: 1, transform: 'none', filter: 'blur(0)' }], { duration: 380, easing: EASE_OUT });
        btn.animate([{ opacity: 0, transform: 'scale(0.86)' }, { opacity: 1, transform: 'none' }], { duration: 360, easing: SPRING_SOFT });
        if (isHere || was === 'here') ring(r.el, isHere ? 'persona-ring' : 'persona-ring-off');
      };
      if (animate && delay && !still()) window.setTimeout(apply, delay);
      else apply();
    }

    if (itemTargets.length && !refs.allBtn) {
      refs.allBtn = h('button', { type: 'button', onclick: () => void unbindAllForCard(item) }, '全部解绑');
      refs.head.append(refs.allBtn);
      if (animate) popIn(refs.allBtn, 80);
    } else if (!itemTargets.length && refs.allBtn) {
      const btn = refs.allBtn;
      refs.allBtn = null;
      if (animate) popOut(btn);
      else btn.remove();
    }
  }

  function edit(item?: Item): void {
    if (editor.open) return;
    let busy = false;
    const name = h('input', { type: 'text', value: item?.name ?? '', maxlength: 512, placeholder: '例如：默认人设', required: true });
    const contents = h('textarea', { rows: 14, required: true, value: item?.text ?? '', placeholder: '输入人设指引' });
    const checkboxes = new Map<Target, HTMLInputElement>();
    const bindField = !item
      ? h('fieldset', { class: 'persona-picker' },
          h('legend', null, '同时绑定到 AI 后端（可选，不选则先保存不绑定）'),
          h('div', { class: 'persona-picker-grid' }, ...targetOrder.map((t) => {
            const input = h('input', { type: 'checkbox', value: t });
            checkboxes.set(t, input);
            const curId = bindings[t];
            return h('label', { class: 'persona-picker-opt' },
              input,
              h('span', null, targets[t].label),
              curId ? h('small', null, `将替换「${cardName(curId)}」`) : null,
            );
          })),
        )
      : null;
    const formError = h('p', { class: 'library-form-error', role: 'alert' });
    const cancel = h('button', { type: 'button', onclick: () => editor.close() }, '取消');
    const submit = h('button', { type: 'submit', class: 'primary' }, '保存');
    const form = h('form', null,
      h('h2', { id: 'persona-editor-title' }, `${item ? '编辑' : '新建'}人设卡`),
      h('label', null, '名称', name),
      bindField,
      h('label', null, '内容', contents),
      formError,
      h('div', { class: 'dialog-buttons' }, cancel, submit),
    );
    editor.replaceChildren(form);
    editor.oncancel = (e) => { if (busy) e.preventDefault(); };
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (busy) return;
      busy = true;
      for (const input of [name, contents, cancel, submit, ...checkboxes.values()]) input.disabled = true;
      formError.textContent = '';
      submit.textContent = '正在保存…';
      const fields: Fields = { name: name.value.trim(), text: contents.value };
      if (item) {
        Object.assign(fields, { id: item.id, if_revision: revision(item) });
      } else {
        const chosen = [...checkboxes.entries()].filter(([, el]) => el.checked).map(([t]) => t);
        if (chosen.length) fields.targets = chosen;
      }
      const r = await personas<Item>(item ? 'update' : 'save', fields);
      busy = false;
      for (const input of [name, contents, cancel, submit, ...checkboxes.values()]) input.disabled = false;
      submit.textContent = '保存';
      if (r.status !== 200) {
        formError.textContent = r.body?.error ?? '保存失败';
        return;
      }
      editor.close();
      toast(r.body?.restartRequired ? '已保存，重启 Claude 常驻进程后生效' : item ? '已保存修改' : '已新建人设卡');
      selected = r.body.id;
      void refresh(true);
    };
    editor.showModal();
    name.focus();
  }

  type Flight = { t: Target; kind: 'in' | 'out'; label: string; from?: Element | null; to?: Element | null; delay?: number };

  // After a bind or unbind: takes the server's bindings at once, flies the chips and lets each part catch
  // up as they land, then checks quietly with the server (nothing moves again unless something else changed).
  function applyBindings(next: Bindings | undefined, flights: Flight[]): void {
    if (!next) {
      void refresh(false, true);
      return;
    }
    const slotLand: Partial<Record<Target, number>> = {};
    const cardLand: Partial<Record<Target, number>> = {};
    let latest = 0;
    for (const f of flights) {
      const at = fly(f.from, f.to, f.label, f.kind, f.delay ?? 0);
      (f.kind === 'in' ? slotLand : cardLand)[f.t] = at;
      latest = Math.max(latest, at);
    }
    bindings = { ...emptyBindings(), ...next };
    const targetsOf = (id: string) => targetOrder.filter((t) => bindings[t] === id);
    for (const row of rows) row.targets = targetsOf(row.id);
    if (current) current.targets = targetsOf(current.id);
    renderBindings(slotLand);
    renderRows(latest * 0.6);
    if (current) syncDetail(current, true, cardLand);
    void refresh(false, true);
  }

  const slotOf = (t: Target) => slots.get(t)?.stack;
  const cardItemOf = (t: Target, id: string) => (detailRefs?.id === id ? detailRefs.items.get(t)?.el : null);

  async function bind(t: Target, item: Item, replacingName: string): Promise<void> {
    const prompt = replacingName
      ? `将 ${targets[t].label} 从「${replacingName}」改绑到「${item.name}」？${targets[t].effect}`
      : `将「${item.name}」绑定到 ${targets[t].label}？${targets[t].effect}`;
    if (!await confirmDialog(prompt, replacingName ? '改绑' : '绑定')) return;
    const r = await personas<MutateResult>('bind', { target: t, id: item.id });
    if (r.status !== 200) {
      toast(r.body?.error ?? '绑定失败');
      return;
    }
    toast(r.body.restartRequired
      ? `已绑定到 ${targets[t].label}，重启 Claude 常驻进程后生效`
      : `已绑定到 ${targets[t].label}`);
    applyBindings(r.body.bindings, [{ t, kind: 'in', label: item.name, from: cardItemOf(t, item.id), to: slotOf(t) }]);
  }

  async function unbind(t: Target, item?: Item): Promise<void> {
    const curId = item?.id ?? bindings[t];
    const curName = item?.name ?? cardName(bindings[t]);
    const prompt = `解绑 ${targets[t].label} 当前的人设卡${curName ? `「${curName}」` : ''}？解绑后 ${targets[t].label} 将使用默认设置。${t === 'claude' ? '已运行的 Claude 常驻进程需重启后生效。' : ''}`;
    if (!await confirmDialog(prompt, '解绑')) return;
    const fields: Fields = { target: t };
    if (item) fields.id = item.id;
    const r = await personas<MutateResult>('unbind', fields);
    if (r.status !== 200) {
      toast(r.body?.error ?? '解绑失败');
      return;
    }
    toast(r.body.restartRequired
      ? `已解绑 ${targets[t].label}，重启 Claude 常驻进程后生效`
      : `已解绑 ${targets[t].label}`);
    applyBindings(r.body.bindings, [{ t, kind: 'out', label: curName, from: slotOf(t), to: cardItemOf(t, curId) }]);
  }

  async function unbindAllForCard(item: Item): Promise<void> {
    const bound = boundTargetsOf(item);
    if (!bound.length) return;
    const names = bound.map((t) => targets[t].label).join('、');
    const prompt = `将「${item.name}」从 ${names} 全部解绑？解绑后对应后端将恢复默认设置。`;
    if (!await confirmDialog(prompt, '全部解绑')) return;
    const r = await personas<MutateResult>('unbind', { target: 'all', id: item.id });
    if (r.status !== 200) {
      toast(r.body?.error ?? '解绑失败');
      return;
    }
    toast(r.body.restartRequired ? '已全部解绑，重启 Claude 常驻进程后生效' : '已全部解绑');
    const gone = r.body.unboundTargets ?? bound;
    applyBindings(r.body.bindings, gone.map((t, i) => ({ t, kind: 'out' as const, label: item.name, from: slotOf(t), to: cardItemOf(t, item.id), delay: i * 80 })));
  }

  async function remove(item: Item): Promise<void> {
    const bound = boundTargetsOf(item);
    if (bound.length) {
      toast(`请先解绑 ${bound.map((t) => targets[t].label).join('、')} 再删除`);
      return;
    }
    if (!await confirmDialog('确定删除「' + item.name + '」？', '删除')) return;
    const r = await personas('delete', { id: item.id, if_revision: revision(item) });
    toast(r.status === 200 ? '已删除' : r.body?.error ?? '删除失败');
    void refresh(true);
  }

  on('page', () => {
    if (app.page === 'personas') void refresh();
  });
  onEvent((event) => {
    if (event !== 'personas' || app.page !== 'personas') return;
    clearTimeout(changeTimer);
    changeTimer = window.setTimeout(() => { if (!listing) void refresh(false, true); }, 140);
  });
}
