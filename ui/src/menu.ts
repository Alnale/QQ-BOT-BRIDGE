// 配置菜单: QQ 机器人好友自定义菜单 (/v2/menu) 与好友/群聊指令面板 (/v2/panels) 可视化配置页。
// 双栏液态玻璃布局：左侧编辑器 + 右侧交互式 QQ 实时预览与官方配额仪，附带 FLIP 排序、场景切换与微交互动效。
import { app, on, refreshChats } from './app.ts';
import { auroraKick } from './aurora.ts';
import { api, inHost } from './bridge.ts';
import { beam, channels, decode, shards } from './glitch.ts';
import { cancelClipAnimations, EASE_IN, EASE_OUT, reduced, SPRING_SOFT } from './motion.ts';
import type { Chat } from './types.ts';
import { confirmDialog, h, toast } from './util.ts';

type MenuTopType = 'send_message' | 'menu' | 'link' | 'switch';
type MenuSubType = 'send_message' | 'link';
type PanelItemType = 'command' | 'link';
type Scope = 'c2c' | 'group';

interface SubMenuItem {
  _uid?: string;
  type: MenuSubType;
  name: string;
  send_message?: string;
  link?: string;
}

interface TopMenuItem {
  _uid?: string;
  type: MenuTopType;
  name: string;
  send_message?: string;
  link?: string;
  switch_id?: string;
  default?: boolean;
  sub_menu_items?: SubMenuItem[];
}

interface PanelItem {
  _uid?: string;
  type: PanelItemType;
  name: string;
  desc: string;
  link?: string;
  only_admin?: boolean;
}

interface PanelRecord {
  panel_id: string;
  scope: Scope;
  target_type: 'all' | 'specific';
  panel: {
    items: PanelItem[];
    remark?: string;
  };
  version?: number;
  updated_at?: string;
}

// A panel as the gateway stores it (data/menu-panels.json). Several can exist per scene; pushing one
// to QQ replaces that scene's single all-scope panel, the rest stay local.
interface LocalPanelRecord {
  local_id: string;
  scope: Scope;
  target_type: 'all' | 'specific';
  openids?: string[];
  panel: {
    items: PanelItem[];
    remark?: string;
  };
  remote_panel_id?: string;
  remote_version?: number;
  synced_at?: string;
  updated_at?: string;
}

// A custom menu preset as the gateway stores it (data/menu-panels.json -> menus[]).
interface LocalMenuRecord {
  local_id: string;
  name: string;
  menu: {
    items: TopMenuItem[];
  };
  synced?: boolean;
  remote_version?: number;
  synced_at?: string;
  updated_at?: string;
}

interface MenuLimits {
  menu: {
    maxItems: number;
    nameMaxUnits: number;
    maxSubItems: number;
    subNameMaxUnits: number;
  };
  panel: {
    maxTotalPanels: number;
    maxItems: number;
    nameMaxUnits: number;
    descMaxUnits: number;
    remarkMaxChars: number;
    maxTargets: number;
  };
}

interface MenuPayload {
  configured: boolean;
  limits: MenuLimits;
  defaults: {
    menu: { items: TopMenuItem[] };
    c2cPanel: { remark: string; items: PanelItem[] };
    groupPanel: { remark: string; items: PanelItem[] };
  };
  remote?: {
    menu: { items: TopMenuItem[] };
    menuVersion?: number;
    totalPanels: number;
    c2cPanels: PanelRecord[];
    groupPanels: PanelRecord[];
  };
  local?: {
    c2cPanels: LocalPanelRecord[];
    groupPanels: LocalPanelRecord[];
    menus?: LocalMenuRecord[];
    count: number;
    menuCount?: number;
  };
  error?: string;
}

const DEFAULT_LIMITS: MenuLimits = {
  menu: { maxItems: 10, nameMaxUnits: 10, maxSubItems: 5, subNameMaxUnits: 14 },
  panel: { maxTotalPanels: 20, maxItems: 20, nameMaxUnits: 14, descMaxUnits: 30, remarkMaxChars: 255, maxTargets: 20 },
};

let uidSeq = 1;
const nextUid = () => `m${uidSeq++}`;
const still = () => reduced.matches;

// QQ 开放平台字符计算规则：ASCII 算 1 字符，非 ASCII（如中文汉字）算 2 字符。
function qqCharUnits(text: string): number {
  let units = 0;
  for (const ch of text) units += (ch.codePointAt(0) ?? 0) < 0x80 ? 1 : 2;
  return units;
}

