// 聊天: who answers each chat and with which model; switch the model or start its CLI ahead of time.
import { api, post } from './bridge.ts';
import { app, goTo, on, refreshChats, refreshSessions } from './app.ts';
import { EASE_IN, reduced } from './motion.ts';
import { select as selectSession } from './sessions.ts';
import type { Chat, Session } from './types.ts';
import { ago, backendText, h, sessionDot, sessionStateText } from './util.ts';

interface ModelChoice {
  id: string;
  prefix: string;
  family: string;
  label: string;
  tiers: string[];
  defaultTier: string;
}

const TIER_INFO: Record<string, { zh: string; en: string }> = {
  off: { zh: '关', en: 'Off' },
  low: { zh: '低', en: 'Low' },
  medium: { zh: '中', en: 'Medium' },
  high: { zh: '高', en: 'High' },
  xhigh: { zh: '超高', en: 'XHigh' },
  max: { zh: '最高', en: 'Max' },
};

const DEFAULT_TIERS = ['low', 'medium', 'high'];

let models: ModelChoice[] = [];
let selected = '';
let draft: string | null = null;
let saving = false;
let menuOpen = false;
let hoveredPrefix = '';

const tbody = h('tbody');
const empty = h('div', { class: 'empty' }, h('strong', null, '还没有聊天'), h('span', null, '机器人收到第一条 QQ 消息以后，这里会列出每个私聊和群聊。'));
const tableWrap = h(
  'div',
  { class: 'table-wrap' },
  h(
    'table',
    null,
    h(
      'colgroup',
      null,
      h('col', { style: 'width:96px' }),
      h('col', { style: 'width:25%' }),
      h('col', { style: 'width:132px' }),
      h('col', { style: 'width:186px' }),
      h('col'),
      h('col', { style: 'width:96px' }),
    ),
    h(
      'thead',
      null,
      h('tr', null, h('th', null, '进程'), h('th', null, '聊天'), h('th', null, '由谁回复'), h('th', null, '模型'), h('th', null, '最近一条消息'), h('th', null, '时间')),
    ),
    tbody,
  ),
);

const target = h('span', { class: 'target' }, '没有选中聊天');
const triggerText = h('span', { class: 'model-trigger-text' }, '选择模型');
const triggerChevron = h('span', { class: 'model-trigger-chevron', 'aria-hidden': 'true' });
triggerChevron.innerHTML = '<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4.5 6 8l3.5-3.5"/></svg>';
const modelTrigger = h(
  'button',
  {
    id: 'chat-model',
    type: 'button',
    class: 'model-select',
    'aria-label': '聊天模型',
    'aria-haspopup': 'menu',
    'aria-expanded': 'false',
    'aria-controls': 'chat-model-menu',
    disabled: true,
    onclick: () => (menuOpen ? closeMenu() : openMenu()),
  },
  triggerText,
  triggerChevron,
);

const modelPane = h('div', { class: 'model-pane', role: 'none' });
const tierPaneModel = h('span', { class: 'tier-pane-model' });
const tierList = h('div', { class: 'tier-list', role: 'none' });
const tierPane = h(
  'div',
  { class: 'tier-pane', role: 'menu', 'aria-label': '推理挡位' },
  h('div', { class: 'tier-pane-head' }, h('span', { class: 'tier-pane-title' }, '推理挡位'), tierPaneModel),
  tierList,
);
const modelMenu = h(
  'div',
  { id: 'chat-model-menu', class: 'model-popover', role: 'menu', 'aria-label': '选择模型与推理挡位', hidden: true },
  modelPane,
  tierPane,
);

