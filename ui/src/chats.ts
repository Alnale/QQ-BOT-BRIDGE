// 聊天: who answers each chat and with which model; switch the model or start its CLI ahead of time.
import { api, post } from './bridge.ts';
import { app, goTo, on, refreshChats, refreshSessions } from './app.ts';
import { select as selectSession } from './sessions.ts';
import type { Chat, Session } from './types.ts';
import { ago, backendText, h, sessionDot, sessionStateText } from './util.ts';

interface ModelChoice {
  id: string;
  family: string;
  label: string;
}

let models: ModelChoice[] = [];
let selected = '';
let draft: string | null = null;
let saving = false;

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
      h('col', { style: 'width:20%' }),
      h('col', { style: 'width:132px' }),
      h('col', { style: 'width:150px' }),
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
const model = h(
  'select',
  { id: 'chat-model', class: 'model-select', 'aria-label': '聊天模型', disabled: true },
  h('option', { value: '', disabled: true, hidden: true }, '选择模型'),
);
const btnApply = h('button', { class: 'primary', disabled: true, onclick: () => setModel(model.value) }, '切换模型');
const btnDefault = h('button', { class: 'ghost', hidden: true, onclick: () => setModel('') }, '跟随默认');
const btnUnlock = h('button', { class: 'ghost', hidden: true, onclick: () => unlock() }, '解除接管');
const btnContext = h('button', { disabled: true, onclick: () => {
  const chat = find(selected);
  if (chat) post({kind: 'open-context', chatKey: chat.chatKey, backend: chat.backend === 'claude' ? 'claude' : 'agy', title: chat.label});
}}, '消息上下文');
const btnWarm = h('button', { disabled: true, onclick: () => warm() }, '提前启动 CLI');
const msg = h('span', { class: 'msg', role: 'status' });

export function initChats(root: HTMLElement): void {
  root.append(
    h('div', { class: 'page-head' }, h('h1', null, '聊天'), h('span', { class: 'hint' }, '最近 50 个，按最后一条消息排序')),
    h(
      'div',
      { class: 'page-body card' },
      tableWrap,
      empty,
      h(
        'div',
        { class: 'actionbar' },
        target,
        model,
        btnApply,
        btnDefault,
        btnUnlock,
        btnWarm,
        btnContext,
        msg,
      ),
    ),
  );
  model.addEventListener('change', () => {
    draft = model.value;
    setMsg('');
    updateActions();
  });
  on('chats', render);
  render();
}

export async function loadModelChoices(): Promise<void> {
  const result = await api<ModelChoice[]>('/api/models');
  if (result.status !== 200 || !Array.isArray(result.body)) return;
  models = result.body;
  for (const family of new Set(models.map((choice) => choice.family))) {
    const group = h('optgroup', { label: family });
    for (const choice of models.filter((entry) => entry.family === family)) {
      group.append(h('option', { value: choice.id }, choice.label));
    }
    model.append(group);
  }
  render();
}

function choiceFor(id: string): ModelChoice | undefined {
  // Older sessions can store a different reasoning level for the same model.
  const familyId = (value: string) => value.replace(/-(low|medium|high|xhigh|max)$/, '');
  return models.find((choice) => familyId(choice.id) === familyId(id));
}

function find(key: string): Chat | undefined {
  return app.chats.find((c) => c.chatKey === key);
}

function render(): void {
  tableWrap.style.display = app.chats.length ? '' : 'none';
  empty.style.display = app.chats.length ? 'none' : '';
  tbody.replaceChildren(
    ...app.chats.map((c) => {
      const st = c.session?.state;
      const choice = choiceFor(c.model);
      return h(
        'tr',
        { class: `row${c.chatKey === selected ? ' selected' : ''}`, tabIndex: 0, onclick: () => pick(c.chatKey), onkeydown: (e: KeyboardEvent) => e.key === 'Enter' && pick(c.chatKey) },
        h('td', { class: 'state' }, sessionDot(st), c.locked ? `第三方接管（${c.lockedBy ?? 'MCP'}）` : c.session ? sessionStateText(st!) : '未启动'),
        h('td', { title: c.chatKey }, c.label),
        h('td', null, backendText(c.backend)),
        h('td', { title: c.locked ? `临时接管，解除后恢复：${c.baseModelLabel ?? '默认模型'}` : c.modelLabel },
          c.locked ? `${c.modelLabel}（临时）` : choice ? choice.family + ' ' + choice.label : c.modelLabel),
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
  model.value = draft ?? (c ? choiceFor(c.locked ? c.baseModel ?? '' : c.model)?.id ?? '' : '');
  model.disabled = !c || !models.length || saving;
  btnApply.disabled = model.disabled || !model.value || (c?.pinned === true && c.model === model.value);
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
      const choice = choiceFor(find(c.chatKey)?.model ?? value);
      const label = choice ? choice.family + ' ' + choice.label : r.body.modelLabel;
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