function codepointCount(text: string): number {
  let n = 0;
  for (const _ of text) n++;
  return n;
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function parseOpenids(raw: string): string[] {
  return raw
    .split(/[\s,，;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function uniqueOpenids(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of parseOpenids(raw)) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function chatTargetId(c: Chat): string {
  if (c.targetId) return c.targetId;
  const idx = c.chatKey.indexOf(':');
  return idx >= 0 ? c.chatKey.slice(idx + 1) : c.chatKey;
}

function chatsForScope(s: Scope): Chat[] {
  const prefix = s === 'group' ? 'group:' : 'c2c:';
  const seen = new Set<string>();
  const out: Chat[] = [];
  for (const c of app.chats) {
    const match = c.type === s || c.chatKey.startsWith(prefix);
    if (!match) continue;
    const tid = chatTargetId(c);
    if (!tid || seen.has(tid)) continue;
    seen.add(tid);
    out.push(c);
  }
  return out;
}

function chatDisplayName(c: Chat, s: Scope): string {
  if (s === 'group') {
    if (c.groupName?.trim()) return c.groupName.trim();
    const stripped = c.label.replace(/^群\s+/, '').trim();
    return stripped || chatTargetId(c).slice(0, 8);
  }
  const stripped = c.label.replace(/^私聊\s+/, '').trim();
  return stripped || chatTargetId(c).slice(0, 8);
}

const targetPickerUpdaters = new Set<() => void>();

function renderTargetPicker(opts: {
  scope: Scope;
  getText: () => string;
  setText: (next: string) => void;
  placeholder: string;
  trailing?: HTMLElement[];
}): HTMLElement {
  const { scope: s, getText, setText, placeholder, trailing } = opts;
  const isGroup = s === 'group';
  const noun = isGroup ? '群聊' : '好友';
  const countEl = counterPill(uniqueOpenids(getText()).length, limits.panel.maxTargets);
  const recordChipsEl = h('div', { class: 'menu-picker-chips' });
  const selectedChipsEl = h('div', { class: 'menu-selected-chips' });

  const input = h('input', {
    type: 'text',
    class: 'menu-input',
    value: getText(),
    placeholder,
    oninput: (e: Event) => {
      setText((e.target as HTMLInputElement).value);
      sync();
    },
  });

  const btnReloadChats = h(
    'button',
    {
      type: 'button',
      class: 'ghost small menu-picker-refresh',
      onclick: async () => {
        btnReloadChats.disabled = true;
        btnReloadChats.textContent = '刷新中…';
        try {
          await refreshChats();
        } finally {
          btnReloadChats.disabled = false;
          btnReloadChats.textContent = '刷新聊天记录';
        }
      },
    },
    '刷新聊天记录',
  );

  const toggleId = (id: string) => {
    const list = uniqueOpenids(getText());
    const idx = list.indexOf(id);
    if (idx >= 0) {
      list.splice(idx, 1);
    } else {
      if (list.length >= limits.panel.maxTargets) {
        toast(`单次最多选择 ${limits.panel.maxTargets} 个${noun} OpenID`);
        return;
      }
      list.push(id);
    }
    const next = list.join(', ');
    setText(next);
    input.value = next;
    sync();
  };

  let lastRecordKey = '';
  const chipNodes = new Map<string, HTMLElement>();
  const leavingChips = new Set<HTMLElement>();

  const makeSelectedChip = (id: string, label: string): HTMLElement =>
    h(
      'span',
      { class: 'menu-selected-chip', 'data-id': id, title: id },
      h('span', { class: 'menu-selected-chip-text' }, label),
      h(
        'button',
        {
          type: 'button',
          class: 'menu-selected-chip-del',
          'aria-label': `移除 ${label}`,
          onclick: () => toggleId(id),
        },
        '×',
      ),
    );

  const flipSelectedChips = (before: Map<string, DOMRect>) => {
    if (still() || !before.size) return;
    for (const [id, el] of chipNodes) {
      if (leavingChips.has(el) || !el.isConnected) continue;
      const prev = before.get(id);
      if (!prev) continue;
      const now = el.getBoundingClientRect();
      const dx = prev.left - now.left;
      const dy = prev.top - now.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
      el.animate([{ transform: `translate3d(${dx}px, ${dy}px, 0)` }, { transform: 'none' }], {
        duration: 220,
        easing: EASE_OUT,
      });
    }
  };

  const sync = (animate = true) => {
    const selected = uniqueOpenids(getText());
    const selectedSet = new Set(selected);
    const records = chatsForScope(s);
    const byId = new Map<string, Chat>(records.map((c) => [chatTargetId(c), c]));

    updateCounter(countEl, selected.length, limits.panel.maxTargets);

    // 1. Update recorded chat chips in place when the record list hasn't changed, so toggles feel smooth.
    const recordKey = records
      .map((c) => `${chatTargetId(c)}:${chatDisplayName(c, s)}:${c.groupMemberNum ?? 0}`)
      .join('|');
    if (recordKey !== lastRecordKey) {
      lastRecordKey = recordKey;
      if (!records.length) {
        recordChipsEl.replaceChildren(
          h(
            'span',
            { class: 'menu-picker-empty' },
            `聊天页暂无${noun}记录（机器人收到${noun}消息后会自动出现），可直接在下方手动输入 OpenID。`,
          ),
        );
      } else {
        recordChipsEl.replaceChildren(
          ...records.map((c) => {
            const tid = chatTargetId(c);
            const name = chatDisplayName(c, s);
            const active = selectedSet.has(tid);
            const metaParts: string[] = [];
            if (isGroup && c.groupMemberNum && c.groupMemberNum > 0) metaParts.push(`${c.groupMemberNum}人`);
            metaParts.push(tid.slice(0, 8));
            return h(
              'button',
              {
                type: 'button',
                class: `menu-chat-chip${active ? ' selected' : ''}`,
                'data-tid': tid,
                'aria-pressed': String(active),
                title: `${name}\nOpenID: ${tid}`,
                onclick: () => toggleId(tid),
              },
              h('span', { class: 'menu-chat-chip-check', 'aria-hidden': 'true' }, active ? '✓' : '+'),
              h('span', { class: 'menu-chat-chip-name' }, name),
              h('span', { class: 'menu-chat-chip-id' }, metaParts.join(' · ')),
            );
          }),
        );
      }
    } else {
      for (const btn of recordChipsEl.querySelectorAll<HTMLButtonElement>('.menu-chat-chip')) {
        const tid = btn.dataset.tid ?? '';
        const active = selectedSet.has(tid);
        const was = btn.classList.contains('selected');
        if (active === was) continue;
        btn.classList.toggle('selected', active);
        btn.setAttribute('aria-pressed', String(active));
        const chk = btn.querySelector<HTMLElement>('.menu-chat-chip-check');
        if (chk) {
          chk.textContent = active ? '✓' : '+';
          if (animate && !still()) {
            chk.animate(
              [
                { transform: 'scale(0.55)' },
                { transform: 'scale(1.2)', offset: 0.6 },
                { transform: 'none' },
              ],
              { duration: 240, easing: SPRING_SOFT },
            );
          }
        }
      }
    }

    // 2. Reconcile selected tags in place with pop-in, shrink-out, 2D FLIP & smooth tray height.
    const wasHidden = selectedChipsEl.hidden;
    const beforeRects = new Map<string, DOMRect>();
    if (animate && !still() && !wasHidden) {
      for (const [id, el] of chipNodes) {
        if (!leavingChips.has(el) && el.isConnected) beforeRects.set(id, el.getBoundingClientRect());
      }
    }

    // Remove tags no longer selected
    const removedEls: HTMLElement[] = [];
    for (const [id, el] of Array.from(chipNodes.entries())) {
      if (selectedSet.has(id)) continue;
      chipNodes.delete(id);
      removedEls.push(el);
    }

    if (!selected.length) {
      if (wasHidden) {
        for (const el of removedEls) el.remove();
        selectedChipsEl.replaceChildren();
        return;
      }
      if (!animate || still()) {
        for (const el of removedEls) el.remove();
        selectedChipsEl.hidden = true;
        selectedChipsEl.replaceChildren();
        return;
      }
      const h0 = selectedChipsEl.scrollHeight;
      selectedChipsEl.style.overflow = 'hidden';
      for (const el of removedEls) {
        leavingChips.add(el);
        el.animate(
          [
            { opacity: 1, transform: 'none' },
            { opacity: 0, transform: 'scale(0.58) translateY(2px)' },
          ],
          { duration: 150, easing: EASE_IN, fill: 'forwards' },
        );
      }
      const collapse = selectedChipsEl.animate(
        [
          { height: `${h0}px`, opacity: 1, paddingTop: '6px', paddingBottom: '6px' },
          { height: '0px', opacity: 0, paddingTop: '0px', paddingBottom: '0px' },
        ],
        { duration: 180, easing: EASE_IN },
      );
      void collapse.finished.catch(() => undefined).finally(() => {
        selectedChipsEl.style.overflow = '';
        for (const el of removedEls) {
          leavingChips.delete(el);
          el.remove();
        }
        if (!chipNodes.size) selectedChipsEl.hidden = true;
      });
      return;
    }

    // Ensure tray is visible (animate open if transitioning from 0 -> N)
    selectedChipsEl.hidden = false;

    // Handle removed chips while other chips remain
    if (removedEls.length) {
      if (!animate || still()) {
        for (const el of removedEls) el.remove();
      } else {
        for (const el of removedEls) {
          leavingChips.add(el);
          const r = el.getBoundingClientRect();
          const pr = selectedChipsEl.getBoundingClientRect();
          // Detach from flow at its exact visual spot so siblings FLIP-slide immediately to close the gap.
          el.style.position = 'absolute';
          el.style.left = `${r.left - pr.left}px`;
          el.style.top = `${r.top - pr.top}px`;
          el.style.width = `${r.width}px`;
          el.style.pointerEvents = 'none';
          const out = el.animate(
            [
              { opacity: 1, transform: 'scale(1)' },
              { opacity: 0, transform: 'scale(0.55) translateY(3px)' },
            ],
            { duration: 160, easing: EASE_IN, fill: 'forwards' },
          );
          void out.finished.catch(() => undefined).finally(() => {
            leavingChips.delete(el);
            el.remove();
          });
        }
      }
    }

    const addedEls: HTMLElement[] = [];
    for (const id of selected) {
      const matched = byId.get(id);
      const label = matched ? `${chatDisplayName(matched, s)} (${id.slice(0, 6)})` : id;
      let el = chipNodes.get(id);
      if (!el) {
        el = makeSelectedChip(id, label);
        chipNodes.set(id, el);
        selectedChipsEl.append(el);
        addedEls.push(el);
      } else {
        const textEl = el.querySelector<HTMLElement>('.menu-selected-chip-text');
        if (textEl && textEl.textContent !== label) textEl.textContent = label;
        selectedChipsEl.append(el);
      }
    }

    if (animate && !still()) {
      if (wasHidden) {
        const h1 = selectedChipsEl.scrollHeight;
        selectedChipsEl.style.overflow = 'hidden';
        const openAnim = selectedChipsEl.animate(
          [
            { height: '0px', opacity: 0, paddingTop: '0px', paddingBottom: '0px' },
            { height: `${h1}px`, opacity: 1, paddingTop: '6px', paddingBottom: '6px' },
          ],
          { duration: 220, easing: SPRING_SOFT },
        );
        void openAnim.finished.catch(() => undefined).finally(() => {
          selectedChipsEl.style.overflow = '';
        });
      }
      flipSelectedChips(beforeRects);
      for (const el of addedEls) {
        el.animate(
          [
            { opacity: 0, transform: 'scale(0.62) translateY(4px)' },
            { opacity: 1, transform: 'scale(1.05)', offset: 0.65 },
            { opacity: 1, transform: 'none' },
          ],
          { duration: 260, easing: SPRING_SOFT },
        );
      }
    }
  };

  sync(false);
  const root = h(
    'div',
    { class: 'menu-target-picker' },
    h(
      'div',
      { class: 'menu-picker-head' },
      h('span', { class: 'menu-picker-label' }, `从聊天页记录选择${noun}（也可手动输入）`),
      countEl,
      btnReloadChats,
    ),
    recordChipsEl,
    selectedChipsEl,
    h('div', { class: 'menu-picker-input-row' }, input, ...(trailing ?? [])),
  );
  const updater = () => {
    if (!root.isConnected) {
      targetPickerUpdaters.delete(updater);
      return;
    }
    sync();
  };
  targetPickerUpdaters.add(updater);
  return root;
}

function validHttps(url: string): boolean {
  return /^https:\/\/\S+$/.test(url.trim());
}

interface PanelDraft {
  localId: string;
  remoteId: string;
  targetType: 'all' | 'specific';
  openidsText: string;
  remark: string;
  items: PanelItem[];
  dirty: boolean;
}

function emptyPanelDraft(): PanelDraft {
  return { localId: '', remoteId: '', targetType: 'all', openidsText: '', remark: '', items: [], dirty: false };
}

function panelItemsToDraft(items: PanelItem[]): PanelItem[] {
  return (items ?? []).map((it) => ({
    _uid: nextUid(),
    type: it.type === 'link' ? 'link' : 'command',
    name: it.name ?? '',
    desc: it.desc ?? '',
    link: it.link ?? '',
    only_admin: !!it.only_admin,
  }));
}

function recordToDraft(r: LocalPanelRecord): PanelDraft {
  return {
    localId: r.local_id,
    remoteId: r.remote_panel_id ?? '',
    targetType: r.target_type === 'specific' ? 'specific' : 'all',
    openidsText: (r.openids ?? []).join(' '),
    remark: r.panel?.remark ?? '',
    items: panelItemsToDraft(r.panel?.items ?? []),
    dirty: false,
  };
}

// Older gateways only return the QQ records; treat them as local panels so the page still works.
function remoteAsLocal(r: PanelRecord): LocalPanelRecord {
  return {
    local_id: r.panel_id,
    scope: r.scope,
    target_type: r.target_type,
    panel: r.panel,
    remote_panel_id: r.panel_id,
    remote_version: r.version,
    updated_at: r.updated_at,
  };
}

let scene: Scope = 'c2c';
let configured = false;
let loading = false;
let loadedOnce = false;
let savingMenu = false;
let savingPanel = false;
let limits: MenuLimits = DEFAULT_LIMITS;
let defaults: MenuPayload['defaults'] | null = null;
let loadError = '';

let menuVersion = 0;
let menuItems: TopMenuItem[] = [];
let menuDirty = false;
let localMenus: LocalMenuRecord[] = [];
let selectedMenuId = '';
let menuPresetName = '';
let menuPresetSynced = false;
let pushingMenu = false;
let menuSwitching = false;
const collapsedGroups = new Set<string>();

let c2cPanels: LocalPanelRecord[] = [];
let groupPanels: LocalPanelRecord[] = [];
let remotePanelTotal = 0;
let pushingPanel = false;
let selectedPanelId: Record<Scope, string> = { c2c: '', group: '' };
let panelDrafts: Record<Scope, PanelDraft> = { c2c: emptyPanelDraft(), group: emptyPanelDraft() };
let targetEditText: Record<Scope, string> = { c2c: '', group: '' };

// Interactive live preview state
let previewOpenGroupUid = '';
let previewBubbleText = '';
const previewSwitches = new Map<string, boolean>();

let hostEl: HTMLElement;
let quotaBadge: HTMLElement;
let btnRefresh: HTMLButtonElement;
let sceneBarEl: HTMLElement;
let workspaceEl: HTMLElement;
let editorColEl: HTMLElement;
let previewColEl: HTMLElement;

function localPanelCount(): number {
  return c2cPanels.length + groupPanels.length;
}

function syncedCount(list: LocalPanelRecord[]): number {
  return list.filter((p) => !!p.remote_panel_id).length;
}

function panelsOf(s: Scope): LocalPanelRecord[] {
  return s === 'c2c' ? c2cPanels : groupPanels;
}

function normalizeMenuItem(it: TopMenuItem): TopMenuItem {
  const type: MenuTopType =
    it.type === 'menu' || it.type === 'link' || it.type === 'switch' ? it.type : 'send_message';
  return {
    _uid: it._uid || nextUid(),
    type,
    name: it.name ?? '',
    send_message: it.send_message ?? '',
    link: it.link ?? '',
    switch_id: it.switch_id ?? '',
    default: !!it.default,
    sub_menu_items: (it.sub_menu_items ?? []).map((sub) => ({
      _uid: sub._uid || nextUid(),
      type: sub.type === 'link' ? 'link' : 'send_message',
      name: sub.name ?? '',
      send_message: sub.send_message ?? '',
      link: sub.link ?? '',
    })),
  };
}

// ---- Motion helpers (WebView2 156 safe: opacity + transform only, honours prefers-reduced-motion) ----

function capturePositions(scope: ParentNode, selector: string): Map<string, number> {
  const map = new Map<string, number>();
  if (still()) return map;
  for (const el of scope.querySelectorAll<HTMLElement>(selector)) {
    const uid = el.dataset.uid;
    if (uid) map.set(uid, el.getBoundingClientRect().top);
  }
  return map;
}

function playFlip(scope: ParentNode, selector: string, before: Map<string, number>): void {
  if (still() || !before.size) return;
  for (const el of scope.querySelectorAll<HTMLElement>(selector)) {
    const uid = el.dataset.uid;
    if (!uid) continue;
    const prevTop = before.get(uid);
    if (prevTop === undefined) continue;
    const dy = prevTop - el.getBoundingClientRect().top;
    if (Math.abs(dy) < 1) continue;
    el.animate(
      [{ transform: `translateY(${dy}px)` }, { transform: 'none' }],
      { duration: 280, easing: EASE_OUT },
    );
  }
}

function animateNewRow(uid: string, focusName = false): void {
  const el = editorColEl.querySelector<HTMLElement>(`[data-uid="${uid}"]`);
  if (!el) return;
  if (!still()) {
    el.animate(
      [
        { opacity: 0, transform: 'translateY(10px) scale(0.98)' },
        { opacity: 1, transform: 'none' },
      ],
      { duration: 320, easing: SPRING_SOFT },
    );
  }
  if (focusName) {
    const input = el.querySelector<HTMLInputElement>('input[type="text"]');
    input?.focus();
  }
}

function animateRemoveRow(uid: string, done: () => void): void {
  const el = editorColEl.querySelector<HTMLElement>(`[data-uid="${uid}"]`);
  if (!el || still()) {
    done();
    return;
  }
  const anim = el.animate(
    [
      { opacity: 1, transform: 'none' },
      { opacity: 0, transform: 'translateX(14px) scale(0.97)' },
    ],
    { duration: 160, easing: EASE_IN, fill: 'forwards' },
  );
  void anim.finished.catch(() => undefined).finally(done);
}

function flashSaved(sectionId: string): void {
  if (still()) return;
  const el = document.getElementById(sectionId);
  if (!el) return;
  el.classList.remove('menu-save-flash');
  void el.offsetWidth;
  el.classList.add('menu-save-flash');
  const end = () => {
    el.classList.remove('menu-save-flash');
    el.removeEventListener('animationend', end);
  };
  el.addEventListener('animationend', end);
}

function shakeCounter(el: HTMLElement): void {
  if (still()) return;
  el.animate(
    [
      { transform: 'translateX(0)' },
      { transform: 'translateX(-3px)' },
      { transform: 'translateX(3px)' },
      { transform: 'translateX(-2px)' },
      { transform: 'translateX(0)' },
    ],
    { duration: 240, easing: EASE_OUT },
  );
}

// Scenes swap in QQBot's signature motion language:
//   - A persistent liquid-glass lens glides across the scene cards with a brief cyan/magenta split
//     beam & title decode, while the WebGL aurora surges in the travel direction.
//   - The left editor performs a true overlapping cross-slide (outgoing scene detaches into an
//     absolute ghost layer while incoming sheets settle in from the travel side, with zero blank
//     flash and zero scroll-height collapse), fully interruptible on rapid clicks.
//   - The right sticky preview phone stays anchored in place and morphs its inner badge, command
//     items, bottom bar, and collapsible quota meter cleanly without disturbing position:sticky.
let sceneSeq = 0;

function animatePreviewSceneMorph(dir: 1 | -1): void {
  if (still() || !previewDom) return;
  const dom = previewDom;
  const cancelOwn = (el: HTMLElement) => {
    for (const a of el.getAnimations()) {
      if (a.effect instanceof KeyframeEffect && a.effect.target === el) a.cancel();
    }
  };

  // Gentle kinetic nudge on the phone shell itself (leaving sticky previewColEl untouched)
  cancelOwn(dom.phone);
  dom.phone.animate(
    [
      { transform: `translate3d(${dir * 6}px, 0, 0)` },
      { transform: 'none' },
    ],
    { duration: 300, easing: SPRING_SOFT },
  );

  for (const el of [dom.headBadge, dom.cmdTitle, dom.cmdCount]) {
    cancelOwn(el);
    el.animate(
      [
        { opacity: 0, transform: `translate3d(${dir * 10}px, 0, 0)` },
        { opacity: 1, transform: 'none' },
      ],
      { duration: 240, easing: EASE_OUT },
    );
  }

  const cmdItems = dom.cmdBox.hidden
    ? [dom.cmdEmpty]
    : Array.from(dom.cmdBox.querySelectorAll<HTMLElement>(':scope > .qq-mock-cmd')).slice(0, 6);
  cmdItems.forEach((el, i) => {
    cancelOwn(el);
    el.animate(
      [
        { opacity: 0, transform: `translate3d(${dir * 14}px, 0, 0)` },
        { opacity: 1, transform: 'none' },
      ],
      { duration: 240, delay: 20 + i * 20, easing: EASE_OUT, fill: 'backwards' },
    );
  });

  const bottomChild = dom.bottomSlot.firstElementChild as HTMLElement | null;
  if (bottomChild) {
    cancelOwn(bottomChild);
    bottomChild.animate(
      [
        { opacity: 0, transform: 'translate3d(0, 7px, 0)' },
        { opacity: 1, transform: 'none' },
      ],
      { duration: 250, easing: SPRING_SOFT },
    );
  }
}

function switchScene(next: Scope): void {
  if (scene === next || panelSwitching || menuSwitching) return;
  const dir: 1 | -1 = next === 'group' ? 1 : -1;
  const seq = ++sceneSeq;
  const prevScope = scene;
  const sdom = ensureSceneBarDom();
  const prevTitle = prevScope === 'c2c' ? sdom.c2cTitle : sdom.grpTitle;
  const nextTitle = next === 'c2c' ? sdom.c2cTitle : sdom.grpTitle;
  const nextCard = next === 'c2c' ? sdom.c2cCard : sdom.grpCard;

  scene = next;
  previewOpenGroupUid = '';
  previewBubbleText = '';
  renderSceneBar(false);

  if (!still()) {
    channels(prevTitle, 'out', 180, 0, 0.55);
    channels(nextTitle, 'in', 320, 45, 0.65);
    decode(nextTitle, 240, 45);
    auroraKick(dir, nextCard.getBoundingClientRect());
  }

  if (still()) {
    for (const stale of editorColEl.querySelectorAll('.menu-scene-leaving')) stale.remove();
    editorColEl.style.minHeight = '';
    renderWorkspace();
    return;
  }

  cancelClipAnimations(editorColEl);
  cancelClipAnimations(previewColEl);
  for (const stale of editorColEl.querySelectorAll('.menu-scene-leaving')) stale.remove();

  const oldHeight = editorColEl.offsetHeight;
  const oldNodes = Array.from(editorColEl.children) as HTMLElement[];
  for (const node of oldNodes) {
    for (const anim of node.getAnimations()) anim.cancel();
  }

  let leaving: HTMLElement | null = null;
  if (oldNodes.length) {
    leaving = h('div', { class: 'menu-scene-leaving', 'aria-hidden': 'true' });
    for (const node of oldNodes) {
      if (node.id) node.removeAttribute('id');
      for (const withId of node.querySelectorAll('[id]')) withId.removeAttribute('id');
      leaving.append(node);
    }
  }

  renderWorkspace();
  animatePreviewSceneMorph(dir);

  const incoming = Array.from(editorColEl.children) as HTMLElement[];
  const newHeight = editorColEl.offsetHeight;
  editorColEl.style.minHeight = oldHeight > newHeight ? `${oldHeight}px` : '';

  if (leaving) {
    editorColEl.append(leaving);
    const ghost = leaving;
    const outAnim = ghost.animate(
      [
        { transform: 'none', opacity: 1 },
        { transform: `translate3d(${-dir * 26}px, 0, 0) scale(0.988)`, opacity: 0 },
      ],
      { duration: 200, easing: EASE_IN, fill: 'forwards' },
    );
    void outAnim.finished.catch(() => undefined).finally(() => {
      ghost.remove();
      if (seq === sceneSeq) editorColEl.style.minHeight = '';
    });
  } else {
    editorColEl.style.minHeight = '';
  }

  incoming.forEach((el, i) => {
    el.animate(
      [
        {
          transform: `perspective(1400px) translate3d(${dir * 28}px, 6px, -24px) rotateY(${-dir * 2.2}deg) scale(0.992)`,
          opacity: 0,
        },
        { opacity: 1, offset: 0.35 },
        { transform: 'none', opacity: 1 },
      ],
      { duration: 360, delay: 35 + i * 45, easing: EASE_OUT, fill: 'backwards' },
    );
  });

  const cards = Array.from(editorColEl.querySelectorAll<HTMLElement>('.menu-sheet .menu-item-card')).slice(0, 6);
  cards.forEach((el, i) => {
    el.animate(
      [
        { opacity: 0, transform: 'translate3d(0, 7px, 0)' },
        { opacity: 1, transform: 'none' },
      ],
      { duration: 250, delay: 75 + i * 20, easing: EASE_OUT, fill: 'backwards' },
    );
  });
}

function selectMenuPreset(localId: string): void {
  selectedMenuId = localId;
  previewOpenGroupUid = '';
  const rec = localMenus.find((m) => m.local_id === localId);
  if (rec) {
    menuPresetName = rec.name ?? '';
    menuPresetSynced = !!rec.synced;
    menuVersion = rec.remote_version ?? (rec.synced ? menuVersion : 0);
    menuItems = (rec.menu?.items ?? []).map(normalizeMenuItem);
  } else {
    menuPresetName = '';
    menuPresetSynced = false;
    menuItems = [];
  }
  menuDirty = false;
  renderAll();
}

function switchMenuPreset(localId: string): void {
  if (menuSwitching || panelSwitching || selectedMenuId === localId) return;
  const from = localMenus.findIndex((m) => m.local_id === selectedMenuId);
  const to = localMenus.findIndex((m) => m.local_id === localId);
  const dir: 1 | -1 = to >= 0 && from >= 0 ? (to > from ? 1 : -1) : 1;
  const section = document.getElementById('menu-custom-section');
  if (!section || still()) {
    selectMenuPreset(localId);
    return;
  }
  menuSwitching = true;
  let committed = false;
  let fallback = 0;
  let outAnim: Animation | null = null;
  const commit = () => {
    if (committed) return;
    committed = true;
    window.clearTimeout(fallback);
    outAnim?.cancel();
    selectMenuPreset(localId);
    const nextSec = document.getElementById('menu-custom-section');
    nextSec?.animate(
      [
        { opacity: 0, transform: `translateX(${dir * 14}px)` },
        { opacity: 1, transform: 'none' },
      ],
      { duration: 250, easing: EASE_OUT },
    );
    menuSwitching = false;
  };
  cancelClipAnimations(section);
  outAnim = section.animate(
    [
      { opacity: 1, transform: 'none' },
      { opacity: 0, transform: `translateX(${-dir * 10}px)` },
    ],
    { duration: 110, easing: EASE_IN, fill: 'forwards' },
  );
  fallback = window.setTimeout(commit, 200);
  void outAnim.finished.catch(() => undefined).then(commit);
}

// Choosing another saved panel is a quieter move than switching scenes: the sheet steps aside for a
// moment and the chosen panel settles back in.
let panelSwitching = false;

function switchPanel(s: Scope, panelId: string): void {
  if (panelSwitching || panelDrafts[s].localId === panelId) return;
  const list = panelsOf(s);
  const from = list.findIndex((p) => p.local_id === panelDrafts[s].localId);
  const to = list.findIndex((p) => p.local_id === panelId);
  const dir: 1 | -1 = to >= 0 && from >= 0 ? (to > from ? 1 : -1) : 1;
  let committed = false;
  let fallback = 0;
  let outs: Animation[] = [];
  const commit = () => {
    if (committed) return;
    committed = true;
    window.clearTimeout(fallback);
    for (const animation of outs) animation.cancel();
    selectPanel(s, panelId);
    if (!still()) {
      for (const col of [editorColEl, previewColEl]) {
        col.animate(
          [
            { opacity: 0, transform: `translateX(${dir * 14}px)` },
            { opacity: 1, transform: 'none' },
          ],
          { duration: 260, easing: EASE_OUT },
        );
      }
    }
    panelSwitching = false;
  };
  if (still()) {
    commit();
    return;
  }
  panelSwitching = true;
  cancelClipAnimations(editorColEl);
  cancelClipAnimations(previewColEl);
  outs = [editorColEl, previewColEl].map((col) =>
    col.animate(
      [
        { opacity: 1, transform: 'none' },
        { opacity: 0, transform: `translateX(${-dir * 10}px)` },
      ],
      { duration: 110, easing: EASE_IN, fill: 'forwards' },
    ),
  );
  fallback = window.setTimeout(commit, 200);
  void Promise.all(outs.map((a) => a.finished.catch(() => undefined))).then(commit);
}

// ---- Submenu group smooth expand / collapse ----

function toggleSubmenuGroup(uid: string): void {
  const card = editorColEl.querySelector<HTMLElement>(`#menu-custom-section .menu-item-card[data-uid="${uid}"]`);
  const chevron = card?.querySelector<HTMLElement>('.menu-chevron');
  const existing = card?.querySelector<HTMLElement>(':scope > .menu-sub-list');
  if (!collapsedGroups.has(uid)) {
    // Collapse smoothly before removing from DOM
    if (!existing || still()) {
      collapsedGroups.add(uid);
      renderWorkspace();
      return;
    }
    if (existing.dataset.collapsing) return;
    existing.dataset.collapsing = '1';
    chevron?.classList.remove('open');
    const h0 = existing.scrollHeight;
    existing.style.overflow = 'hidden';
    const anim = existing.animate(
      [
        { height: `${h0}px`, opacity: 1, transform: 'none', paddingTop: '8px', paddingBottom: '2px' },
        { height: '0px', opacity: 0, transform: 'translateY(-6px)', paddingTop: '0px', paddingBottom: '0px' },
      ],
      { duration: 200, easing: EASE_IN, fill: 'forwards' },
    );
    void anim.finished.catch(() => undefined).finally(() => {
      collapsedGroups.add(uid);
      renderWorkspace();
    });
  } else {
    collapsedGroups.delete(uid);
    renderWorkspace();
    if (still()) return;
    const nextCard = editorColEl.querySelector<HTMLElement>(`#menu-custom-section .menu-item-card[data-uid="${uid}"]`);
    const sub = nextCard?.querySelector<HTMLElement>(':scope > .menu-sub-list');
    if (!sub) return;
    const h1 = sub.scrollHeight;
    sub.style.overflow = 'hidden';
    const anim = sub.animate(
      [
        { height: '0px', opacity: 0, transform: 'translateY(-6px)', paddingTop: '0px', paddingBottom: '0px' },
        { height: `${h1}px`, opacity: 1, transform: 'none', paddingTop: '8px', paddingBottom: '2px' },
      ],
      { duration: 260, easing: SPRING_SOFT },
    );
    void anim.finished.catch(() => undefined).finally(() => {
      sub.style.overflow = '';
    });
  }
}

// ---- Drag sorting (immediate grip handle + smooth long-press fallback) ----

const LONG_PRESS_MS = 170;
const LONG_PRESS_SLOP = 6;
const HANDLE_DRAG_SLOP = 4;
const EDGE_SCROLL_PX = 72;
const EDGE_SCROLL_SPEED = 18;

function makeDragIndexBadge(index: number): HTMLElement {
  return h(
    'span',
    { class: 'menu-index menu-drag-handle', title: '按住拖动可调整顺序', 'aria-label': `第 ${index} 项，拖动排序` },
    h('span', { class: 'menu-index-num' }, String(index)),
    h(
      'span',
      { class: 'menu-grip-dots', 'aria-hidden': 'true' },
      h('i'), h('i'), h('i'), h('i'), h('i'), h('i'),
    ),
  );
}

function makeCommandCardSortable(list: HTMLElement, card: HTMLElement, onDone: (uid: string) => void): void {
  const uid = card.dataset.uid ?? '';
  let scrollHost: HTMLElement | null = null;
  let timer = 0;
  let raf = 0;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastY = 0;
  let grabOffsetY = 0;
  let active = false;
  let waiting = false;
  let fromHandle = false;
  let initialOrder = '';

  const cards = () => Array.from(list.querySelectorAll<HTMLElement>(':scope > .menu-item-card'));
  const orderKey = () => cards().map((el) => el.dataset.uid ?? '').join('|');

  const syncLiveNumbers = () => {
    cards().forEach((el, i) => {
      const num = el.querySelector<HTMLElement>(':scope > div .menu-index-num');
      if (num) num.textContent = String(i + 1);
    });
  };

  const cancelSiblingAnimations = (siblings: HTMLElement[]) => {
    for (const el of siblings) {
      for (const animation of el.getAnimations()) {
        if (animation.effect instanceof KeyframeEffect && animation.effect.target === el) animation.cancel();
      }
    }
  };

  const applyDragTransform = (dx: number, dy: number) => {
    const dampX = Math.max(-9, Math.min(9, dx * 0.1));
    card.dataset.dx = String(dampX);
    card.dataset.dy = String(dy);
    card.style.transform = `translate3d(${dampX}px, ${dy}px, 0) scale(1.016)`;
  };

  const cleanup = () => {
    window.clearTimeout(timer);
    timer = 0;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    scrollHost = null;
    waiting = false;
    fromHandle = false;
    active = false;
    card.classList.remove('sort-arming', 'dragging');
    card.style.transform = '';
    card.style.willChange = '';
    delete card.dataset.dragging;
    delete card.dataset.dx;
    delete card.dataset.dy;
    list.classList.remove('is-sorting');
    document.body.classList.remove('menu-sorting');
  };

  const activate = () => {
    if (active) return;
    window.clearTimeout(timer);
    timer = 0;
    waiting = false;
    active = true;
    initialOrder = orderKey();
    scrollHost = list.closest<HTMLElement>('.scroll');
    cancelClipAnimations(editorColEl);
    card.classList.remove('sort-arming');
    const rect = card.getBoundingClientRect();
    grabOffsetY = startY - rect.top;
    card.dataset.dragging = '1';
    card.classList.add('dragging');
    list.classList.add('is-sorting');
    document.body.classList.add('menu-sorting');
    card.style.willChange = 'transform';
    if (!still()) {
      card.animate(
        [
          { transform: 'translate3d(0, 0, 0) scale(0.994)' },
          { transform: 'translate3d(0, 0, 0) scale(1.022)', offset: 0.55 },
          { transform: 'translate3d(0, 0, 0) scale(1.016)' },
        ],
        { duration: 180, easing: SPRING_SOFT },
      );
    }
    updateDrag(lastX, lastY);
    raf = requestAnimationFrame(autoScroll);
  };

  const finish = (commit: boolean) => {
    if (!active) {
      cleanup();
      return;
    }
    const moved = orderKey() !== initialOrder;
    const dx = Number(card.dataset.dx ?? '0');
    const dy = Number(card.dataset.dy ?? '0');
    if (!commit && moved) {
      const byUid = new Map(cards().map((el) => [el.dataset.uid ?? '', el]));
      for (const id of initialOrder.split('|')) {
        const el = byUid.get(id);
        if (el) list.append(el);
      }
      syncLiveNumbers();
    }
    const shouldSettle = !still() && (Math.abs(dy) > 0.5 || Math.abs(dx) > 0.5 || moved);
    cleanup();
    if (shouldSettle) {
      const settleAnim = card.animate(
        [
          { transform: `translate3d(${dx}px, ${dy}px, 0) scale(1.016)` },
          { transform: 'translate3d(0, 0, 0) scale(1)' },
        ],
        { duration: 240, easing: SPRING_SOFT },
      );
      if (commit && moved) {
        void settleAnim.finished.catch(() => undefined).finally(() => onDone(uid));
      }
      return;
    }
    if (commit && moved) onDone(uid);
  };

  const updateDrag = (clientX: number, clientY: number) => {
    lastX = clientX;
    lastY = clientY;
    if (!active) return;
    const currentDy = Number(card.dataset.dy ?? '0');
    let layoutTop = card.getBoundingClientRect().top - currentDy;
    const siblings = cards().filter((el) => el !== card);
    let before: HTMLElement | null = null;
    for (const el of siblings) {
      const r = el.getBoundingClientRect();
      if (clientY < r.top + r.height / 2) {
        before = el;
        break;
      }
    }
    const already = before ? card.nextElementSibling === before : !card.nextElementSibling;
    if (!already) {
      const beforeTops = new Map<HTMLElement, number>(siblings.map((el) => [el, el.getBoundingClientRect().top]));
      if (before) list.insertBefore(card, before);
      else list.append(card);
      syncLiveNumbers();
      cancelSiblingAnimations(siblings);
      for (const el of siblings) {
        const prev = beforeTops.get(el);
        if (prev === undefined) continue;
        const shift = prev - el.getBoundingClientRect().top;
        if (!still() && Math.abs(shift) >= 1) {
          el.animate([{ transform: `translate3d(0, ${shift}px, 0)` }, { transform: 'none' }], {
            duration: 230,
            easing: SPRING_SOFT,
          });
        }
      }
      layoutTop = card.getBoundingClientRect().top - currentDy;
    }
    const dy = clientY - grabOffsetY - layoutTop;
    applyDragTransform(clientX - startX, dy);
  };

  const autoScroll = () => {
    if (!active) return;
    if (scrollHost) {
      const rect = scrollHost.getBoundingClientRect();
      let delta = 0;
      if (lastY < rect.top + EDGE_SCROLL_PX) {
        const t = Math.min(1, (rect.top + EDGE_SCROLL_PX - lastY) / EDGE_SCROLL_PX);
        delta = -EDGE_SCROLL_SPEED * t * t;
      } else if (lastY > rect.bottom - EDGE_SCROLL_PX) {
        const t = Math.min(1, (lastY - (rect.bottom - EDGE_SCROLL_PX)) / EDGE_SCROLL_PX);
        delta = EDGE_SCROLL_SPEED * t * t;
      }
      if (delta) {
        const before = scrollHost.scrollTop;
        scrollHost.scrollTop += delta;
        if (scrollHost.scrollTop !== before) updateDrag(lastX, lastY);
      }
    }
    raf = requestAnimationFrame(autoScroll);
  };

  card.addEventListener('pointerdown', (e: PointerEvent) => {
    if (e.button !== 0 || active || waiting) return;
    const target = e.target as HTMLElement;
    const handle = !!target.closest('.menu-drag-handle');
    if (!handle && target.closest('input, select, textarea, button, label, a')) return;
    waiting = true;
    fromHandle = handle;
    startX = e.clientX;
    startY = e.clientY;
    lastX = e.clientX;
    lastY = e.clientY;
    card.classList.add('sort-arming');
    try {
      card.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic event without pointer capture
    }
    timer = window.setTimeout(() => {
      if (waiting) activate();
    }, handle ? 110 : LONG_PRESS_MS);
  });

  card.addEventListener('pointermove', (e: PointerEvent) => {
    if (waiting) {
      lastX = e.clientX;
      lastY = e.clientY;
      const dist = Math.hypot(e.clientX - startX, e.clientY - startY);
      if (fromHandle && dist >= HANDLE_DRAG_SLOP) {
        e.preventDefault();
        activate();
        return;
      }
      if (!fromHandle && dist > LONG_PRESS_SLOP) {
        waiting = false;
        fromHandle = false;
        window.clearTimeout(timer);
        timer = 0;
        card.classList.remove('sort-arming');
      }
      return;
    }
    if (!active) return;
    e.preventDefault();
    updateDrag(e.clientX, e.clientY);
  });

  card.addEventListener('pointerup', () => finish(true));
  card.addEventListener('pointercancel', () => finish(false));
  card.addEventListener('lostpointercapture', () => finish(active));
}

// ---- Data & actions ----

function selectPanel(s: Scope, panelId: string): void {
  selectedPanelId[s] = panelId;
  const rec = panelsOf(s).find((p) => p.local_id === panelId);
  panelDrafts[s] = rec ? recordToDraft(rec) : emptyPanelDraft();
  targetEditText[s] = '';
  renderWorkspace();
}

async function fetchRemote(silent = false): Promise<void> {
  if (!inHost || loading) return;
  loading = true;
  loadError = '';
  syncTopBar();
  if (!loadedOnce) renderAll();
  const r = await api<MenuPayload>('/api/menu');
  loading = false;
  loadedOnce = true;
  if (r.status === 200 && r.body) {
    configured = !!r.body.configured;
    if (r.body.limits) limits = r.body.limits;
    if (r.body.defaults) defaults = r.body.defaults;
    loadError = r.body.error || '';
    if (r.body.local) {
      c2cPanels = r.body.local.c2cPanels ?? [];
      groupPanels = r.body.local.groupPanels ?? [];
      localMenus = r.body.local.menus ?? [];
    } else if (r.body.remote) {
      // Old gateway: fall back to the QQ records, treated as local panels.
      c2cPanels = (r.body.remote.c2cPanels ?? []).map(remoteAsLocal);
      groupPanels = (r.body.remote.groupPanels ?? []).map(remoteAsLocal);
      localMenus = [];
    }
    if (r.body.remote) {
      menuVersion = r.body.remote.menuVersion ?? 0;
      remotePanelTotal = r.body.remote.totalPanels ?? syncedCount(c2cPanels) + syncedCount(groupPanels);
    } else {
      remotePanelTotal = syncedCount(c2cPanels) + syncedCount(groupPanels);
    }
    if (menuDirty) {
      const rec = localMenus.find((m) => m.local_id === selectedMenuId);
      if (rec) {
        menuPresetSynced = !!rec.synced;
        if (rec.remote_version) menuVersion = rec.remote_version;
      }
    } else {
      const keep =
        localMenus.find((m) => m.local_id === selectedMenuId) ??
        localMenus.find((m) => m.synced) ??
        localMenus[0];
      if (keep) {
        selectedMenuId = keep.local_id;
        menuPresetName = keep.name ?? '';
        menuPresetSynced = !!keep.synced;
        if (keep.remote_version) menuVersion = keep.remote_version;
        menuItems = (keep.menu?.items ?? []).map(normalizeMenuItem);
      } else if (r.body.remote) {
        selectedMenuId = '';
        menuPresetName = '';
        menuPresetSynced = false;
        menuItems = (r.body.remote.menu?.items ?? []).map(normalizeMenuItem);
      } else {
        selectedMenuId = '';
        menuPresetName = '';
        menuPresetSynced = false;
        if (!menuItems.length && defaults) menuItems = defaults.menu.items.map(normalizeMenuItem);
      }
      menuDirty = false;
    }
    for (const s of ['c2c', 'group'] as const) {
      const list = panelsOf(s);
      // Keep unsaved edits across a refresh; only pull the sync link in from the stored record.
      if (panelDrafts[s].dirty) {
        const rec = list.find((p) => p.local_id === panelDrafts[s].localId);
        if (rec) panelDrafts[s].remoteId = rec.remote_panel_id ?? '';
        continue;
      }
      const keep = list.find((p) => p.local_id === selectedPanelId[s]);
      if (keep) {
        panelDrafts[s] = recordToDraft(keep);
      } else if (list.length) {
        selectedPanelId[s] = list[0].local_id;
        panelDrafts[s] = recordToDraft(list[0]);
      } else {
        selectedPanelId[s] = '';
        panelDrafts[s] = emptyPanelDraft();
      }
    }
    if (loadError) {
      if (!silent) toast(loadError);
    } else if (!silent) {
      toast('已从 QQ 开放平台同步最新菜单与指令面板');
    }
  } else {
    loadError = r.body?.error || '读取 QQ 菜单配置失败，请检查网络连接或凭证。';
    if (!silent) toast(loadError);
  }
  syncTopBar();
  renderAll();
}

function validateMenuLocal(): string | null {
  if (menuItems.length > limits.menu.maxItems) {
    return `一级菜单最多 ${limits.menu.maxItems} 项（当前 ${menuItems.length} 项）`;
  }
  for (let i = 0; i < menuItems.length; i++) {
    const it = menuItems[i];
    const name = it.name.trim();
    if (!name) return `第 ${i + 1} 个一级菜单名称不能为空`;
    const u = qqCharUnits(name);
    if (u > limits.menu.nameMaxUnits) return `一级菜单「${name}」名称超出 ${limits.menu.nameMaxUnits} 字符（当前 ${u}）`;
    if (it.type === 'send_message') {
      if (!(it.send_message ?? '').trim()) return `一级菜单「${name}」发送指令不能为空`;
    } else if (it.type === 'link') {
      if (!validHttps(it.link ?? '')) return `一级菜单「${name}」链接必须以 https:// 开头`;
    } else if (it.type === 'switch') {
      if (!(it.switch_id ?? '').trim()) return `开关「${name}」的 switch_id 不能为空`;
    } else if (it.type === 'menu') {
      const subs = it.sub_menu_items ?? [];
      if (!subs.length) return `二级菜单组「${name}」至少需要 1 个子菜单项`;
      if (subs.length > limits.menu.maxSubItems) {
        return `二级菜单组「${name}」最多 ${limits.menu.maxSubItems} 个子菜单项`;
      }
      for (let j = 0; j < subs.length; j++) {
        const sub = subs[j];
        const sn = sub.name.trim();
        if (!sn) return `「${name}」第 ${j + 1} 个子菜单名称不能为空`;
        const su = qqCharUnits(sn);
        if (su > limits.menu.subNameMaxUnits) {
          return `子菜单「${name} / ${sn}」名称超出 ${limits.menu.subNameMaxUnits} 字符（当前 ${su}）`;
        }
        if (sub.type === 'send_message' && !(sub.send_message ?? '').trim()) {
          return `子菜单「${name} / ${sn}」发送指令不能为空`;
        }
        if (sub.type === 'link' && !validHttps(sub.link ?? '')) {
          return `子菜单「${name} / ${sn}」链接必须以 https:// 开头`;
        }
      }
    }
  }
  return null;
}

function validatePanelLocal(s: Scope): string | null {
  const draft = panelDrafts[s];
  if (!draft.items.length) return '指令面板至少需要 1 个指令项；如需清空请删除该面板';
  if (draft.items.length > limits.panel.maxItems) {
    return `单个指令面板最多 ${limits.panel.maxItems} 项（当前 ${draft.items.length} 项）`;
  }
  if (codepointCount(draft.remark.trim()) > limits.panel.remarkMaxChars) {
    return `面板备注最多 ${limits.panel.remarkMaxChars} 个字符`;
  }
  if (!draft.remoteId && draft.targetType === 'specific') {
    const ids = uniqueOpenids(draft.openidsText);
    if (!ids.length) return `指定对象模式请至少填写 1 个${s === 'group' ? '群' : '用户'} OpenID`;
    if (ids.length > limits.panel.maxTargets) {
      return `单次最多关联 ${limits.panel.maxTargets} 个对象（当前 ${ids.length} 个）`;
    }
  }
  for (let i = 0; i < draft.items.length; i++) {
    const it = draft.items[i];
    const name = it.name.trim();
    if (!name) return `第 ${i + 1} 个指令项名称不能为空`;
    const nu = qqCharUnits(name);
    if (nu > limits.panel.nameMaxUnits) return `指令项「${name}」名称超出 ${limits.panel.nameMaxUnits} 字符（当前 ${nu}）`;
    const du = qqCharUnits(it.desc.trim());
    if (du > limits.panel.descMaxUnits) return `指令项「${name}」描述超出 ${limits.panel.descMaxUnits} 字符（当前 ${du}）`;
    if (it.type === 'link' && !validHttps(it.link ?? '')) {
      return `指令项「${name}」链接必须以 https:// 开头`;
    }
  }
  return null;
}

function buildMenuPayloadItems(): Record<string, unknown>[] {
  return menuItems.map((it) => {
    const base: Record<string, unknown> = { type: it.type, name: it.name.trim() };
    if (it.type === 'send_message') base.send_message = (it.send_message ?? '').trim();
    else if (it.type === 'link') base.link = (it.link ?? '').trim();
    else if (it.type === 'switch') {
      base.switch_id = (it.switch_id ?? '').trim();
      base.default = !!it.default;
    } else if (it.type === 'menu') {
      base.sub_menu_items = (it.sub_menu_items ?? []).map((sub) => {
        const sb: Record<string, unknown> = { type: sub.type, name: sub.name.trim() };
        if (sub.type === 'send_message') sb.send_message = (sub.send_message ?? '').trim();
        else sb.link = (sub.link ?? '').trim();
        return sb;
      });
    }
    return base;
  });
}

async function saveLocalMenu(silent = false): Promise<boolean> {
  if (savingMenu || pushingMenu) return false;
  const err = validateMenuLocal();
  if (err) {
    toast(err);
    return false;
  }
  if (codepointCount(menuPresetName.trim()) > 64) {
    toast('菜单方案名称最多 64 个字符');
    return false;
  }
  savingMenu = true;
  renderWorkspace();
  const body: Record<string, unknown> = {
    action: 'save_local_menu',
    name: menuPresetName.trim(),
    menu: { items: buildMenuPayloadItems() },
  };
  if (selectedMenuId) body.local_id = selectedMenuId;
  const r = await api<{ ok?: boolean; local_id?: string; name?: string; error?: string }>('/api/menu', body);
  savingMenu = false;
  if (r.status === 200 && r.body?.ok) {
    if (r.body.local_id) selectedMenuId = r.body.local_id;
    if (r.body.name) menuPresetName = r.body.name;
    menuDirty = false;
    if (!silent) toast(body.local_id ? '自定义菜单方案已保存到网关' : '已保存为新方案，可随时切换并同步到 QQ');
    await fetchRemote(true);
    flashSaved('menu-custom-section');
    return true;
  }
  toast(r.body?.error || '保存自定义菜单方案失败');
  renderWorkspace();
  return false;
}

async function pushMenu(): Promise<void> {
  if (savingMenu || pushingMenu) return;
  if (!configured) {
    toast('当前未登录 QQ 机器人凭证，请先在「设置」页保存凭证后再同步');
    return;
  }
  if (menuDirty || !selectedMenuId) {
    if (!(await saveLocalMenu(true))) return;
  }
  if (!selectedMenuId) return;
  const other = localMenus.find((m) => m.local_id !== selectedMenuId && m.synced);
  if (other) {
    const curName = menuPresetName.trim() || '当前方案';
    const oldName = other.name?.trim() || '当前在线菜单';
    const ok = await confirmDialog(
      `QQ 好友底部自定义菜单同时只能生效一套。同步「${curName}」将替换 QQ 上的「${oldName}」，原方案仍保留在网关本地。继续吗？`,
      '同步并替换',
    );
    if (!ok) return;
  }
  pushingMenu = true;
  renderWorkspace();
  const r = await api<{ ok?: boolean; remote_version?: number; replaced?: boolean; error?: string }>('/api/menu', {
    action: 'push_menu',
    local_id: selectedMenuId,
  });
  pushingMenu = false;
  if (r.status === 200 && r.body?.ok) {
    if (r.body.remote_version) menuVersion = r.body.remote_version;
    toast(r.body.replaced ? '已同步到 QQ（已替换原在线菜单，原方案已保留在本地）' : '好友自定义菜单已同步到 QQ 开放平台');
    await fetchRemote(true);
    flashSaved('menu-custom-section');
  } else {
    toast(r.body?.error || '同步自定义菜单到 QQ 失败');
    renderWorkspace();
  }
}

async function deleteCurrentMenu(): Promise<void> {
  if (!selectedMenuId || savingMenu || pushingMenu) return;
  const where = menuPresetSynced ? '网关本地方案会被删除，且 QQ 侧当前自定义菜单会被清空' : '仅删除网关本地方案（不影响 QQ 侧当前在线菜单）';
  if (!(await confirmDialog(`确定删除自定义菜单方案「${menuPresetName.trim() || '未命名方案'}」吗？${where}。`, '删除方案'))) {
    return;
  }
  savingMenu = true;
  renderWorkspace();
  const r = await api<{ ok?: boolean; clearedRemote?: boolean; error?: string }>('/api/menu', {
    action: 'delete_local_menu',
    local_id: selectedMenuId,
  });
  savingMenu = false;
  if (r.status === 200 && r.body?.ok) {
    selectedMenuId = '';
    menuPresetName = '';
    menuPresetSynced = false;
    menuDirty = false;
    toast(r.body.clearedRemote ? '已删除方案并清空 QQ 侧自定义菜单' : '已删除本地菜单方案');
    await fetchRemote(true);
  } else {
    toast(r.body?.error || '删除菜单方案失败');
    renderWorkspace();
  }
}

/**
 * Persists the editor's panel into the gateway's own library. Local saves need no QQ credentials,
 * so several panels can be kept and edited; syncing one to QQ is an explicit second step.
 * Returns true when the gateway accepted the panel.
 */
async function saveLocalPanel(s: Scope, silent = false): Promise<boolean> {
  if (savingPanel) return false;
  const err = validatePanelLocal(s);
  if (err) {
    toast(err);
    return false;
  }
  const draft = panelDrafts[s];
  savingPanel = true;
  renderWorkspace();
  const body: Record<string, unknown> = {
    action: 'save_local_panel',
    scope: s,
    target_type: draft.targetType,
    remark: draft.remark.trim(),
    items: draft.items.map((it) => {
      const obj: Record<string, unknown> = {
        type: it.type,
        name: it.name.trim(),
        desc: it.desc.trim(),
      };
      if (it.type === 'link') obj.link = (it.link ?? '').trim();
      if (s === 'group') obj.only_admin = !!it.only_admin;
      return obj;
    }),
  };
  if (draft.localId) body.local_id = draft.localId;
  if (draft.targetType === 'specific') {
    body[s === 'group' ? 'group_openids' : 'user_openids'] = uniqueOpenids(draft.openidsText);
  }
  const r = await api<{ ok?: boolean; local_id?: string; remote_panel_id?: string; error?: string }>('/api/menu', body);
  savingPanel = false;
  if (r.status === 200 && r.body?.ok) {
    if (r.body.local_id) selectedPanelId[s] = r.body.local_id;
    draft.dirty = false;
    if (!silent) toast(draft.localId ? '面板已保存到网关（本地）' : '已保存为网关本地面板，可继续新建其他面板');
    await fetchRemote(true);
    flashSaved(`menu-panel-${s}`);
    return true;
  }
  toast(r.body?.error || '保存到网关失败');
  renderWorkspace();
  return false;
}

async function pushPanel(s: Scope): Promise<void> {
  if (savingPanel || pushingPanel) return;
  if (!configured) {
    toast('当前未登录 QQ 机器人凭证，请先在「设置」页保存凭证后再同步');
    return;
  }
  if (panelDrafts[s].dirty || !panelDrafts[s].localId) {
    if (!(await saveLocalPanel(s, true))) return;
  }
  const draft = panelDrafts[s];
  if (!draft.localId) return;
  const other = panelsOf(s).find(
    (p) => p.local_id !== draft.localId && p.target_type === 'all' && !!p.remote_panel_id,
  );
  if (draft.targetType === 'all' && other) {
    const name = draft.remark.trim() || '当前面板';
    const oldName = other.panel?.remark?.trim() || '另一个全局面板';
    const ok = await confirmDialog(
      `QQ 同一场景只保留一个全局面板。同步「${name}」会替换 QQ 上的「${oldName}」，其余本地面板仍会保留。继续吗？`,
      '同步并替换',
    );
    if (!ok) return;
  }
  pushingPanel = true;
  renderWorkspace();
  const r = await api<{ ok?: boolean; replaced?: boolean; error?: string }>('/api/menu', {
    action: 'push_panel',
    local_id: draft.localId,
  });
  pushingPanel = false;
  if (r.status === 200 && r.body?.ok) {
    toast(r.body.replaced ? '已同步到 QQ（已替换该场景的全局面板）' : '已同步到 QQ 开放平台');
    await fetchRemote(true);
    flashSaved(`menu-panel-${s}`);
  } else {
    toast(r.body?.error || '同步面板到 QQ 失败');
    renderWorkspace();
  }
}

async function deleteCurrentPanel(s: Scope): Promise<void> {
  const id = panelDrafts[s].localId;
  if (!id || savingPanel || pushingPanel) return;
  const remote = panelDrafts[s].remoteId;
  const where = remote ? '网关本地记录和 QQ 侧面板都会删除' : '只删除网关本地记录（尚未同步到 QQ）';
  if (!(await confirmDialog(`确定删除该${s === 'group' ? '群聊' : '好友'}指令面板吗？${where}。`, '删除面板'))) {
    return;
  }
  savingPanel = true;
  renderWorkspace();
  const r = await api<{ ok?: boolean; error?: string }>('/api/menu', { action: 'delete_local_panel', local_id: id, scope: s });
  savingPanel = false;
  if (r.status === 200 && r.body?.ok) {
    selectedPanelId[s] = '';
    toast(remote ? '已删除本地面板并从 QQ 移除' : '已删除本地面板');
    await fetchRemote(true);
  } else {
    toast(r.body?.error || '删除面板失败');
    renderWorkspace();
  }
}

async function updatePanelTargets(s: Scope, op: 'add' | 'delete'): Promise<void> {
  const id = panelDrafts[s].remoteId;
  if (!id) {
    toast('该面板尚未同步到 QQ，请先「同步到 QQ」后再增删关联对象');
    return;
  }
  if (savingPanel) return;
  const ids = uniqueOpenids(targetEditText[s]);
  if (!ids.length) {
    toast(`请先输入要${op === 'add' ? '添加' : '移除'}的${s === 'group' ? '群' : '用户'} OpenID`);
    return;
  }
  if (ids.length > limits.panel.maxTargets) {
    toast(`单次最多操作 ${limits.panel.maxTargets} 个 OpenID`);
    return;
  }
  savingPanel = true;
  renderWorkspace();
  const r = await api<{ ok?: boolean; error?: string }>('/api/menu', {
    action: 'panel_targets',
    panel_id: id,
    scope: s,
    op,
    openids: ids,
  });
  savingPanel = false;
  if (r.status === 200 && r.body?.ok) {
    targetEditText[s] = '';
    toast(op === 'add' ? `已关联 ${ids.length} 个对象` : `已移除 ${ids.length} 个关联对象`);
  } else {
    toast(r.body?.error || '更新关联对象失败');
  }
  renderWorkspace();
}

function moveItem<T>(arr: T[], idx: number, dir: -1 | 1): void {
  const next = idx + dir;
  if (next < 0 || next >= arr.length) return;
  const tmp = arr[idx];
  arr[idx] = arr[next];
  arr[next] = tmp;
}

function counterPill(used: number, max: number): HTMLElement {
  const over = used > max;
  return h('span', { class: `menu-counter${over ? ' over' : ''}` }, `${used}/${max}`);
}

function updateCounter(el: HTMLElement, used: number, max: number): void {
  const wasOver = el.classList.contains('over');
  const nowOver = used > max;
  el.textContent = `${used}/${max}`;
  el.classList.toggle('over', nowOver);
  if (nowOver && !wasOver) shakeCounter(el);
}

// ---- Themed dropdown (the native <select> popup cannot follow the glass theme) ----

interface DropdownOption {
  value: string;
  label: string;
}

let closeDropdown: ((instant?: boolean) => void) | null = null;

function closeOpenDropdown(instant = false): void {
  closeDropdown?.(instant);
  closeDropdown = null;
}

function dropdown(opts: {
  value: string;
  options: DropdownOption[];
  onchange: (value: string) => void;
  disabled?: boolean;
  ariaLabel?: string;
}): HTMLElement {
  const root = h('div', { class: 'menu-dropdown' });
  const labelEl = h('span', { class: 'menu-dropdown-label' });
  labelEl.textContent = opts.options.find((o) => o.value === opts.value)?.label ?? '';
  const btn = h(
    'button',
    {
      type: 'button',
      class: 'menu-dropdown-btn',
      'aria-haspopup': 'listbox',
      'aria-expanded': 'false',
      'aria-label': opts.ariaLabel,
      disabled: opts.disabled,
    },
    labelEl,
    h('span', { class: 'menu-dropdown-caret', 'aria-hidden': 'true' }),
  );
  let pop: HTMLElement | null = null;

  const position = () => {
    if (!pop) return;
    const rect = btn.getBoundingClientRect();
    if (rect.bottom < -8 || rect.top > window.innerHeight + 8) {
      close(true);
      return;
    }
    const width = Math.min(Math.max(rect.width, 168), 300, window.innerWidth - 16);
    pop.style.width = `${width}px`;
    const roomBelow = window.innerHeight - rect.bottom - 10;
    const roomAbove = rect.top - 10;
    const openUp = roomBelow < 200 && roomAbove > roomBelow;
    pop.style.maxHeight = `${Math.min(280, Math.max(120, openUp ? roomAbove : roomBelow))}px`;
    const height = pop.offsetHeight;
    pop.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
    pop.style.top = openUp ? `${Math.max(8, rect.top - height - 6)}px` : `${rect.bottom + 6}px`;
    pop.dataset.side = openUp ? 'top' : 'bottom';
  };

  const close = (instant = false) => {
    document.removeEventListener('pointerdown', onDocPointer, true);
    document.removeEventListener('keydown', onKeys, true);
    window.removeEventListener('resize', position);
    window.removeEventListener('scroll', onScroll, true);
    btn.setAttribute('aria-expanded', 'false');
    const closing = pop;
    pop = null;
    if (closeDropdown === close) closeDropdown = null;
    if (!closing) return;
    if (instant || still()) {
      closing.remove();
      return;
    }
    const dy = closing.dataset.side === 'top' ? 5 : -5;
    closing.style.pointerEvents = 'none';
    const anim = closing.animate(
      [
        { opacity: 1, transform: 'none' },
        { opacity: 0, transform: `translateY(${dy}px) scale(0.97)` },
      ],
      { duration: 140, easing: EASE_IN, fill: 'forwards' },
    );
    void anim.finished.catch(() => undefined).finally(() => closing.remove());
  };

  const choose = (value: string) => {
    close(false);
    btn.focus({ preventScroll: true });
    if (value !== opts.value) opts.onchange(value);
  };

  const move = (dir: 1 | -1) => {
    if (!pop) return;
    const rows = Array.from(pop.querySelectorAll<HTMLElement>('.menu-dropdown-opt'));
    if (!rows.length) return;
    const index = rows.indexOf(document.activeElement as HTMLElement);
    rows[(index + dir + rows.length) % rows.length]?.focus();
  };

  const onKeys = (e: KeyboardEvent) => {
    if (!pop) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
      btn.focus({ preventScroll: true });
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      move(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      move(-1);
    } else if (e.key === 'Tab') {
      close();
    }
  };

  const onDocPointer = (e: PointerEvent) => {
    const target = e.target as Node;
    if (!root.contains(target) && !pop?.contains(target)) close();
  };

  const onScroll = (e: Event) => {
    if (pop && e.target instanceof Node && pop.contains(e.target)) return;
    position();
  };

  const open = () => {
    if (pop || opts.disabled) return;
    closeOpenDropdown();
    pop = h('div', { class: 'menu-dropdown-pop', role: 'listbox', 'aria-label': opts.ariaLabel });
    for (const option of opts.options) {
      const selected = option.value === opts.value;
      pop.append(
        h(
          'button',
          {
            type: 'button',
            class: `menu-dropdown-opt${selected ? ' selected' : ''}`,
            role: 'option',
            'aria-selected': String(selected),
            onclick: (e: Event) => {
              e.stopPropagation();
              choose(option.value);
            },
          },
          h('span', { class: 'menu-dropdown-opt-label' }, option.label),
          h('span', { class: 'menu-dropdown-check', 'aria-hidden': 'true' }, '✓'),
        ),
      );
    }
    document.body.append(pop);
    position();
    btn.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', onDocPointer, true);
    document.addEventListener('keydown', onKeys, true);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', onScroll, true);
    closeDropdown = close;
    const current =
      pop.querySelector<HTMLElement>('.menu-dropdown-opt.selected') ??
      pop.querySelector<HTMLElement>('.menu-dropdown-opt');
    // Focus after the opening click settles; programmatic clicks do not focus the trigger by themselves.
    window.setTimeout(() => current?.focus({ preventScroll: true }), 0);
  };

  btn.addEventListener('click', () => {
    if (pop) close();
    else open();
  });
  btn.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      if (!pop) open();
      else move(e.key === 'ArrowDown' ? 1 : -1);
    }
  });

  root.append(btn);
  return root;
}

// ---- Rendering: Top bar & Scene Switcher ----

function syncTopBar(): void {
  if (!quotaBadge) return;
  btnRefresh.disabled = loading || !inHost;
  btnRefresh.textContent = loading ? '同步中…' : '从 QQ 刷新';
  if (!loadedOnce && loading) {
    quotaBadge.textContent = '正在读取远端配置…';
    quotaBadge.className = 'menu-quota';
  } else if (!configured) {
    quotaBadge.textContent = `本地面板 ${localPanelCount()} 个 · 未登录 QQ`;
    quotaBadge.className = 'menu-quota warn';
  } else {
    const full = remotePanelTotal >= limits.panel.maxTotalPanels;
    quotaBadge.textContent = `本地面板 ${localPanelCount()} 个 · QQ ${remotePanelTotal}/${limits.panel.maxTotalPanels}`;
    quotaBadge.className = `menu-quota${full ? ' warn' : ''}`;
  }
}

interface SceneBarDom {
  lens: HTMLElement;
  c2cCard: HTMLElement;
  grpCard: HTMLElement;
  c2cTitle: HTMLElement;
  grpTitle: HTMLElement;
  c2cDot: HTMLElement;
  grpDot: HTMLElement;
  c2cStat1: HTMLElement;
  c2cStat2: HTMLElement;
  grpStat1: HTMLElement;
}

let sceneBarDom: SceneBarDom | null = null;
let sceneLensAnim: Animation | null = null;
let sceneLensReady = false;
let sceneBarResizeObs: ResizeObserver | null = null;

function ensureSceneBarDom(): SceneBarDom {
  if (sceneBarDom && sceneBarDom.c2cCard.isConnected) return sceneBarDom;
  const lens = h('div', { class: 'menu-scene-lens', 'aria-hidden': 'true' });
  const c2cDot = h('span', { class: 'menu-scene-dot', 'aria-hidden': 'true' });
  const c2cTitle = h('span', { class: 'menu-scene-name', 'data-text': '好友场景' }, '好友场景');
  const c2cStat1 = h('span', { class: 'menu-stat-chip' }, '');
  const c2cStat2 = h('span', { class: 'menu-stat-chip' }, '');
  const c2cCard = h(
    'button',
    {
      type: 'button',
      class: 'menu-scene-card',
      'aria-pressed': 'false',
      onclick: () => switchScene('c2c'),
    },
    h('div', { class: 'menu-scene-head' }, c2cDot, c2cTitle, h('span', { class: 'menu-scene-tag' }, '私聊 C2C')),
    h('div', { class: 'menu-scene-stats' }, c2cStat1, c2cStat2),
  );

  const grpDot = h('span', { class: 'menu-scene-dot', 'aria-hidden': 'true' });
  const grpTitle = h('span', { class: 'menu-scene-name', 'data-text': '群聊场景' }, '群聊场景');
  const grpStat1 = h('span', { class: 'menu-stat-chip' }, '');
  const grpCard = h(
    'button',
    {
      type: 'button',
      class: 'menu-scene-card',
      'aria-pressed': 'false',
      onclick: () => switchScene('group'),
    },
    h('div', { class: 'menu-scene-head' }, grpDot, grpTitle, h('span', { class: 'menu-scene-tag' }, '群内 @机器人')),
    h('div', { class: 'menu-scene-stats' }, grpStat1, h('span', { class: 'menu-stat-chip' }, '支持仅管理员 · 指定群灰度')),
  );

  sceneBarEl.replaceChildren(lens, c2cCard, grpCard);
  sceneLensReady = false;
  sceneBarDom = { lens, c2cCard, grpCard, c2cTitle, grpTitle, c2cDot, grpDot, c2cStat1, c2cStat2, grpStat1 };
  if (typeof ResizeObserver !== 'undefined') {
    sceneBarResizeObs?.disconnect();
    sceneBarResizeObs = new ResizeObserver(() => positionSceneLens(true));
    sceneBarResizeObs.observe(sceneBarEl);
  }
  return sceneBarDom;
}

function positionSceneLens(instant: boolean): void {
  if (!sceneBarEl || !sceneBarDom) return;
  const { lens, c2cCard, grpCard, c2cDot, grpDot } = sceneBarDom;
  const target = scene === 'c2c' ? c2cCard : grpCard;
  const tx = target.offsetLeft;
  const ty = target.offsetTop;
  const tw = target.offsetWidth;
  const th = target.offsetHeight;
  if (tw === 0 || th === 0) return;

  const wasReady = sceneLensReady;
  const barRect = sceneBarEl.getBoundingClientRect();
  const prevRect = wasReady ? lens.getBoundingClientRect() : null;
  const fx = prevRect ? prevRect.left - barRect.left : tx;
  const fy = prevRect ? prevRect.top - barRect.top : ty;
  const fw = prevRect && prevRect.width > 0 ? prevRect.width : tw;
  const fh = prevRect && prevRect.height > 0 ? prevRect.height : th;

  sceneLensAnim?.cancel();
  sceneLensAnim = null;

  lens.style.width = `${tw}px`;
  lens.style.height = `${th}px`;
  lens.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;
  sceneLensReady = true;
  lens.classList.add('ready');
  sceneBarEl.classList.add('has-lens');

  const moved = Math.abs(fx - tx) > 2 || Math.abs(fy - ty) > 2;
  if (instant || !wasReady || !moved || still()) return;

  const baseShadow = getComputedStyle(lens).boxShadow;
  const horizontal = Math.abs(tx - fx) >= Math.abs(ty - fy);
  const stretch = horizontal ? 'scaleX(1.032) scaleY(0.978)' : 'scaleX(0.982) scaleY(1.032)';
  const midX = (fx + tx) / 2;
  const midY = (fy + ty) / 2;
  const sx = fw / tw;
  const sy = fh / th;

  sceneLensAnim = lens.animate(
    [
      { transform: `translate3d(${fx}px, ${fy}px, 0) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`, boxShadow: baseShadow },
      {
        transform: `translate3d(${midX.toFixed(1)}px, ${midY.toFixed(1)}px, 0) ${stretch}`,
        boxShadow: `${baseShadow}, -3px 0 0 rgba(0, 229, 255, 0.55), 3px 0 0 rgba(255, 40, 190, 0.55)`,
        offset: 0.36,
      },
      { transform: `translate3d(${tx}px, ${ty}px, 0)`, boxShadow: baseShadow },
    ],
    { duration: 360, easing: SPRING_SOFT },
  );
  void sceneLensAnim.finished.catch(() => undefined).finally(() => {
    sceneLensAnim = null;
  });

  for (const old of sceneBarEl.querySelectorAll('.shard, .beam')) old.remove();
  beam(sceneBarEl, fx + fw / 2, tx + tw / 2, (fy + fh / 2 + ty + th / 2) / 2, 18, 130);
  shards(sceneBarEl, tx, ty, tw, th, 'out', 85, 9);
  const dot = scene === 'c2c' ? c2cDot : grpDot;
  dot.animate(
    [
      { transform: 'scale(0.5)', opacity: 0.45 },
      { transform: 'scale(1.42)', opacity: 1, offset: 0.55 },
      { transform: 'scale(1.2)', opacity: 1 },
    ],
    { duration: 360, delay: 40, easing: SPRING_SOFT },
  );
}

function renderSceneBar(instantLens = true): void {
  if (!sceneBarEl) return;
  const sdom = ensureSceneBarDom();
  const c2cActive = scene === 'c2c';
  sdom.c2cCard.classList.toggle('active', c2cActive);
  sdom.c2cCard.setAttribute('aria-pressed', String(c2cActive));
  sdom.grpCard.classList.toggle('active', !c2cActive);
  sdom.grpCard.setAttribute('aria-pressed', String(!c2cActive));
  setTextIfChanged(sdom.c2cStat1, `菜单方案 ${localMenus.length} 套 · ${menuItems.length}/${limits.menu.maxItems} 项`);
  setTextIfChanged(sdom.c2cStat2, `好友面板 ${c2cPanels.length} 个 · QQ ${syncedCount(c2cPanels)}`);
  setTextIfChanged(sdom.grpStat1, `群聊面板 ${groupPanels.length} 个 · QQ ${syncedCount(groupPanels)}`);
  positionSceneLens(instantLens);
}

// ---- Rendering: C2C Custom Menu Editor ----

function renderCustomMenuSection(): HTMLElement {
  const count = menuItems.length;
  const max = limits.menu.maxItems;
  const busy = savingMenu || pushingMenu;

  const presetTabs = h('div', { class: 'menu-panel-pills' });
  localMenus.forEach((rec, i) => {
    const label = rec.name?.trim() || `菜单方案 #${i + 1}`;
    const synced = !!rec.synced;
    presetTabs.append(
      h(
        'button',
        {
          type: 'button',
          class: `menu-pill${selectedMenuId === rec.local_id ? ' active' : ''}`,
          'aria-pressed': String(selectedMenuId === rec.local_id),
          onclick: () => switchMenuPreset(rec.local_id),
        },
        label,
        h('span', { class: `menu-pill-tag ${synced ? 'synced' : 'local'}` }, synced ? 'QQ' : '本地'),
      ),
    );
  });
  presetTabs.append(
    h(
      'button',
      {
        type: 'button',
        class: `menu-pill menu-pill-new${selectedMenuId === '' ? ' active' : ''}`,
        'aria-pressed': String(selectedMenuId === ''),
        title: '新建一套自定义菜单预设（保存到网关后可随时切换并同步到 QQ）',
        onclick: () => switchMenuPreset(''),
      },
      '+ 新建方案',
    ),
  );

  const nameCounter = counterPill(codepointCount(menuPresetName), 64);
  const presetNameInput = h('input', {
    type: 'text',
    class: 'menu-input',
    value: menuPresetName,
    placeholder: '方案名称（如：日常全模型 / 极简模式，仅本地展示）',
    oninput: (e: Event) => {
      menuPresetName = (e.target as HTMLInputElement).value;
      menuDirty = true;
      updateCounter(nameCounter, codepointCount(menuPresetName), 64);
    },
  });

  const metaBox = h(
    'div',
    { class: 'menu-panel-meta' },
    h(
      'div',
      { class: 'menu-meta-row' },
      h('label', null, '方案名称'),
      h('div', { class: 'menu-field-box menu-field-grow' }, presetNameInput, nameCounter),
    ),
    h(
      'div',
      { class: 'menu-meta-row menu-meta-status' },
      h('label', null, '同步状态'),
      selectedMenuId
        ? h('code', { class: 'selectable menu-panel-id' }, selectedMenuId.slice(0, 8))
        : h('span', { class: 'menu-pill-tag local' }, '未保存的新方案'),
      menuPresetSynced
        ? h('span', { class: 'menu-pill-tag synced' }, menuVersion ? `QQ 已同步 v${menuVersion}` : 'QQ 已同步')
        : h('span', { class: 'menu-pill-tag local' }, '仅保存在网关本地'),
      menuDirty ? h('span', { class: 'menu-dirty-dot' }, '有未保存修改') : null,
    ),
  );

  const btnFill = h(
    'button',
    {
      type: 'button',
      class: 'ghost small',
      disabled: !defaults || busy,
      onclick: () => {
        if (!defaults) return;
        menuItems = clone(defaults.menu.items).map(normalizeMenuItem);
        if (!menuPresetName.trim()) menuPresetName = '全模型推荐菜单';
        menuDirty = true;
        previewOpenGroupUid = '';
        toast('已填充推荐菜单（含 Gemini / Claude / DeepSeek 与常用指令），点击「保存到网关」或「同步到 QQ」生效');
        renderAll();
      },
    },
    '填充推荐',
  );
  const btnAdd = h(
    'button',
    {
      type: 'button',
      class: 'small',
      disabled: count >= max || busy,
      onclick: () => {
        if (menuItems.length >= max) return;
        const uid = nextUid();
        menuItems.push({ _uid: uid, type: 'send_message', name: '', send_message: '/' });
        menuDirty = true;
        renderSceneBar();
        renderWorkspace();
        animateNewRow(uid, true);
      },
    },
    '+ 添加菜单项',
  );
  const btnClear = h(
    'button',
    {
      type: 'button',
      class: 'ghost small danger',
      disabled: !count || busy,
      onclick: () => {
        menuItems = [];
        menuDirty = true;
        previewOpenGroupUid = '';
        renderAll();
      },
    },
    '清空项',
  );
  const btnDeletePreset = selectedMenuId
    ? h(
        'button',
        {
          type: 'button',
          class: 'ghost small danger',
          disabled: busy,
          onclick: () => void deleteCurrentMenu(),
        },
        '删除方案',
      )
    : null;
  const btnPush = h(
    'button',
    {
      type: 'button',
      class: 'ghost small',
      disabled: busy || !configured,
      title: configured ? '将该自定义菜单方案推送到 QQ（替换当前在线底部菜单）' : '请先登录 QQ 机器人凭证',
      onclick: () => void pushMenu(),
    },
    pushingMenu ? '同步中…' : menuPresetSynced ? '同步更新到 QQ' : '同步到 QQ',
  );
  const btnSave = h(
    'button',
    {
      type: 'button',
      class: 'primary small',
      disabled: busy,
      onclick: () => void saveLocalMenu(),
    },
    savingMenu ? '保存中…' : menuDirty ? '保存到网关 *' : '保存到网关',
  );

  const list = h('div', { class: 'menu-items' });
  if (!menuItems.length) {
    list.append(
      h(
        'div',
        { class: 'menu-empty' },
        '当前好友底部自定义菜单为空。点击「+ 添加菜单项」手动添加，或点「填充推荐」一键载入模型与常用快捷指令。',
      ),
    );
  } else {
    menuItems.forEach((item, idx) => {
      const uid = (item._uid ??= nextUid());
      const nameCounter = counterPill(qqCharUnits(item.name), limits.menu.nameMaxUnits);
      const nameInput = h('input', {
        type: 'text',
        class: 'menu-input',
        value: item.name,
        placeholder: '名称（≤10字符）',
        oninput: (e: Event) => {
          item.name = (e.target as HTMLInputElement).value;
          menuDirty = true;
          updateCounter(nameCounter, qqCharUnits(item.name), limits.menu.nameMaxUnits);
          syncPreview(uid);
        },
      });
      const typeSelect = dropdown({
        value: item.type,
        ariaLabel: '菜单项类型',
        options: [
          { value: 'send_message', label: '发送指令' },
          { value: 'menu', label: '二级菜单' },
          { value: 'link', label: '跳转链接' },
          { value: 'switch', label: '开关' },
        ],
        onchange: (value) => {
          const nextType = value as MenuTopType;
          item.type = nextType;
          if (nextType === 'menu' && (!item.sub_menu_items || !item.sub_menu_items.length)) {
            item.sub_menu_items = [{ _uid: nextUid(), type: 'send_message', name: '', send_message: '/' }];
            collapsedGroups.delete(uid);
          }
          menuDirty = true;
          renderWorkspace();
        },
      });

      const valueSlot = h('div', { class: 'menu-value-slot' });
      if (item.type === 'send_message') {
        valueSlot.append(
          h('input', {
            type: 'text',
            class: 'menu-input',
            value: item.send_message ?? '',
            placeholder: '点击发送的指令，如 /status',
            oninput: (e: Event) => {
              item.send_message = (e.target as HTMLInputElement).value;
              menuDirty = true;
              syncPreview(uid);
            },
          }),
        );
      } else if (item.type === 'link') {
        valueSlot.append(
          h('input', {
            type: 'text',
            class: 'menu-input',
            value: item.link ?? '',
            placeholder: '跳转地址（必须以 https:// 开头）',
            oninput: (e: Event) => {
              item.link = (e.target as HTMLInputElement).value;
              menuDirty = true;
              syncPreview(uid);
            },
          }),
        );
      } else if (item.type === 'switch') {
        const chk = h('input', {
          type: 'checkbox',
          checked: !!item.default,
          onchange: (e: Event) => {
            item.default = (e.target as HTMLInputElement).checked;
            menuDirty = true;
            syncPreview(uid);
          },
        });
        valueSlot.append(
          h('input', {
            type: 'text',
            class: 'menu-input',
            value: item.switch_id ?? '',
            placeholder: 'switch_id（如 search）',
            oninput: (e: Event) => {
              item.switch_id = (e.target as HTMLInputElement).value;
              menuDirty = true;
              syncPreview(uid);
            },
          }),
          h('label', { class: 'menu-switch' }, chk, h('span', { class: 'menu-switch-track' }), h('span', null, '默认开')),
        );
      } else {
        const subs = item.sub_menu_items ?? [];
        const isCollapsed = collapsedGroups.has(uid);
        valueSlot.append(
          h(
            'button',
            {
              type: 'button',
              class: 'ghost small menu-collapse-btn',
              onclick: () => toggleSubmenuGroup(uid),
            },
            h('span', { class: `menu-chevron${isCollapsed ? '' : ' open'}` }, '▸'),
            `${subs.length} / ${limits.menu.maxSubItems} 个子菜单`,
          ),
        );
      }

      const controls = h(
        'div',
        { class: 'menu-row-actions' },
        h(
          'button',
          {
            type: 'button',
            class: 'ghost small icon-btn',
            title: '上移',
            disabled: idx === 0,
            onclick: () => {
              const before = capturePositions(editorColEl, '#menu-custom-section .menu-item-card');
              moveItem(menuItems, idx, -1);
              menuDirty = true;
              renderWorkspace();
              playFlip(editorColEl, '#menu-custom-section .menu-item-card', before);
            },
          },
          '↑',
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'ghost small icon-btn',
            title: '下移',
            disabled: idx === menuItems.length - 1,
            onclick: () => {
              const before = capturePositions(editorColEl, '#menu-custom-section .menu-item-card');
              moveItem(menuItems, idx, 1);
              menuDirty = true;
              renderWorkspace();
              playFlip(editorColEl, '#menu-custom-section .menu-item-card', before);
            },
          },
          '↓',
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'ghost small icon-btn danger',
            title: '删除此菜单项',
            'aria-label': '删除此菜单项',
            onclick: () => {
              animateRemoveRow(uid, () => {
                const pos = menuItems.findIndex((m) => m._uid === uid);
                if (pos >= 0) menuItems.splice(pos, 1);
                if (previewOpenGroupUid === uid) previewOpenGroupUid = '';
                menuDirty = true;
                renderAll();
              });
            },
          },
          '×',
        ),
      );

      const card = h(
        'div',
        { class: 'menu-item-card menu-draggable', 'data-uid': uid, title: '拖动左侧手柄或长按卡片调整顺序' },
        h(
          'div',
          { class: 'menu-top-grid' },
          makeDragIndexBadge(idx + 1),
          h('div', { class: 'menu-field-box' }, nameInput, nameCounter),
          typeSelect,
          valueSlot,
          controls,
        ),
      );

      if (item.type === 'menu' && !collapsedGroups.has(uid)) {
        const subs = (item.sub_menu_items ??= []);
        const subWrap = h('div', { class: 'menu-sub-list' });
        subs.forEach((sub, sIdx) => {
          const suid = (sub._uid ??= nextUid());
          const sc = counterPill(qqCharUnits(sub.name), limits.menu.subNameMaxUnits);
          const sName = h('input', {
            type: 'text',
            class: 'menu-input',
            value: sub.name,
            placeholder: '子菜单名（≤14字符）',
            oninput: (e: Event) => {
              sub.name = (e.target as HTMLInputElement).value;
              menuDirty = true;
              updateCounter(sc, qqCharUnits(sub.name), limits.menu.subNameMaxUnits);
              syncPreview(previewOpenGroupUid === uid ? suid : uid);
            },
          });
          const sType = dropdown({
            value: sub.type,
            ariaLabel: '子菜单类型',
            options: [
              { value: 'send_message', label: '发送指令' },
              { value: 'link', label: '跳转链接' },
            ],
            onchange: (value) => {
              sub.type = value as MenuSubType;
              menuDirty = true;
              renderWorkspace();
            },
          });
          const sVal = h('input', {
            type: 'text',
            class: 'menu-input',
            value: sub.type === 'link' ? sub.link ?? '' : sub.send_message ?? '',
            placeholder: sub.type === 'link' ? 'https://...' : '如 /model neon',
            oninput: (e: Event) => {
              const v = (e.target as HTMLInputElement).value;
              if (sub.type === 'link') sub.link = v;
              else sub.send_message = v;
              menuDirty = true;
              syncPreview(previewOpenGroupUid === uid ? suid : uid);
            },
          });
          subWrap.append(
            h(
              'div',
              { class: 'menu-sub-grid', 'data-uid': suid },
              h('span', { class: 'menu-sub-bullet' }, `${idx + 1}.${sIdx + 1}`),
              h('div', { class: 'menu-field-box' }, sName, sc),
              sType,
              sVal,
              h(
                'div',
                { class: 'menu-row-actions' },
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'ghost small icon-btn',
                    title: '上移',
                    disabled: sIdx === 0,
                    onclick: () => {
                      const before = capturePositions(editorColEl, `[data-uid="${uid}"] .menu-sub-grid`);
                      moveItem(subs, sIdx, -1);
                      menuDirty = true;
                      renderWorkspace();
                      playFlip(editorColEl, `[data-uid="${uid}"] .menu-sub-grid`, before);
                    },
                  },
                  '↑',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'ghost small icon-btn',
                    title: '下移',
                    disabled: sIdx === subs.length - 1,
                    onclick: () => {
                      const before = capturePositions(editorColEl, `[data-uid="${uid}"] .menu-sub-grid`);
                      moveItem(subs, sIdx, 1);
                      menuDirty = true;
                      renderWorkspace();
                      playFlip(editorColEl, `[data-uid="${uid}"] .menu-sub-grid`, before);
                    },
                  },
                  '↓',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'ghost small icon-btn danger',
                    title: '删除此子菜单',
                    'aria-label': '删除此子菜单',
                    onclick: () => {
                      animateRemoveRow(suid, () => {
                        const pos = subs.findIndex((x) => x._uid === suid);
                        if (pos >= 0) subs.splice(pos, 1);
                        menuDirty = true;
                        renderWorkspace();
                      });
                    },
                  },
                  '×',
                ),
              ),
            ),
          );
        });
        subWrap.append(
          h(
            'div',
            { class: 'menu-sub-foot' },
            h(
              'button',
              {
                type: 'button',
                class: 'ghost small',
                disabled: subs.length >= limits.menu.maxSubItems,
                onclick: () => {
                  if (subs.length >= limits.menu.maxSubItems) return;
                  const suid = nextUid();
                  subs.push({ _uid: suid, type: 'send_message', name: '', send_message: '/' });
                  menuDirty = true;
                  renderWorkspace();
                  animateNewRow(suid, true);
                },
              },
              `+ 添加子菜单（${subs.length}/${limits.menu.maxSubItems}）`,
            ),
            h('span', { class: 'menu-hint-inline' }, '仅支持发送指令或 https 链接，不可继续嵌套'),
          ),
        );
        card.append(subWrap);
      }

      list.append(card);
      makeCommandCardSortable(list, card, () => {
        const byUid = new Map(menuItems.map((m) => [m._uid!, m]));
        const ordered = Array.from(list.querySelectorAll<HTMLElement>(':scope > .menu-item-card'))
          .map((el) => byUid.get(el.dataset.uid ?? ''))
          .filter((m): m is TopMenuItem => !!m);
        if (ordered.length !== menuItems.length) return;
        menuItems = ordered;
        menuDirty = true;
        renderWorkspace();
      });
    });
  }

  const colHead = count
    ? h(
        'div',
        { class: 'menu-col-head menu-top-grid', 'aria-hidden': 'true' },
        h('span', null, '#'),
        h('span', null, '按钮名称'),
        h('span', null, '类型'),
        h('span', null, '触发指令 / 链接 / 子菜单'),
        h('span', { class: 'menu-col-head-right' }, '排序与操作'),
      )
    : null;

  return h(
    'section',
    { class: 'menu-sheet', id: 'menu-custom-section' },
    h(
      'div',
      { class: 'sheet-head menu-sheet-head' },
      h(
        'div',
        { class: 'menu-sheet-title' },
        h('h2', null, '自定义菜单'),
        counterPill(count, max),
        menuPresetSynced && menuVersion ? h('span', { class: 'menu-ver-tag' }, `QQ v${menuVersion}`) : null,
      ),
      h(
        'div',
        { class: 'sheet-actions menu-toolbar' },
        btnFill,
        btnAdd,
        btnClear,
        btnDeletePreset,
        h('span', { class: 'menu-toolbar-sep', 'aria-hidden': 'true' }),
        btnPush,
        btnSave,
      ),
    ),
    h(
      'div',
      { class: 'menu-limit-strip' },
      h('span', null, `一级 ≤ ${limits.menu.maxItems} 项（名称 ≤ ${limits.menu.nameMaxUnits} 字符）`),
      h('span', null, `二级 ≤ ${limits.menu.maxSubItems} 项（名称 ≤ ${limits.menu.subNameMaxUnits} 字符）`),
      h('span', null, '支持多套本地预设切换，同步后覆盖 QQ 好友底部菜单'),
    ),
    presetTabs,
    metaBox,
    colHead,
    list,
  );
}