const btnApply = h('button', { class: 'primary', disabled: true, onclick: () => setModel(activeValue()) }, '切换模型');
const btnDefault = h('button', { class: 'ghost', hidden: true, onclick: () => setModel('') }, '跟随默认');
const btnUnlock = h('button', { class: 'ghost', hidden: true, onclick: () => unlock() }, '解除接管');
const btnContext = h('button', { disabled: true, onclick: () => {
  const chat = find(selected);
  if (chat) post({kind: 'open-context', chatKey: chat.chatKey, backend: chat.backend === 'claude' ? 'claude' : chat.backend === 'deepseek' ? 'deepseek' : 'agy', title: chat.label});
}}, '消息上下文');
const btnWarm = h('button', { disabled: true, onclick: () => warm() }, '提前启动 CLI');
const msg = h('span', { class: 'msg', role: 'status' });

function tierZh(tier: string): string {
  return TIER_INFO[tier]?.zh ?? tier;
}

function tierEn(tier: string): string {
  return TIER_INFO[tier]?.en ?? tier;
}

function normalizeChoice(raw: Partial<ModelChoice> & { id: string; family: string; label: string }): ModelChoice {
  const prefix = raw.prefix || raw.id.replace(/-(low|medium|high|xhigh|max)$/, '');
  const tiers = Array.isArray(raw.tiers) && raw.tiers.length ? raw.tiers : DEFAULT_TIERS;
  const defaultTier = raw.defaultTier && tiers.includes(raw.defaultTier) ? raw.defaultTier : tiers.includes('medium') ? 'medium' : tiers[0];
  return { id: raw.id, prefix, family: raw.family, label: raw.label, tiers, defaultTier };
}

function parseModel(id: string): { choice?: ModelChoice; tier?: string } {
  if (!id) return {};
  const lower = id.toLowerCase();
  for (const choice of models) {
    if (lower === choice.prefix) return { choice, tier: choice.defaultTier };
    if (lower.startsWith(choice.prefix + '-')) {
      const tier = lower.slice(choice.prefix.length + 1);
      if (choice.tiers.includes(tier)) return { choice, tier };
    }
  }
  return {};
}

function formatModel(id: string, fallback: string, includeFamily = true): string {
  const { choice, tier } = parseModel(id);
  if (!choice) return fallback;
  const base = includeFamily ? `${choice.family} ${choice.label}` : choice.label;
  return tier ? `${base} · ${tierZh(tier)}` : base;
}

function currentChatModel(c: Chat | undefined): string {
  if (!c) return '';
  const raw = c.locked ? c.baseModel ?? '' : c.model;
  const { choice, tier } = parseModel(raw);
  return choice ? `${choice.prefix}-${tier ?? choice.defaultTier}` : '';
}

function activeValue(): string {
  return draft ?? currentChatModel(find(selected));
}

function selectModelValue(value: string): void {
  draft = value;
  setMsg('');
  closeMenu(true);
  updateActions();
}

function positionMenu(): void {
  const rect = modelTrigger.getBoundingClientRect();
  const gap = 8;
  const pad = 12;
  const mw = modelMenu.offsetWidth || 400;
  const mh = modelMenu.offsetHeight || 280;
  let left = rect.left;
  if (left + mw > window.innerWidth - pad) left = Math.max(pad, window.innerWidth - pad - mw);
  const spaceAbove = rect.top - pad;
  const spaceBelow = window.innerHeight - rect.bottom - pad;
  const placeAbove = spaceAbove >= mh + gap || spaceAbove >= spaceBelow;
  const top = placeAbove ? Math.max(pad, rect.top - gap - mh) : Math.min(window.innerHeight - pad - mh, rect.bottom + gap);
  modelMenu.style.left = `${Math.round(left)}px`;
  modelMenu.style.top = `${Math.round(top)}px`;
  modelMenu.dataset.side = placeAbove ? 'top' : 'bottom';
}