// ---- Rendering: C2C / Group Command Panel Editor ----

function renderPanelSection(s: Scope): HTMLElement {
  const isGroup = s === 'group';
  const records = panelsOf(s);
  const draft = panelDrafts[s];

  const panelTabs = h('div', { class: 'menu-panel-pills' });
  records.forEach((rec, i) => {
    const label = rec.panel?.remark?.trim() || `${isGroup ? '群聊' : '好友'}面板 #${i + 1}`;
    const scopeTag = rec.target_type === 'specific' ? '指定对象' : '全局';
    const synced = !!rec.remote_panel_id;
    panelTabs.append(
      h(
        'button',
        {
          type: 'button',
          class: `menu-pill${draft.localId === rec.local_id ? ' active' : ''}`,
          'aria-pressed': String(draft.localId === rec.local_id),
          onclick: () => switchPanel(s, rec.local_id),
        },
        label,
        h('span', { class: 'menu-pill-tag' }, scopeTag),
        h('span', { class: `menu-pill-tag ${synced ? 'synced' : 'local'}` }, synced ? 'QQ' : '本地'),
      ),
    );
  });
  panelTabs.append(
    h(
      'button',
      {
        type: 'button',
        class: `menu-pill menu-pill-new${draft.localId === '' ? ' active' : ''}`,
        'aria-pressed': String(draft.localId === ''),
        title: '新建面板（保存到网关后才会出现在上方的面板列表里）',
        onclick: () => switchPanel(s, ''),
      },
      '+ 新建面板',
    ),
  );

  const remarkCounter = counterPill(codepointCount(draft.remark), limits.panel.remarkMaxChars);
  const remarkInput = h('input', {
    type: 'text',
    class: 'menu-input',
    value: draft.remark,
    placeholder: '开发者备注（不对用户展示，≤ 255 字符）',
    oninput: (e: Event) => {
      draft.remark = (e.target as HTMLInputElement).value;
      draft.dirty = true;
      updateCounter(remarkCounter, codepointCount(draft.remark), limits.panel.remarkMaxChars);
    },
  });

  const metaBox = h('div', { class: 'menu-panel-meta' });
  if (!draft.remoteId) {
    // New, or not yet pushed to QQ: its scope and targets are edited here and saved with the panel.
    const targetSelect = dropdown({
      value: draft.targetType,
      ariaLabel: '生效范围',
      options: [
        { value: 'all', label: isGroup ? '全部群聊 (all)' : '全部好友 (all)' },
        { value: 'specific', label: isGroup ? '指定群聊 (specific)' : '指定好友 (specific)' },
      ],
      onchange: (value) => {
        draft.targetType = value === 'specific' ? 'specific' : 'all';
        draft.dirty = true;
        renderWorkspace();
      },
    });
    metaBox.append(h('div', { class: 'menu-meta-row' }, h('label', null, '生效范围'), targetSelect));
    if (draft.targetType === 'specific') {
      metaBox.append(
        h(
          'div',
          { class: 'menu-meta-row menu-meta-row-top menu-row-in' },
          h('label', null, isGroup ? '指定群聊' : '指定好友'),
          renderTargetPicker({
            scope: s,
            getText: () => draft.openidsText,
            setText: (v) => {
              draft.openidsText = v;
              draft.dirty = true;
            },
            placeholder: `手动输入${isGroup ? '群' : '用户'} OpenID，多个用逗号或空格分隔（单次上限 ${limits.panel.maxTargets} 个）`,
          }),
        ),
      );
    }
    metaBox.append(
      h('div', { class: 'menu-meta-note' }, '此面板仅保存在网关本地；点击「同步到 QQ」后才会出现在 QQ 的指令面板中。'),
    );
  } else {
    const currentRec = records.find((r) => r.local_id === draft.localId);
    metaBox.append(
      h(
        'div',
        { class: 'menu-meta-row' },
        h('label', null, '本地面板'),
        h('code', { class: 'selectable menu-panel-id' }, draft.localId),
        h('span', { class: 'menu-pill-tag' }, draft.targetType === 'specific' ? '指定对象生效' : '全局生效'),
        h('span', { class: 'menu-pill-tag synced' }, 'QQ 已同步'),
        currentRec?.remote_version
          ? h('span', { class: 'menu-ver-tag' }, `QQ v${currentRec.remote_version}`)
          : null,
      ),
    );
    metaBox.append(
      h(
        'div',
        { class: 'menu-meta-row' },
        h('label', null, 'QQ 面板'),
        h('code', { class: 'selectable menu-panel-id' }, draft.remoteId),
      ),
    );
    if (draft.targetType === 'specific') {
      metaBox.append(
        h(
          'div',
          { class: 'menu-meta-row menu-meta-row-top' },
          h('label', null, '增删对象'),
          renderTargetPicker({
            scope: s,
            getText: () => targetEditText[s],
            setText: (v) => {
              targetEditText[s] = v;
            },
            placeholder: `手动输入${isGroup ? '群' : '用户'} OpenID，逗号分隔（单次 ≤ ${limits.panel.maxTargets} 个）`,
            trailing: [
              h(
                'button',
                { type: 'button', class: 'small', disabled: savingPanel || !configured, onclick: () => void updatePanelTargets(s, 'add') },
                '添加',
              ),
              h(
                'button',
                { type: 'button', class: 'small danger', disabled: savingPanel || !configured, onclick: () => void updatePanelTargets(s, 'delete') },
                '移除',
              ),
            ],
          }),
        ),
      );
    }
  }
  metaBox.append(
    h(
      'div',
      { class: 'menu-meta-row' },
      h('label', null, '面板备注'),
      h('div', { class: 'menu-field-box menu-field-grow' }, remarkInput, remarkCounter),
    ),
  );

  const btnFill = h(
    'button',
    {
      type: 'button',
      class: 'ghost small',
      disabled: !defaults || savingPanel,
      onclick: () => {
        if (!defaults) return;
        const tpl = isGroup ? defaults.groupPanel : defaults.c2cPanel;
        draft.items = clone(tpl.items).map((it) => ({ ...it, _uid: nextUid() }));
        if (!draft.remark.trim()) draft.remark = tpl.remark;
        draft.dirty = true;
        toast(`已填充推荐${isGroup ? '群聊' : '好友'}指令，点击「保存到网关」后生效`);
        renderWorkspace();
      },
    },
    '填充推荐指令',
  );
  const btnAddItem = h(
    'button',
    {
      type: 'button',
      class: 'small',
      disabled: draft.items.length >= limits.panel.maxItems || savingPanel,
      onclick: () => {
        if (draft.items.length >= limits.panel.maxItems) return;
        const uid = nextUid();
        draft.items.push({ _uid: uid, type: 'command', name: '', desc: '', only_admin: false });
        draft.dirty = true;
        renderWorkspace();
        animateNewRow(uid, true);
      },
    },
    '+ 添加指令项',
  );
  const busy = savingPanel || pushingPanel;
  const btnDeletePanel = draft.localId
    ? h(
        'button',
        {
          type: 'button',
          class: 'ghost small danger',
          disabled: busy,
          onclick: () => void deleteCurrentPanel(s),
        },
        '删除此面板',
      )
    : null;
  const btnPushPanel = h(
    'button',
    {
      type: 'button',
      class: 'ghost small',
      disabled: busy || !configured,
      title: configured ? '将该面板推送到 QQ（同一场景只保留一个全局面板）' : '请先登录 QQ 机器人凭证',
      onclick: () => void pushPanel(s),
    },
    pushingPanel ? '同步中…' : draft.remoteId ? '同步更新到 QQ' : '同步到 QQ',
  );
  const btnSavePanel = h(
    'button',
    {
      type: 'button',
      class: 'primary small',
      disabled: busy,
      onclick: () => void saveLocalPanel(s),
    },
    savingPanel ? '保存中…' : draft.localId ? (draft.dirty ? '保存到网关 *' : '保存到网关') : '保存到网关',
  );

  const sectionSel = `#menu-panel-${s} .menu-item-card`;
  const list = h('div', { class: 'menu-items' });
  if (!draft.items.length) {
    list.append(
      h(
        'div',
        { class: 'menu-empty' },
        draft.localId
          ? '该指令面板当前没有指令项，请添加指令项或直接删除此面板。'
          : `正在新建${isGroup ? '群聊' : '好友'}指令面板。可点「填充推荐指令」快速载入内置指令，或点「+ 添加指令项」自定义。`,
      ),
    );
  } else {
    draft.items.forEach((it, idx) => {
      const uid = (it._uid ??= nextUid());
      const nc = counterPill(qqCharUnits(it.name), limits.panel.nameMaxUnits);
      const dc = counterPill(qqCharUnits(it.desc), limits.panel.descMaxUnits);
      const nameInput = h('input', {
        type: 'text',
        class: 'menu-input',
        value: it.name,
        placeholder: it.type === 'link' ? '标题（≤14字符）' : '指令，如 /帮助',
        oninput: (e: Event) => {
          it.name = (e.target as HTMLInputElement).value;
          draft.dirty = true;
          updateCounter(nc, qqCharUnits(it.name), limits.panel.nameMaxUnits);
          syncPreview(uid);
        },
      });
      const descInput = h('input', {
        type: 'text',
        class: 'menu-input',
        value: it.desc,
        placeholder: '功能描述（≤30字符）',
        oninput: (e: Event) => {
          it.desc = (e.target as HTMLInputElement).value;
          draft.dirty = true;
          updateCounter(dc, qqCharUnits(it.desc), limits.panel.descMaxUnits);
          syncPreview(uid);
        },
      });
      const typeSelect = dropdown({
        value: it.type,
        ariaLabel: '指令项类型',
        options: [
          { value: 'command', label: '指令' },
          { value: 'link', label: '链接' },
        ],
        onchange: (value) => {
          it.type = value === 'link' ? 'link' : 'command';
          draft.dirty = true;
          renderWorkspace();
        },
      });
      const adminSwitch = isGroup
        ? h(
            'label',
            { class: 'menu-switch', title: '开启后仅群管理员可见与点击' },
            h('input', {
              type: 'checkbox',
              checked: !!it.only_admin,
              onchange: (e: Event) => {
                it.only_admin = (e.target as HTMLInputElement).checked;
                draft.dirty = true;
                syncPreview(uid);
              },
            }),
            h('span', { class: 'menu-switch-track' }),
            h('span', null, '仅管理员'),
          )
        : null;

      const card = h(
        'div',
        { class: 'menu-item-card menu-draggable', 'data-uid': uid, title: '拖动左侧手柄或长按卡片调整顺序' },
        h(
          'div',
          { class: `menu-panel-grid${isGroup ? ' with-admin' : ''}` },
          makeDragIndexBadge(idx + 1),
          typeSelect,
          h('div', { class: 'menu-field-box' }, nameInput, nc),
          h('div', { class: 'menu-field-box' }, descInput, dc),
          adminSwitch,
          h(
            'div',
            { class: 'menu-row-actions' },
            h(
              'button',
              {
                type: 'button',
                class: 'ghost small icon-btn',
                title: '上移',
                disabled: idx === 0,
                onclick: () => {
                  const before = capturePositions(editorColEl, sectionSel);
                  moveItem(draft.items, idx, -1);
                  draft.dirty = true;
                  renderWorkspace();
                  playFlip(editorColEl, sectionSel, before);
                },
              },
              '↑',
            ),
            h(
              'button',
              {
                type: 'button',
                class: 'ghost small icon-btn',
                title: '下移',
                disabled: idx === draft.items.length - 1,
                onclick: () => {
                  const before = capturePositions(editorColEl, sectionSel);
                  moveItem(draft.items, idx, 1);
                  draft.dirty = true;
                  renderWorkspace();
                  playFlip(editorColEl, sectionSel, before);
                },
              },
              '↓',
            ),
            h(
              'button',
              {
                type: 'button',
                class: 'ghost small icon-btn danger',
                title: '删除此指令项',
                'aria-label': '删除此指令项',
                onclick: () => {
                  animateRemoveRow(uid, () => {
                    const pos = draft.items.findIndex((x) => x._uid === uid);
                    if (pos >= 0) draft.items.splice(pos, 1);
                    draft.dirty = true;
                    renderWorkspace();
                  });
                },
              },
              '×',
            ),
          ),
        ),
      );

      if (it.type === 'link') {
        card.append(
          h(
            'div',
            { class: 'menu-link-extra' },
            h('span', { class: 'menu-hint-inline' }, '跳转地址'),
            h('input', {
              type: 'text',
              class: 'menu-input',
              value: it.link ?? '',
              placeholder: '必须以 https:// 开头',
              oninput: (e: Event) => {
                it.link = (e.target as HTMLInputElement).value;
                draft.dirty = true;
                syncPreview(uid);
              },
            }),
          ),
        );
      }
      list.append(card);
      makeCommandCardSortable(list, card, (draggedUid) => {
        const byUid = new Map(draft.items.map((item) => [item._uid!, item]));
        const ordered = Array.from(list.querySelectorAll<HTMLElement>(':scope > .menu-item-card'))
          .map((el) => byUid.get(el.dataset.uid ?? ''))
          .filter((item): item is PanelItem => !!item);
        if (ordered.length !== draft.items.length) return;
        draft.items = ordered;
        draft.dirty = true;
        renderWorkspace();
        if (!still()) {
          const moved = editorColEl.querySelector<HTMLElement>(`[data-uid="${draggedUid}"]`);
          moved?.animate([{ transform: 'scale(1.012)' }, { transform: 'none' }], {
            duration: 240,
            easing: SPRING_SOFT,
          });
        }
      });
    });
  }

  const colHead = draft.items.length
    ? h(
        'div',
        { class: `menu-col-head menu-panel-grid${isGroup ? ' with-admin' : ''}`, 'aria-hidden': 'true' },
        h('span', null, '#'),
        h('span', null, '类型'),
        h('span', null, '指令 / 标题'),
        h('span', null, '功能描述'),
        isGroup ? h('span', null, '权限') : null,
        h('span', { class: 'menu-col-head-right' }, '排序与操作'),
      )
    : null;

  return h(
    'section',
    { class: 'menu-sheet', id: `menu-panel-${s}` },
    h(
      'div',
      { class: 'sheet-head menu-sheet-head' },
      h(
        'div',
        { class: 'menu-sheet-title' },
        h('h2', null, isGroup ? '群聊指令面板' : '好友指令面板'),
        counterPill(draft.items.length, limits.panel.maxItems),
        draft.remoteId ? h('span', { class: 'menu-pill-tag synced' }, 'QQ 已同步') : null,
      ),
      h(
        'div',
        { class: 'sheet-actions menu-toolbar' },
        btnFill,
        btnAddItem,
        btnDeletePanel,
        h('span', { class: 'menu-toolbar-sep', 'aria-hidden': 'true' }),
        btnPushPanel,
        btnSavePanel,
      ),
    ),
    h(
      'div',
      { class: 'menu-limit-strip' },
      h('span', null, isGroup ? '触发：群内 @机器人 或输入 /' : '触发：私聊输入框输入 /'),
      h('span', null, `单面板 ≤ ${limits.panel.maxItems} 项 · 名称 ≤ ${limits.panel.nameMaxUnits} 字符 · 描述 ≤ ${limits.panel.descMaxUnits} 字符`),
      h('span', null, '拖动左侧手柄可排序 · 支持多套本地预设切换'),
    ),
    panelTabs,
    metaBox,
    colHead,
    list,
  );
}