function renderTierPane(): void {
  const choice = models.find((m) => m.prefix === hoveredPrefix) ?? models[0];
  if (!choice) {
    tierPaneModel.textContent = '';
    tierList.replaceChildren();
    return;
  }
  tierPaneModel.textContent = `${choice.family} ${choice.label}`;
  const current = parseModel(activeValue());
  const isCurrentModel = current.choice?.prefix === choice.prefix;
  const activeTier = isCurrentModel ? current.tier ?? choice.defaultTier : choice.defaultTier;

  tierList.replaceChildren(
    ...choice.tiers.map((tier) => {
      const isSelected = isCurrentModel && current.tier === tier;
      const isDefault = tier === choice.defaultTier;
      return h(
        'button',
        {
          type: 'button',
          class: `tier-item${isSelected ? ' selected' : ''}${!isCurrentModel && tier === activeTier ? ' preselected' : ''}`,
          role: 'menuitemradio',
          'aria-checked': String(isSelected),
          'data-tier': tier,
          'data-model-id': `${choice.prefix}-${tier}`,
          onclick: () => selectModelValue(`${choice.prefix}-${tier}`),
        },
        h('span', { class: 'tier-item-dot', 'aria-hidden': 'true' }),
        h('span', { class: 'tier-item-zh' }, tierZh(tier)),
        h('span', { class: 'tier-item-en' }, tierEn(tier)),
        isDefault ? h('span', { class: 'tier-item-default' }, '默认') : null,
      );
    }),
  );
}

function syncMenuState(): void {
  const current = parseModel(activeValue());
  for (const item of modelPane.querySelectorAll<HTMLButtonElement>('.model-item')) {
    const prefix = item.dataset.prefix ?? '';
    const isSelected = current.choice?.prefix === prefix;
    const isHovered = prefix === hoveredPrefix;
    item.classList.toggle('selected', isSelected);
    item.classList.toggle('hovered', isHovered);
    const badge = item.querySelector<HTMLElement>('.model-item-tier');
    if (badge) {
      badge.textContent = isSelected && current.tier ? tierZh(current.tier) : '';
      badge.hidden = !isSelected || !current.tier;
    }
  }
  renderTierPane();
}

function setHoveredModel(prefix: string): void {
  if (!prefix || hoveredPrefix === prefix) return;
  hoveredPrefix = prefix;
  syncMenuState();
  if (menuOpen) positionMenu();
}

function buildModelPane(): void {
  modelPane.replaceChildren();
  for (const family of new Set(models.map((choice) => choice.family))) {
    const group = h(
      'div',
      { class: 'model-group', 'data-family': family },
      h('div', { class: 'model-group-label' }, family),
      ...models
        .filter((entry) => entry.family === family)
        .map((choice) =>
          h(
            'button',
            {
              type: 'button',
              class: 'model-item',
              role: 'menuitem',
              'data-prefix': choice.prefix,
              'data-default-id': `${choice.prefix}-${choice.defaultTier}`,
              onpointerenter: () => setHoveredModel(choice.prefix),
              onfocus: () => setHoveredModel(choice.prefix),
              onclick: () => {
                const current = parseModel(activeValue());
                const tier = current.choice?.prefix === choice.prefix && current.tier ? current.tier : choice.defaultTier;
                selectModelValue(`${choice.prefix}-${tier}`);
              },
            },
            h('span', { class: 'model-item-dot', 'aria-hidden': 'true' }),
            h('span', { class: 'model-item-name' }, choice.label),
            h('span', { class: 'model-item-tier', hidden: true }),
            h('span', { class: 'model-item-arrow', 'aria-hidden': 'true' }, '›'),
          ),
        ),
    );
    modelPane.append(group);
  }
}

let menuCloseAnim: Animation | null = null;