// ---- Rendering: Right-side Interactive QQ Live Preview + Quota Meters ----

interface MeterDom {
  row: HTMLElement;
  labelEl: HTMLElement;
  valEl: HTMLElement;
  fillEl: HTMLElement;
}

interface PreviewDom {
  phone: HTMLElement;
  headName: HTMLElement;
  headBadge: HTMLElement;
  cmdTitle: HTMLElement;
  cmdCount: HTMLElement;
  cmdEmpty: HTMLElement;
  cmdBox: HTMLElement;
  bubbleEl: HTMLElement;
  submenuSlot: HTMLElement;
  bottomSlot: HTMLElement;
  menuBar: HTMLElement;
  menuBarEmpty: HTMLElement;
  groupInputBar: HTMLElement;
  groupAtEl: HTMLElement;
  meters: HTMLElement;
  menuMeterWrap: HTMLElement;
  menuMeter: MeterDom;
  panelMeter: MeterDom;
  totalMeter: MeterDom;
  metersNote: HTMLElement;
}

let previewDom: PreviewDom | null = null;
let lastPreviewCtx = '';
let lastBubbleText = '';
interface PreviewCmdEntry {
  el: HTMLElement;
  topEl: HTMLElement;
  nameEl: HTMLElement;
  descEl: HTMLElement | null;
  linkBadge: HTMLElement | null;
  adminBadge: HTMLElement | null;
  linkAnim: Animation | null;
  adminAnim: Animation | null;
  type: 'command' | 'link';
  title: string;
  desc: string;
  admin: boolean;
  link: string;
}