function openMenu(focusFirst = false): void {
  if (modelTrigger.disabled || !models.length) return;
  if (menuCloseAnim) {
    menuCloseAnim.cancel();
    menuCloseAnim = null;
  }
  const current = parseModel(activeValue());
  hoveredPrefix = current.choice?.prefix ?? models[0].prefix;
  menuOpen = true;
  modelTrigger.classList.add('open');
  modelTrigger.setAttribute('aria-expanded', 'true');
  syncMenuState();
  modelMenu.hidden = false;
  modelMenu.style.pointerEvents = '';
  positionMenu();
  if (focusFirst) {
    const activeItem = modelPane.querySelector<HTMLButtonElement>(`.model-item[data-prefix="${hoveredPrefix}"]`)
      ?? modelPane.querySelector<HTMLButtonElement>('.model-item');
    activeItem?.focus({ preventScroll: true });
  }
}

function closeMenu(returnFocus = false): void {
  if (!menuOpen) return;
  menuOpen = false;
  modelTrigger.classList.remove('open');
  modelTrigger.setAttribute('aria-expanded', 'false');
  if (returnFocus) modelTrigger.focus({ preventScroll: true });
  if (reduced.matches) {
    modelMenu.hidden = true;
    return;
  }
  const dy = modelMenu.dataset.side === 'bottom' ? -6 : 6;
  modelMenu.style.pointerEvents = 'none';
  menuCloseAnim?.cancel();
  const anim = modelMenu.animate(
    [
      { opacity: 1, transform: 'none' },
      { opacity: 0, transform: `translateY(${dy}px) scale(0.97)` },
    ],
    { duration: 140, easing: EASE_IN, fill: 'forwards' },
  );
  menuCloseAnim = anim;
  void anim.finished
    .then(() => {
      if (menuCloseAnim !== anim) return;
      menuCloseAnim = null;
      modelMenu.hidden = true;
      modelMenu.style.pointerEvents = '';
      anim.cancel();
    })
    .catch(() => {
      if (menuCloseAnim === anim) menuCloseAnim = null;
    });
}

function onMenuKeyDown(e: KeyboardEvent): void {
  if (!menuOpen) return;
  const targetEl = e.target as HTMLElement | null;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeMenu(true);
    return;
  }
  const inModels = !!targetEl?.closest('.model-pane');
  const inTiers = !!targetEl?.closest('.tier-pane');
  if (inModels) {
    const items = [...modelPane.querySelectorAll<HTMLButtonElement>('.model-item')];
    const idx = items.indexOf(targetEl as HTMLButtonElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = items[(idx + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length];
      next?.focus();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      const tierBtn = tierList.querySelector<HTMLButtonElement>('.tier-item.selected, .tier-item.preselected')
        ?? tierList.querySelector<HTMLButtonElement>('.tier-item');
      tierBtn?.focus();
    }
  } else if (inTiers) {
    const items = [...tierList.querySelectorAll<HTMLButtonElement>('.tier-item')];
    const idx = items.indexOf(targetEl as HTMLButtonElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = items[(idx + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length];
      next?.focus();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      modelPane.querySelector<HTMLButtonElement>(`.model-item[data-prefix="${hoveredPrefix}"]`)?.focus();
    }
  }
}

export function initChats(root: HTMLElement): void {
  document.body.append(modelMenu);
  root.append(
    h('div', { class: 'page-head' }, h('h1', null, '聊天'), h('span', { class: 'hint' }, '最近 50 个，按最后一条消息排序')),
    h(
      'div',
      { class: 'page-body' },
      tableWrap,
      empty,
      h(
        'div',
        { class: 'actionbar' },
        target,
        modelTrigger,
        btnApply,
        btnDefault,
        btnUnlock,
        btnWarm,
        btnContext,
        msg,
      ),
    ),
  );
  modelTrigger.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      openMenu(true);
    } else if (e.key === 'Escape' && menuOpen) {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
    }
  });
  modelMenu.addEventListener('keydown', onMenuKeyDown);
  document.addEventListener('pointerdown', (e) => {
    if (!menuOpen) return;
    const t = e.target as Node | null;
    if (t && (modelTrigger.contains(t) || modelMenu.contains(t))) return;
    closeMenu();
  });
  window.addEventListener('resize', () => menuOpen && positionMenu());
  on('page', () => closeMenu());
  on('chats', render);
  render();
}