interface PreviewSubEntry {
  el: HTMLElement;
  labelEl: HTMLElement;
  valEl: HTMLElement;
  sig: string;
}

let lastOpenSubUid = '';
let activeSubmenuEl: HTMLElement | null = null;
let submenuSeq = 0;
let submenuSlotAnim: Animation | null = null;
let submenuBoxAnim: Animation | null = null;
const previewCmdNodes = new Map<string, PreviewCmdEntry>();
const previewMenuNodes = new Map<string, { el: HTMLElement; sig: string }>();
const previewSubNodes = new Map<string, PreviewSubEntry>();
const lastPulseAt = new WeakMap<HTMLElement, number>();

function placeChildAt(parent: HTMLElement, child: HTMLElement, index: number, offset = 0): void {
  let pos = 0;
  let ref: HTMLElement | null = null;
  for (let node = parent.firstElementChild as HTMLElement | null; node; node = node.nextElementSibling as HTMLElement | null) {
    if (node.dataset.exiting === '1') continue;
    if (pos === offset + index) {
      ref = node;
      break;
    }
    pos++;
  }
  if (ref === child) return;
  parent.insertBefore(child, ref);
}

function scrollChildIntoBox(box: HTMLElement, child: HTMLElement, axis: 'y' | 'x'): void {
  if (!box.isConnected || !child.isConnected) return;
  const br = box.getBoundingClientRect();
  const cr = child.getBoundingClientRect();
  const pad = 6;
  const behavior: ScrollBehavior = still() ? 'auto' : 'smooth';
  if (axis === 'y') {
    if (cr.top < br.top + pad) {
      box.scrollTo({ top: Math.max(0, box.scrollTop + (cr.top - br.top) - pad), behavior });
    } else if (cr.bottom > br.bottom - pad) {
      box.scrollTo({ top: box.scrollTop + (cr.bottom - br.bottom) + pad, behavior });
    }
  } else {
    if (cr.left < br.left + pad) {
      box.scrollTo({ left: Math.max(0, box.scrollLeft + (cr.left - br.left) - pad), behavior });
    } else if (cr.right > br.right - pad) {
      box.scrollTo({ left: box.scrollLeft + (cr.right - br.right) + pad, behavior });
    }
  }
}

function setTextIfChanged(el: HTMLElement, text: string): void {
  if (el.textContent !== text) el.textContent = text;
}

function togglePreviewBadge(
  entry: PreviewCmdEntry,
  kind: 'link' | 'admin',
  show: boolean,
  animate: boolean,
): void {
  const badgeKey = kind === 'admin' ? 'adminBadge' : 'linkBadge';
  const animKey = kind === 'admin' ? 'adminAnim' : 'linkAnim';
  const prevAnim = entry[animKey];
  if (prevAnim) {
    entry[animKey] = null;
    prevAnim.cancel();
  }
  if (show) {
    let badge = entry[badgeKey];
    if (!badge) {
      badge = h('span', { class: `qq-mock-badge ${kind}` }, kind === 'admin' ? '仅管理员' : '链接');
      entry[badgeKey] = badge;
    }
    if (kind === 'link') {
      const before = entry.adminBadge && entry.adminBadge.parentElement === entry.topEl ? entry.adminBadge : null;
      if (badge.parentElement !== entry.topEl || badge.nextElementSibling !== before) {
        entry.topEl.insertBefore(badge, before);
      }
    } else if (badge.parentElement !== entry.topEl) {
      entry.topEl.append(badge);
    }
    if (animate && !still()) {
      const anim = badge.animate(
        [
          { opacity: 0, transform: 'translateX(-4px) scale(0.72)' },
          { opacity: 1, transform: 'translateX(0) scale(1.06)', offset: 0.65 },
          { opacity: 1, transform: 'none' },
        ],
        { duration: 240, easing: SPRING_SOFT },
      );
      entry[animKey] = anim;
      void anim.finished
        .then(() => {
          if (entry[animKey] === anim) entry[animKey] = null;
        })
        .catch(() => undefined);
    }
    return;
  }

  const badge = entry[badgeKey];
  if (!badge) return;
  if (!animate || still() || !badge.isConnected) {
    badge.remove();
    entry[badgeKey] = null;
    return;
  }
  const anim = badge.animate(
    [
      { opacity: 1, transform: 'none' },
      { opacity: 0, transform: 'translateX(-4px) scale(0.72)' },
    ],
    { duration: 150, easing: EASE_IN, fill: 'forwards' },
  );
  entry[animKey] = anim;
  void anim.finished
    .then(() => {
      if (entry[animKey] === anim) {
        entry[animKey] = null;
        badge.remove();
        if (entry[badgeKey] === badge) entry[badgeKey] = null;
      }
    })
    .catch(() => undefined);
}