export async function loadModelChoices(): Promise<void> {
  const result = await api<Array<Partial<ModelChoice> & { id: string; family: string; label: string }>>('/api/models');
  if (result.status !== 200 || !Array.isArray(result.body)) return;
  models = result.body.map(normalizeChoice);
  buildModelPane();
  render();
}

function find(key: string): Chat | undefined {
  return app.chats.find((c) => c.chatKey === key);
}

function chatDisplayParts(c: Chat): { isGroup: boolean; name: string; sub: string; tip: string } {
  const isGroup = c.type === 'group' || c.chatKey.startsWith('group:');
  const rawId = c.targetId || (c.chatKey.includes(':') ? c.chatKey.slice(c.chatKey.indexOf(':') + 1) : c.chatKey);
  const shortId = rawId.slice(0, 8);
  if (isGroup) {
    const hasName = !!c.groupName?.trim();
    const name = hasName ? c.groupName!.trim() : c.label.replace(/^群\s+/, '') || shortId;
    const meta: string[] = [];
    if (c.groupMemberNum && c.groupMemberNum > 0) meta.push(`${c.groupMemberNum} 人`);
    if (hasName && c.lastSenderName) meta.push(`最近：${c.lastSenderName}`);
    meta.push(shortId);
    const tip = hasName ? `${name}（${c.chatKey}）` : `${c.label}（${c.chatKey}）`;
    return { isGroup: true, name, sub: meta.join(' · '), tip };
  }
  const name = c.label.replace(/^私聊\s+/, '') || shortId;
  return { isGroup: false, name, sub: shortId, tip: `${c.label}（${c.chatKey}）` };
}

function render(): void {
  tableWrap.style.display = app.chats.length ? '' : 'none';
  empty.style.display = app.chats.length ? 'none' : '';
  tbody.replaceChildren(
    ...app.chats.map((c) => {
      const st = c.session?.state;
      const info = chatDisplayParts(c);
      return h(
        'tr',
        { class: `row${c.chatKey === selected ? ' selected' : ''}`, tabIndex: 0, onclick: () => pick(c.chatKey), onkeydown: (e: KeyboardEvent) => e.key === 'Enter' && pick(c.chatKey) },
        h('td', { class: 'state' }, sessionDot(st), c.locked ? `第三方接管（${c.lockedBy ?? 'MCP'}）` : c.session ? sessionStateText(st!) : '未启动'),
        h(
          'td',
          { class: 'chat-identity-cell', title: info.tip },
          h(
            'div',
            { class: 'chat-identity' },
            h(
              'div',
              { class: 'chat-identity-top' },
              h('span', { class: `chat-kind-tag${info.isGroup ? ' group' : ''}` }, info.isGroup ? '群聊' : '私聊'),
              h('span', { class: 'chat-identity-name' }, info.name),
            ),
            h('div', { class: 'chat-identity-sub' }, info.sub),
          ),
        ),
        h('td', null, backendText(c.backend)),
        h('td', { title: c.locked ? `临时接管，解除后恢复：${c.baseModelLabel ?? '默认模型'}` : c.modelLabel },
          c.locked ? `${c.modelLabel}（临时）` : formatModel(c.model, c.modelLabel, true)),
        h('td', { title: c.lastPreview }, c.lastPreview),
        h('td', null, ago(c.updatedAt)),
      );
    }),
  );
  updateActions();
}