function pulsePreviewNode(el: HTMLElement): void {
  if (still() || !el.isConnected) return;
  const now = performance.now();
  if (now - (lastPulseAt.get(el) ?? 0) < 260) return;
  lastPulseAt.set(el, now);
  el.classList.remove('qq-mock-synced');
  void el.offsetWidth;
  el.classList.add('qq-mock-synced');
}

function makeMeterDom(label: string): MeterDom {
  const labelEl = h('span', null, label);
  const valEl = h('b', { class: 'ok' }, '0 / 0');
  const fillEl = h('span', { class: 'menu-meter-fill ok', style: 'width:0%' });
  const row = h(
    'div',
    { class: 'menu-meter' },
    h('div', { class: 'menu-meter-head' }, labelEl, valEl),
    h('div', { class: 'menu-meter-track' }, fillEl),
  );
  return { row, labelEl, valEl, fillEl };
}

function updateMeterDom(m: MeterDom, label: string, used: number, max: number): void {
  const pct = Math.min(100, Math.round((used / Math.max(1, max)) * 100));
  const state = used > max ? 'over' : pct >= 85 ? 'warn' : 'ok';
  setTextIfChanged(m.labelEl, label);
  setTextIfChanged(m.valEl, `${used} / ${max}`);
  if (m.valEl.className !== state) m.valEl.className = state;
  const fillCls = `menu-meter-fill ${state}`;
  if (m.fillEl.className !== fillCls) m.fillEl.className = fillCls;
  const w = `${pct}%`;
  if (m.fillEl.style.width !== w) m.fillEl.style.width = w;
}

function ensurePreviewDom(): PreviewDom {
  if (previewDom && previewDom.phone.isConnected) return previewDom;
  const headName = h('strong', null, 'QQ Bot');
  const headBadge = h('span', { class: 'menu-ver-tag' }, '好友实时预览');
  const cmdTitle = h('span', null, '/ 指令面板预览');
  const cmdCount = h('span', { class: 'menu-ver-tag' }, '0 项');
  const cmdEmpty = h('div', { class: 'qq-mock-empty' }, '暂无指令项');
  const cmdBox = h('div', { class: 'qq-mock-panel-items' });
  const cmdList = h(
    'div',
    { class: 'qq-mock-panel' },
    h('div', { class: 'qq-mock-panel-head' }, cmdTitle, cmdCount),
    cmdEmpty,
    cmdBox,
  );
  const bubbleEl = h('div', { class: 'qq-mock-bubble muted' }, '');
  const submenuSlot = h('div', { class: 'qq-mock-submenu-slot' });
  const menuBarEmpty = h('span', { class: 'qq-mock-empty-bar' }, '底部自定义菜单为空');
  const menuBar = h('div', { class: 'qq-mock-menubar' }, menuBarEmpty);
  const groupAtEl = h('span', { class: 'qq-mock-at' }, '@QQ Bot');
  const groupInputBar = h(
    'div',
    { class: 'qq-mock-inputbar' },
    groupAtEl,
    h('span', { class: 'qq-mock-placeholder' }, '点击上方指令或输入 / …'),
  );
  const bottomSlot = h('div', { class: 'qq-mock-bottom-slot' }, menuBar);
  const phone = h(
    'section',
    { class: 'menu-preview-shell' },
    h('div', { class: 'qq-mock-head' }, h('span', { class: 'qq-mock-dot' }), headName, headBadge),
    h('div', { class: 'qq-mock-stage' }, cmdList, bubbleEl, submenuSlot),
    bottomSlot,
  );

  const menuMeter = makeMeterDom('好友一级菜单');
  const menuMeterWrap = h('div', { class: 'menu-meter-wrap' }, menuMeter.row);
  const panelMeter = makeMeterDom('当前好友面板指令');
  const totalMeter = makeMeterDom('QQ 已同步面板配额');
  const metersNote = h('div', { class: 'menu-meters-note' }, '');
  const meters = h(
    'section',
    { class: 'menu-preview-shell menu-meters-card' },
    h('div', { class: 'menu-meters-title' }, '官方文档上限监控'),
    menuMeterWrap,
    panelMeter.row,
    totalMeter.row,
    metersNote,
  );

  previewColEl.replaceChildren(phone, meters);
  previewCmdNodes.clear();
  previewMenuNodes.clear();
  previewSubNodes.clear();
  activeSubmenuEl = null;
  lastOpenSubUid = '';
  lastPreviewCtx = '';
  lastBubbleText = '';
  previewDom = {
    phone,
    headName,
    headBadge,
    cmdTitle,
    cmdCount,
    cmdEmpty,
    cmdBox,
    bubbleEl,
    submenuSlot,
    bottomSlot,
    menuBar,
    menuBarEmpty,
    groupInputBar,
    groupAtEl,
    meters,
    menuMeterWrap,
    menuMeter,
    panelMeter,
    totalMeter,
    metersNote,
  };
  return previewDom;
}

function submenuOriginFor(dom: PreviewDom, uid: string): string {
  const btn = previewMenuNodes.get(uid)?.el;
  if (!btn || !btn.isConnected || !dom.phone.isConnected) return 'center bottom';
  const phoneRect = dom.phone.getBoundingClientRect();
  const btnRect = btn.getBoundingClientRect();
  if (phoneRect.width <= 0) return 'center bottom';
  const pct = Math.max(10, Math.min(90, Math.round(((btnRect.left + btnRect.width / 2 - phoneRect.left) / phoneRect.width) * 100)));
  return `${pct}% bottom`;
}

function buildPreviewSubEntries(subs: SubMenuItem[], listEl: HTMLElement): void {
  previewSubNodes.clear();
  for (const sub of subs) {
    const suid = (sub._uid ??= nextUid());
    const label = sub.name.trim() || '未命名子项';
    const val = sub.type === 'link' ? '↗' : sub.send_message?.trim() || '';
    const sig = `${sub.type}|${label}|${val}|${sub.link ?? ''}`;
    const labelEl = h('span', null, label);
    const valEl = h('span', { class: 'qq-mock-subval' }, val);
    const el = h('button', { type: 'button', class: 'qq-mock-subbtn', 'data-uid': suid }, labelEl, valEl);
    el.onclick = () => {
      previewBubbleText =
        sub.type === 'link'
          ? `跳转链接：${sub.link?.trim() || 'https://...'}`
          : `发送指令：${sub.send_message?.trim() || '/'}`;
      previewOpenGroupUid = '';
      syncPreview();
    };
    previewSubNodes.set(suid, { el, labelEl, valEl, sig });
    listEl.append(el);
  }
}

function closePreviewSubmenu(instant = false): void {
  const seq = ++submenuSeq;
  const dom = previewDom;
  const slot = dom?.submenuSlot ?? null;
  const el = activeSubmenuEl;
  const prevUid = lastOpenSubUid;
  activeSubmenuEl = null;
  lastOpenSubUid = '';
  previewSubNodes.clear();
  submenuSlotAnim?.cancel();
  submenuSlotAnim = null;
  submenuBoxAnim?.cancel();
  submenuBoxAnim = null;
  if (slot) {
    slot.style.height = '';
    slot.style.overflow = '';
  }
  if (!el) {
    slot?.replaceChildren();
    return;
  }
  if (instant || still() || !slot || !el.isConnected) {
    el.remove();
    slot?.replaceChildren();
    return;
  }
  el.style.pointerEvents = 'none';
  if (dom) el.style.transformOrigin = submenuOriginFor(dom, prevUid);
  const fromH = slot.getBoundingClientRect().height;
  slot.style.overflow = 'hidden';
  const slotAnim = slot.animate(
    [
      { height: `${fromH}px`, opacity: 1 },
      { height: '0px', opacity: 0 },
    ],
    { duration: 190, easing: EASE_IN, fill: 'forwards' },
  );
  const boxAnim = el.animate(
    [
      { opacity: 1, transform: 'none' },
      { opacity: 0, transform: 'translate3d(0, 8px, 0) scale(0.95)' },
    ],
    { duration: 170, easing: EASE_IN, fill: 'forwards' },
  );
  submenuSlotAnim = slotAnim;
  submenuBoxAnim = boxAnim;
  void Promise.all([slotAnim.finished, boxAnim.finished])
    .catch(() => undefined)
    .finally(() => {
      el.remove();
      if (seq === submenuSeq) {
        slotAnim.cancel();
        boxAnim.cancel();
        submenuSlotAnim = null;
        submenuBoxAnim = null;
        slot.style.height = '';
        slot.style.overflow = '';
      }
    });
}