function updateActions(): void {
  const c = find(selected);
  target.textContent = c ? c.label : '没有选中聊天';
  target.title = c ? c.chatKey : '';
  const value = activeValue();
  const parsed = parseModel(value);
  modelTrigger.dataset.value = value;
  if (parsed.choice) {
    const parts: Node[] = [h('span', { class: 'model-trigger-name' }, parsed.choice.label)];
    if (parsed.tier) parts.push(h('span', { class: 'model-trigger-tier' }, tierZh(parsed.tier)));
    triggerText.replaceChildren(...parts);
  } else {
    triggerText.textContent = '选择模型';
  }
  modelTrigger.disabled = !c || !models.length || saving;
  if (modelTrigger.disabled) closeMenu();
  if (menuOpen) syncMenuState();
  btnApply.disabled = modelTrigger.disabled || !value || (c?.pinned === true && c.model === value);
  btnDefault.hidden = !c?.pinned;
  btnDefault.disabled = saving;
  btnUnlock.hidden = !c?.locked;
  btnUnlock.disabled = saving;
  btnContext.disabled = !c;
  btnWarm.disabled = !c || c.backend === 'client' || !!c.session || !!c.locked;
  btnWarm.title = c?.locked ? '第三方接管中，不需要本地 CLI 进程' : c?.backend === 'client' ? '交给 MCP 客户端的聊天没有 CLI 进程' : c?.session ? '这个聊天已经有常驻进程了' : '';
}

function pick(key: string): void {
  selected = key;
  draft = null;
  closeMenu();
  setMsg('');
  render();
}

function setMsg(text: string, kind: '' | 'ok' | 'bad' = ''): void {
  msg.textContent = text;
  msg.title = text;
  msg.className = `msg ${kind}`;
}

async function setModel(value: string): Promise<void> {
  const c = find(selected);
  if (!c || saving) return;
  closeMenu();
  saving = true;
  updateActions();
  try {
    const r = await api<{ ok: boolean; modelLabel?: string; error?: string }>('/api/chats/model', {
      chatKey: c.chatKey,
      model: value || undefined,
    });
    await Promise.all([refreshChats(), refreshSessions()]);
    if (selected !== c.chatKey) return;
    if (r.body?.ok) {
      draft = null;
      const updated = find(c.chatKey)?.model ?? value;
      const label = formatModel(updated, r.body.modelLabel ?? updated, true);
      setMsg(value ? '已切到 ' + label + '，下一条消息生效。' : '已恢复跟随默认模型。', 'ok');
    } else {
      setMsg('切换失败：' + (r.body?.error ?? r.status), 'bad');
    }
  } finally {
    saving = false;
    updateActions();
  }
}

async function unlock(): Promise<void> {
  const c = find(selected);
  if (!c || saving) return;
  saving = true;
  updateActions();
  try {
    const r = await api<{ ok: boolean; unlocked?: boolean; modelLabel?: string; unlockedFrom?: string; error?: string }>('/api/chats/unlock', { chatKey: c.chatKey });
    await Promise.all([refreshChats(), refreshSessions()]);
    if (selected !== c.chatKey) return;
    if (r.body?.ok) {
      draft = null;
      setMsg(r.body.unlocked ? `已解除 ${r.body.unlockedFrom} 的接管，恢复 ${r.body.modelLabel}。` : '这个聊天没有被临时接管。', 'ok');
    } else {
      setMsg('解除失败：' + (r.body?.error ?? r.status), 'bad');
    }
  } finally {
    saving = false;
    updateActions();
  }
}

async function warm(): Promise<void> {
  const c = find(selected);
  if (!c) return;
  btnWarm.disabled = true;
  setMsg('正在启动…');
  const r = await api<{ ok: boolean; error?: string; session?: Session }>('/api/chats/warm', { chatKey: c.chatKey });
  if (!r.body?.ok) {
    setMsg(`没有成功：${r.body?.error ?? r.status}`, 'bad');
    updateActions();
    return;
  }
  setMsg('已提前启动，下一条消息直接用这个进程。', 'ok');
  await Promise.all([refreshChats(), refreshSessions()]);
  if (r.body.session?.id) {
    goTo('sessions');
    await selectSession(r.body.session.id);
  }
}