function syncPreview(changedUid?: string): void {
  if (!previewColEl) return;
  const dom = ensurePreviewDom();
  const botName = app.host?.botName || 'QQ Bot';
  const isGroup = scene === 'group';
  const draft = panelDrafts[scene];
  const ctxKey = `${scene}|${draft.localId}`;
  const sameCtx = ctxKey === lastPreviewCtx;
  lastPreviewCtx = ctxKey;

  setTextIfChanged(dom.headName, botName);
  setTextIfChanged(dom.headBadge, isGroup ? '群聊实时预览' : '好友实时预览');
  setTextIfChanged(dom.cmdTitle, isGroup ? `@${botName} 指令面板` : '/ 指令面板预览');
  setTextIfChanged(dom.cmdCount, `${draft.items.length} 项`);
  setTextIfChanged(dom.groupAtEl, `@${botName}`);

  // 1. Reconcile command panel preview items in place (no unnecessary DOM moves / row rebuilds)
  dom.cmdEmpty.hidden = draft.items.length > 0;
  dom.cmdBox.hidden = draft.items.length === 0;
  const cmdBeforeTop = new Map<string, number>();
  if (sameCtx && !still() && previewCmdNodes.size) {
    const boxRect = dom.cmdBox.getBoundingClientRect();
    const boxScroll = dom.cmdBox.scrollTop;
    for (const [uid, entry] of previewCmdNodes) {
      if (entry.el.isConnected) {
        cmdBeforeTop.set(uid, entry.el.getBoundingClientRect().top - boxRect.top + boxScroll);
      }
    }
  }
  const activeCmdUids = new Set(draft.items.map((it) => (it._uid ??= nextUid())));
  for (const [uid, entry] of Array.from(previewCmdNodes.entries())) {
    if (activeCmdUids.has(uid)) continue;
    previewCmdNodes.delete(uid);
    entry.adminAnim?.cancel();
    entry.linkAnim?.cancel();
    if (sameCtx && !still() && entry.el.isConnected) {
      const el = entry.el;
      el.dataset.exiting = '1';
      el.style.pointerEvents = 'none';
      const out = el.animate(
        [
          { opacity: 1, transform: 'none' },
          { opacity: 0, transform: 'translateX(10px) scale(0.96)' },
        ],
        { duration: 150, easing: EASE_IN, fill: 'forwards' },
      );
      void out.finished.catch(() => undefined).finally(() => el.remove());
    } else {
      entry.el.remove();
    }
  }
  if (!sameCtx) {
    for (const entry of previewCmdNodes.values()) {
      entry.adminAnim?.cancel();
      entry.linkAnim?.cancel();
    }
    dom.cmdBox.replaceChildren();
    previewCmdNodes.clear();
  }
  let scrollTargetCmdEl: HTMLElement | null = null;
  draft.items.forEach((it, idx) => {
    const uid = (it._uid ??= nextUid());
    const displayName = it.name.trim() || '未命名';
    const prefix = it.type === 'command' && !displayName.startsWith('/') ? '/' : '';
    const title = `${prefix}${displayName}`;
    const desc = it.desc.trim();
    const admin = isGroup && !!it.only_admin;
    const isLink = it.type === 'link';
    const link = it.link ?? '';
    let entry = previewCmdNodes.get(uid);
    if (!entry) {
      const nameEl = h('span', { class: 'qq-mock-cmd-name' }, title);
      const topEl = h('div', { class: 'qq-mock-cmd-top' }, nameEl);
      const descEl = desc ? h('div', { class: 'qq-mock-cmd-desc' }, desc) : null;
      const btn = h('button', { type: 'button', class: 'qq-mock-cmd', 'data-uid': uid }, topEl, descEl);
      const created: PreviewCmdEntry = {
        el: btn,
        topEl,
        nameEl,
        descEl,
        linkBadge: null,
        adminBadge: null,
        linkAnim: null,
        adminAnim: null,
        type: it.type,
        title,
        desc,
        admin,
        link,
      };
      btn.onclick = () => {
        previewBubbleText =
          created.type === 'link'
            ? `打开链接：${created.link.trim() || 'https://...'}`
            : `填入指令：${created.title}`;
        syncPreview();
      };
      if (isLink) togglePreviewBadge(created, 'link', true, false);
      if (admin) togglePreviewBadge(created, 'admin', true, false);
      entry = created;
      previewCmdNodes.set(uid, entry);
      placeChildAt(dom.cmdBox, entry.el, idx);
      if (sameCtx && !still()) {
        entry.el.animate(
          [
            { opacity: 0, transform: 'translateY(8px) scale(0.96)' },
            { opacity: 1, transform: 'none' },
          ],
          { duration: 260, easing: SPRING_SOFT },
        );
        pulsePreviewNode(entry.el);
      }
      if (changedUid === uid) scrollTargetCmdEl = entry.el;
      return;
    }

    const titleChanged = entry.title !== title;
    const descChanged = entry.desc !== desc;
    const linkBadgeChanged = (entry.type === 'link') !== isLink;
    const adminChanged = entry.admin !== admin;
    const linkUrlChanged = entry.link !== link;

    if (titleChanged) {
      entry.title = title;
      setTextIfChanged(entry.nameEl, title);
    }
    if (linkBadgeChanged) {
      entry.type = it.type;
      togglePreviewBadge(entry, 'link', isLink, sameCtx);
    } else {
      entry.type = it.type;
    }
    if (adminChanged) {
      entry.admin = admin;
      togglePreviewBadge(entry, 'admin', admin, sameCtx);
    }
    if (descChanged) {
      entry.desc = desc;
      if (desc) {
        if (!entry.descEl) {
          entry.descEl = h('div', { class: 'qq-mock-cmd-desc' }, desc);
          entry.el.append(entry.descEl);
        } else {
          setTextIfChanged(entry.descEl, desc);
        }
      } else if (entry.descEl) {
        entry.descEl.remove();
        entry.descEl = null;
      }
    }
    if (linkUrlChanged) entry.link = link;

    placeChildAt(dom.cmdBox, entry.el, idx);

    const bodyChanged = titleChanged || descChanged || linkBadgeChanged || linkUrlChanged;
    if (sameCtx && !still() && bodyChanged) {
      pulsePreviewNode(entry.el);
    }
    if (changedUid === uid) scrollTargetCmdEl = entry.el;
  });
  if (sameCtx && !still() && cmdBeforeTop.size) {
    const boxRect = dom.cmdBox.getBoundingClientRect();
    const boxScroll = dom.cmdBox.scrollTop;
    for (const [uid, entry] of previewCmdNodes) {
      const prev = cmdBeforeTop.get(uid);
      if (prev === undefined) continue;
      const cur = entry.el.getBoundingClientRect().top - boxRect.top + boxScroll;
      const dy = prev - cur;
      if (Math.abs(dy) >= 1) {
        entry.el.animate([{ transform: `translate3d(0, ${dy}px, 0)` }, { transform: 'none' }], {
          duration: 230,
          easing: SPRING_SOFT,
        });
      }
    }
  }
  if (sameCtx && scrollTargetCmdEl) {
    scrollChildIntoBox(dom.cmdBox, scrollTargetCmdEl, 'y');
  }

  // 2. Live preview bubble (animate only when message text actually changes)
  const bubbleDisplay =
    previewBubbleText || (isGroup ? '点击指令项可测试群聊触发效果' : '点击底部菜单可交互预览二级弹窗');
  const bubbleCls = previewBubbleText ? 'qq-mock-bubble' : 'qq-mock-bubble muted';
  if (dom.bubbleEl.className !== bubbleCls) dom.bubbleEl.className = bubbleCls;
  if (bubbleDisplay !== lastBubbleText) {
    lastBubbleText = bubbleDisplay;
    dom.bubbleEl.textContent = bubbleDisplay;
    if (previewBubbleText && !still()) {
      dom.bubbleEl.animate(
        [
          { opacity: 0, transform: 'translateY(6px) scale(0.96)' },
          { opacity: 1, transform: 'none' },
        ],
        { duration: 220, easing: SPRING_SOFT },
      );
    }
  }

  // 3. Bottom bar & interactive C2C submenu popover (with smooth open AND close animations)
  if (!isGroup) {
    if (dom.bottomSlot.firstElementChild !== dom.menuBar) {
      dom.bottomSlot.replaceChildren(dom.menuBar);
    }
    const openGroup = menuItems.find((m) => m._uid === previewOpenGroupUid && m.type === 'menu');
    const wantSubUid = openGroup && openGroup.sub_menu_items?.length ? openGroup._uid! : '';
    if (!wantSubUid) {
      if (activeSubmenuEl) closePreviewSubmenu(false);
    } else if (!activeSubmenuEl || !activeSubmenuEl.isConnected) {
      // Case A: Opening submenu from closed (or interrupting an in-flight close)
      const startH = dom.submenuSlot.getBoundingClientRect().height;
      const seq = ++submenuSeq;
      submenuSlotAnim?.cancel();
      submenuSlotAnim = null;
      submenuBoxAnim?.cancel();
      submenuBoxAnim = null;
      dom.submenuSlot.style.height = '';
      dom.submenuSlot.style.overflow = '';
      dom.submenuSlot.replaceChildren();

      const subs = openGroup!.sub_menu_items ?? [];
      const titleEl = h('div', { class: 'qq-mock-submenu-title' }, openGroup!.name.trim() || '二级菜单');
      const listEl = h('div', { class: 'qq-mock-submenu-items' });
      buildPreviewSubEntries(subs, listEl);
      const box = h('div', { class: 'qq-mock-submenu', 'data-group-uid': wantSubUid }, titleEl, listEl);
      dom.submenuSlot.append(box);
      activeSubmenuEl = box;
      lastOpenSubUid = wantSubUid;

      if (!still()) {
        const targetH = box.offsetHeight;
        box.style.transformOrigin = submenuOriginFor(dom, wantSubUid);
        dom.submenuSlot.style.overflow = 'hidden';
        const slotAnim = dom.submenuSlot.animate(
          [
            { height: `${startH}px`, opacity: startH > 0 ? 0.85 : 0 },
            { height: `${targetH}px`, opacity: 1 },
          ],
          { duration: 250, easing: EASE_OUT },
        );
        const boxAnim = box.animate(
          [
            { opacity: 0, transform: 'translate3d(0, 10px, 0) scale(0.94)' },
            { opacity: 1, transform: 'none' },
          ],
          { duration: 260, easing: SPRING_SOFT },
        );
        submenuSlotAnim = slotAnim;
        submenuBoxAnim = boxAnim;
        void Promise.all([slotAnim.finished, boxAnim.finished])
          .catch(() => undefined)
          .finally(() => {
            if (seq === submenuSeq) {
              submenuSlotAnim = null;
              submenuBoxAnim = null;
              dom.submenuSlot.style.overflow = '';
            }
          });
        Array.from(listEl.children).forEach((child, i) => {
          (child as HTMLElement).animate(
            [
              { opacity: 0, transform: 'translate3d(0, 5px, 0)' },
              { opacity: 1, transform: 'none' },
            ],
            { duration: 200, delay: 30 + i * 22, easing: EASE_OUT, fill: 'backwards' },
          );
        });
      }
    } else if (wantSubUid !== lastOpenSubUid) {
      // Case B: Switching between two bottom menu tabs in place (smooth height morph + horizontal cross-slide)
      const prevIdx = menuItems.findIndex((m) => m._uid === lastOpenSubUid);
      const nextIdx = menuItems.findIndex((m) => m._uid === wantSubUid);
      const dir: 1 | -1 = prevIdx >= 0 && nextIdx >= 0 && nextIdx < prevIdx ? -1 : 1;
      const box = activeSubmenuEl;
      const seq = ++submenuSeq;

      const fromH = box.getBoundingClientRect().height;
      submenuSlotAnim?.cancel();
      submenuSlotAnim = null;
      submenuBoxAnim?.cancel();
      submenuBoxAnim = null;
      dom.submenuSlot.style.height = '';
      dom.submenuSlot.style.overflow = '';

      for (const stale of box.querySelectorAll('.qq-mock-submenu-leaving')) stale.remove();
      const oldTitle = box.querySelector<HTMLElement>(':scope > .qq-mock-submenu-title');
      const oldList = box.querySelector<HTMLElement>(':scope > .qq-mock-submenu-items');
      let leaving: HTMLElement | null = null;
      if (!still() && (oldTitle || oldList)) {
        leaving = h('div', { class: 'qq-mock-submenu-leaving', 'aria-hidden': 'true' });
        if (oldTitle) leaving.append(oldTitle);
        if (oldList) leaving.append(oldList);
      }

      const subs = openGroup!.sub_menu_items ?? [];
      const newTitle = h('div', { class: 'qq-mock-submenu-title' }, openGroup!.name.trim() || '二级菜单');
      const newList = h('div', { class: 'qq-mock-submenu-items' });
      buildPreviewSubEntries(subs, newList);
      box.replaceChildren(newTitle, newList);
      box.dataset.groupUid = wantSubUid;
      box.style.transformOrigin = submenuOriginFor(dom, wantSubUid);
      lastOpenSubUid = wantSubUid;

      if (!still()) {
        const toH = box.getBoundingClientRect().height;
        if (leaving) {
          box.append(leaving);
          const ghost = leaving;
          const outAnim = ghost.animate(
            [
              { opacity: 1, transform: 'none' },
              { opacity: 0, transform: `translate3d(${-dir * 18}px, 0, 0)` },
            ],
            { duration: 150, easing: EASE_IN, fill: 'forwards' },
          );
          void outAnim.finished.catch(() => undefined).finally(() => ghost.remove());
        }
        if (Math.abs(fromH - toH) >= 1) {
          const hAnim = box.animate(
            [{ height: `${fromH}px` }, { height: `${toH}px` }],
            { duration: 250, easing: EASE_OUT },
          );
          submenuBoxAnim = hAnim;
          void hAnim.finished.catch(() => undefined).finally(() => {
            if (seq === submenuSeq && submenuBoxAnim === hAnim) submenuBoxAnim = null;
          });
        }
        newTitle.animate(
          [
            { opacity: 0, transform: `translate3d(${dir * 14}px, 0, 0)` },
            { opacity: 1, transform: 'none' },
          ],
          { duration: 220, easing: EASE_OUT },
        );
        Array.from(newList.children).forEach((child, i) => {
          (child as HTMLElement).animate(
            [
              { opacity: 0, transform: `translate3d(${dir * 18}px, 0, 0)` },
              { opacity: 1, transform: 'none' },
            ],
            { duration: 240, delay: 18 + i * 18, easing: EASE_OUT, fill: 'backwards' },
          );
        });
      }
    } else {
      // Case C: Same tab remains open — reconcile title & sub-items live in place
      const titleEl = activeSubmenuEl.querySelector<HTMLElement>(':scope > .qq-mock-submenu-title');
      const listEl = activeSubmenuEl.querySelector<HTMLElement>(':scope > .qq-mock-submenu-items');
      const groupTitle = openGroup!.name.trim() || '二级菜单';
      if (titleEl && titleEl.textContent !== groupTitle) {
        titleEl.textContent = groupTitle;
        pulsePreviewNode(activeSubmenuEl);
      }
      if (listEl) {
        const subs = openGroup!.sub_menu_items ?? [];
        const subBefore = new Map<string, number>();
        if (!still() && previewSubNodes.size) {
          const listRect = listEl.getBoundingClientRect();
          const listScroll = listEl.scrollTop;
          for (const [suid, entry] of previewSubNodes) {
            if (entry.el.isConnected) {
              subBefore.set(suid, entry.el.getBoundingClientRect().top - listRect.top + listScroll);
            }
          }
        }
        const activeSubSet = new Set(subs.map((x) => (x._uid ??= nextUid())));
        for (const [suid, entry] of Array.from(previewSubNodes.entries())) {
          if (!activeSubSet.has(suid)) {
            previewSubNodes.delete(suid);
            entry.el.remove();
          }
        }
        subs.forEach((sub, idx) => {
          const suid = (sub._uid ??= nextUid());
          const label = sub.name.trim() || '未命名子项';
          const val = sub.type === 'link' ? '↗' : sub.send_message?.trim() || '';
          const sig = `${sub.type}|${label}|${val}|${sub.link ?? ''}`;
          let entry = previewSubNodes.get(suid);
          const isNew = !entry;
          if (!entry) {
            const labelEl = h('span', null, label);
            const valEl = h('span', { class: 'qq-mock-subval' }, val);
            const el = h('button', { type: 'button', class: 'qq-mock-subbtn', 'data-uid': suid }, labelEl, valEl);
            entry = { el, labelEl, valEl, sig: '' };
            previewSubNodes.set(suid, entry);
          }
          const changed = entry.sig !== sig;
          if (changed) {
            entry.sig = sig;
            setTextIfChanged(entry.labelEl, label);
            setTextIfChanged(entry.valEl, val);
            entry.el.onclick = () => {
              previewBubbleText =
                sub.type === 'link'
                  ? `跳转链接：${sub.link?.trim() || 'https://...'}`
                  : `发送指令：${sub.send_message?.trim() || '/'}`;
              previewOpenGroupUid = '';
              syncPreview();
            };
          }
          placeChildAt(listEl, entry.el, idx);
          if (!still()) {
            if (isNew) {
              entry.el.animate(
                [
                  { opacity: 0, transform: 'translateY(5px) scale(0.96)' },
                  { opacity: 1, transform: 'none' },
                ],
                { duration: 220, easing: SPRING_SOFT },
              );
            } else if (changed || changedUid === suid) {
              pulsePreviewNode(entry.el);
            }
          }
        });
        if (!still() && subBefore.size) {
          const listRect = listEl.getBoundingClientRect();
          const listScroll = listEl.scrollTop;
          for (const [suid, entry] of previewSubNodes) {
            const prev = subBefore.get(suid);
            if (prev === undefined) continue;
            const cur = entry.el.getBoundingClientRect().top - listRect.top + listScroll;
            const dy = prev - cur;
            if (Math.abs(dy) >= 1) {
              entry.el.animate([{ transform: `translate3d(0, ${dy}px, 0)` }, { transform: 'none' }], {
                duration: 210,
                easing: SPRING_SOFT,
              });
            }
          }
        }
      }
    }

    // Reconcile C2C bottom menu bar buttons in place (horizontal FLIP + sync pulse)
    dom.menuBarEmpty.hidden = menuItems.length > 0;
    const barBeforeLeft = new Map<string, number>();
    if (sameCtx && !still() && previewMenuNodes.size) {
      const barRect = dom.menuBar.getBoundingClientRect();
      const barScroll = dom.menuBar.scrollLeft;
      for (const [uid, entry] of previewMenuNodes) {
        if (entry.el.isConnected) {
          barBeforeLeft.set(uid, entry.el.getBoundingClientRect().left - barRect.left + barScroll);
        }
      }
    }
    const activeMenuSet = new Set(menuItems.map((m) => (m._uid ??= nextUid())));
    for (const [uid, entry] of Array.from(previewMenuNodes.entries())) {
      if (activeMenuSet.has(uid)) continue;
      previewMenuNodes.delete(uid);
      if (sameCtx && !still() && entry.el.isConnected) {
        const el = entry.el;
        el.dataset.exiting = '1';
        el.style.pointerEvents = 'none';
        const out = el.animate(
          [
            { opacity: 1, transform: 'scale(1)' },
            { opacity: 0, transform: 'scale(0.8)' },
          ],
          { duration: 140, easing: EASE_IN, fill: 'forwards' },
        );
        void out.finished.catch(() => undefined).finally(() => el.remove());
      } else {
        entry.el.remove();
      }
    }
    let scrollTargetMenuEl: HTMLElement | null = null;
    menuItems.forEach((it, idx) => {
      const uid = (it._uid ??= nextUid());
      const isOpen = it.type === 'menu' && previewOpenGroupUid === uid;
      const swKey = it.switch_id || uid;
      const swOn = previewSwitches.has(swKey) ? previewSwitches.get(swKey)! : !!it.default;
      const text = `${it.type === 'menu' ? '≡ ' : it.type === 'switch' ? (swOn ? '● ' : '○ ') : ''}${it.name.trim() || '未命名'}`;
      const sig = `${it.type}|${text}|${it.send_message ?? ''}|${it.link ?? ''}|${swKey}|${swOn ? 1 : 0}`;
      let entry = previewMenuNodes.get(uid);
      const isNew = !entry;
      if (!entry) {
        entry = { el: h('button', { type: 'button', class: 'qq-mock-mbtn', 'data-uid': uid }), sig: '' };
        previewMenuNodes.set(uid, entry);
      }
      const nextCls = `qq-mock-mbtn${isOpen ? ' active' : ''}${it.type === 'switch' && swOn ? ' on' : ''}`;
      if (entry.el.className !== nextCls) entry.el.className = nextCls;
      const changed = entry.sig !== sig;
      if (changed) {
        entry.sig = sig;
        setTextIfChanged(entry.el, text);
        entry.el.onclick = () => {
          if (it.type === 'menu') {
            previewOpenGroupUid = previewOpenGroupUid === uid ? '' : uid;
          } else if (it.type === 'switch') {
            previewOpenGroupUid = '';
            const cur = previewSwitches.has(swKey) ? previewSwitches.get(swKey)! : !!it.default;
            previewSwitches.set(swKey, !cur);
            previewBubbleText = `开关「${it.name.trim() || swKey}」已${!cur ? '开启' : '关闭'}`;
          } else if (it.type === 'link') {
            previewOpenGroupUid = '';
            previewBubbleText = `打开链接：${it.link?.trim() || 'https://...'}`;
          } else {
            previewOpenGroupUid = '';
            previewBubbleText = `发送指令：${it.send_message?.trim() || '/'}`;
          }
          scrollChildIntoBox(dom.menuBar, entry!.el, 'x');
          syncPreview();
        };
      }
      placeChildAt(dom.menuBar, entry.el, idx, 1);
      if (sameCtx && !still()) {
        if (isNew) {
          entry.el.animate(
            [
              { opacity: 0, transform: 'scale(0.84) translateY(4px)' },
              { opacity: 1, transform: 'none' },
            ],
            { duration: 240, easing: SPRING_SOFT },
          );
          pulsePreviewNode(entry.el);
        } else if (changed || changedUid === uid) {
          pulsePreviewNode(entry.el);
        }
      }
      if (changedUid === uid) scrollTargetMenuEl = entry.el;
    });
    if (sameCtx && !still() && barBeforeLeft.size) {
      const barRect = dom.menuBar.getBoundingClientRect();
      const barScroll = dom.menuBar.scrollLeft;
      for (const [uid, entry] of previewMenuNodes) {
        const prev = barBeforeLeft.get(uid);
        if (prev === undefined) continue;
        const cur = entry.el.getBoundingClientRect().left - barRect.left + barScroll;
        const dx = prev - cur;
        if (Math.abs(dx) >= 1) {
          entry.el.animate([{ transform: `translate3d(${dx}px, 0, 0)` }, { transform: 'none' }], {
            duration: 230,
            easing: SPRING_SOFT,
          });
        }
      }
    }
    if (sameCtx && scrollTargetMenuEl) {
      scrollChildIntoBox(dom.menuBar, scrollTargetMenuEl, 'x');
    }
  } else {
    if (activeSubmenuEl) closePreviewSubmenu(true);
    if (dom.bottomSlot.firstElementChild !== dom.groupInputBar) {
      dom.bottomSlot.replaceChildren(dom.groupInputBar);
    }
  }

  // 4. Smoothly update persistent quota meter bars (CSS grid collapse + width transition)
  dom.menuMeterWrap.classList.toggle('collapsed', isGroup);
  dom.menuMeterWrap.setAttribute('aria-hidden', String(isGroup));
  if (!isGroup) updateMeterDom(dom.menuMeter, '好友一级菜单', menuItems.length, limits.menu.maxItems);
  updateMeterDom(
    dom.panelMeter,
    isGroup ? '当前群聊面板指令' : '当前好友面板指令',
    draft.items.length,
    limits.panel.maxItems,
  );
  updateMeterDom(dom.totalMeter, 'QQ 已同步面板配额', remotePanelTotal, limits.panel.maxTotalPanels);
  setTextIfChanged(
    dom.metersNote,
    `网关本地已保存 ${localMenus.length} 套自定义菜单方案、${localPanelCount()} 个指令面板；可自由切换并一键同步到 QQ。`,
  );
}

function renderWorkspace(): void {
  closeOpenDropdown();
  if (!editorColEl) return;
  const parts: HTMLElement[] = [];
  if (loadError) {
    parts.push(
      h(
        'div',
        { class: 'menu-notice warn' },
        h('span', null, loadError),
        h('button', { type: 'button', class: 'small', onclick: () => void fetchRemote() }, '重试'),
      ),
    );
  } else if (loadedOnce && !configured) {
    parts.push(
      h(
        'div',
        { class: 'menu-notice' },
        h('span', null, '尚未配置 QQ 机器人凭证：面板可保存到网关本地，登录账号后即可同步到 QQ 开放平台。'),
      ),
    );
  }
  if (scene === 'c2c') {
    parts.push(renderCustomMenuSection());
    parts.push(renderPanelSection('c2c'));
  } else {
    parts.push(
      h(
        'div',
        { class: 'menu-notice' },
        h('span', null, '按 QQ 开放平台规范，群聊场景仅支持配置指令面板（群内 @机器人 或输入 / 呼出），底部自定义菜单仅在好友私聊生效。'),
      ),
    );
    parts.push(renderPanelSection('group'));
  }
  editorColEl.replaceChildren(...parts);
  syncPreview();
}

function renderAll(): void {
  renderSceneBar();
  renderWorkspace();
}

export function initMenu(root: HTMLElement): void {
  hostEl = root;
  quotaBadge = h('span', { class: 'menu-quota' }, '');
  btnRefresh = h('button', { type: 'button', class: 'small', onclick: () => void fetchRemote() }, '从 QQ 刷新');
  sceneBarEl = h('div', { class: 'menu-scenes', role: 'group', 'aria-label': '使用场景' });
  editorColEl = h('div', { class: 'menu-editor-col' });
  previewColEl = h('aside', { class: 'menu-preview-col', 'aria-label': '实时效果预览' });
  workspaceEl = h('div', { class: 'menu-workspace' }, editorColEl, previewColEl);

  hostEl.append(
    h(
      'div',
      { class: 'page-head' },
      h('h1', null, '配置菜单'),
      quotaBadge,
      h('span', { class: 'spacer' }),
      btnRefresh,
    ),
    h('div', { class: 'scroll' }, h('div', { class: 'menu-layout' }, sceneBarEl, workspaceEl)),
  );
  on('page', () => {
    if (app.page === 'menu') {
      requestAnimationFrame(() => positionSceneLens(true));
      if (inHost) {
        void refreshChats();
        if (!loadedOnce) void fetchRemote(true);
      }
    }
  });
  on('chats', () => {
    for (const update of Array.from(targetPickerUpdaters)) update();
  });
  on('host', () => {
    if (app.page === 'menu') syncPreview();
  });
  on('credentials', () => {
    loadedOnce = false;
    if (app.page === 'menu' && inHost) void fetchRemote(true);
  });
  syncTopBar();
  renderAll();
}
