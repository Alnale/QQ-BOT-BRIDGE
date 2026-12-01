// 常驻进程: the resident CLI processes, and the selected one's details and live output.
import { api, post } from './bridge.ts';
import { app, on, refreshSessions } from './app.ts';
import type { LogEntry, Session } from './types.ts';
import { ago, fmtTime, followBottom, h, sessionDot, sessionStateText } from './util.ts';
import { stagger, streamText } from './motion.ts';

let selected = '';
let live: { el: HTMLElement; text: HTMLElement } | null = null; // the answer being streamed

const tbody = h('tbody');
const listEmpty = h(
  'div',
  { class: 'empty' },
  h('strong', null, '还没有常驻进程'),
  h('span', null, 'QQ 里有人发消息时，会为那个聊天启动一个 CLI 进程并一直留着，下一条消息直接用它。'),
);
const tableWrap = h(
  'div',
  { class: 'table-wrap' },
  h(
    'table',
    null,
    h('colgroup', null, h('col', { style: 'width:96px' }), h('col'), h('col', { style: 'width:72px' }), h('col', { style: 'width:76px' })),
    h('thead', null, h('tr', null, h('th', null, '状态'), h('th', null, '聊天'), h('th', null, 'CLI'), h('th', { style: 'text-align:right' }, '内存'))),
    tbody,
  ),
);

const title = h('h2');
const chips = h('div', { class: 'row-buttons' });
const btnContext = h('button', { onclick: () => openContext(selected) }, '消息上下文');
const btnRestart = h('button', { onclick: () => act('restart') }, '重启');
const btnStop = h('button', { class: 'danger', onclick: () => act('stop') }, '停止');
const facts = h('dl', { class: 'facts selectable' });
const output = h('div', { class: 'output' });
const follow = followBottom(output);
const detailBody = h(
  'div',
  { class: 'detail', style: 'display:none' },
  h('div', { class: 'detail-head' }, title, h('div', { class: 'detail-actions row-buttons' }, btnContext, btnRestart, btnStop), chips),
  facts,
  output,
);
const detailEmpty = h(
  'div',
  { class: 'empty' },
  h('strong', null, '选一个进程'),
  h('span', null, '可以看到它收到的消息、它的回答和工具调用，回答正在生成时会实时显示。'),
);

export function initSessions(root: HTMLElement): void {
  root.append(
    h('div', { class: 'page-head' }, h('h1', null, '常驻进程'), h('span', { class: 'hint', id: 'sessCount' })),
    h(
      'div',
      { class: 'split' },
      h('div', { class: 'list-pane' }, tableWrap, listEmpty),
      h('div', { class: 'detail' }, detailBody, detailEmpty),
    ),
  );
  on('sessions', render);
  render();
}

function find(id: string): Session | undefined {
  return app.sessions.find((s) => s.id === id);
}

function render(): void {
  const list = app.sessions;
  tableWrap.style.display = list.length ? '' : 'none';
  listEmpty.style.display = list.length ? 'none' : '';
  const alive = list.filter((s) => s.state !== 'exited').length;
  document.getElementById('sessCount')!.textContent = list.length ? `${alive} 个在运行${list.length > alive ? `，${list.length - alive} 个已结束` : ''}` : '';
  // Keep row identity stable so the second click hits the same row after a selection or a live update.
  const existing = new Map(Array.from(tbody.rows, (row) => [row.dataset.session, row]));
  list.forEach((session, index) => {
    const row = existing.get(session.id) ?? h('tr', {
      'data-session': session.id, tabIndex: 0,
      onclick: () => select(session.id),
      ondblclick: () => openContext(session.id),
      onkeydown: (event: KeyboardEvent) => rowKey(event, session.id),
    }, h('td', {class:'state'}), h('td'), h('td'), h('td', {class:'num'}));
    existing.delete(session.id);
    row.className = session.id === selected ? 'row selected' : 'row';
    const state = row.cells[0];
    if (state.dataset.state !== session.state) {
      state.dataset.state = session.state;
      state.replaceChildren(sessionDot(session.state), sessionStateText(session.state));
    }
    const values = [session.label || session.chatKey, session.backend, session.stats ? String(session.stats.memoryMb) + ' MB' : ''];
    values.forEach((value, column) => {
      const cell = row.cells[column + 1];
      if (cell.textContent !== value) cell.textContent = value;
    });
    row.cells[1].title = session.chatKey;
    if (tbody.rows[index] !== row) tbody.insertBefore(row, tbody.rows[index] ?? null);
  });
  for (const stale of existing.values()) stale.remove();
  if (selected && !find(selected)) {
    selected = '';
    live = null;
  }
  renderDetail();
}

function rowKey(e: KeyboardEvent, id: string): void {
  const i = app.sessions.findIndex((s) => s.id === id);
  const next = e.key === 'ArrowDown' ? app.sessions[i + 1] : e.key === 'ArrowUp' ? app.sessions[i - 1] : undefined;
  if (e.key === 'Enter') { if (e.ctrlKey) openContext(id); else select(id); }
  if (!next) return;
  e.preventDefault();
  select(next.id);
  (tbody.children[app.sessions.indexOf(next)] as HTMLElement | undefined)?.focus();
}

function openContext(id: string): void {
  const s = find(id);
  if (s) post({ kind: 'open-context', chatKey: s.chatKey, backend: s.backend, title: s.label || s.chatKey });
}

function fact(label: string, value: string, cls = '', unit = '', sub = ''): HTMLElement {
  return h(
    'div',
    { class: cls, title: sub ? `${label}：${value}${unit}（${sub}）` : `${label}：${value}${unit}` },
    h('dt', null, h('span', { class: 'fact-label' }, label), sub ? h('span', { class: 'fact-sub', title: sub }, sub) : null),
    h('dd', { title: value + unit }, value, unit ? h('small', null, unit) : null),
  );
}

function renderDetail(): void {
  const s = find(selected);
  detailBody.style.display = s ? '' : 'none';
  detailEmpty.style.display = s ? 'none' : '';
  if (!s) return;
  title.textContent = s.label || s.chatKey;
  title.title = s.chatKey;
  chips.replaceChildren(
    h('span', { class: 'chip' }, sessionDot(s.state), sessionStateText(s.state)),
    h('span', { class: 'chip' }, s.backend),
    h('span', { class: 'chip' }, `${fmtTime(s.startedAt)} 启动`),
  );
  const mem = s.stats ? String(s.stats.memoryMb) : '—';
  const kids = s.stats?.children?.length ? s.stats.children.map((c) => `${c.name} ${c.mb} MB`).join('，') : '';
  facts.replaceChildren(
    fact('已处理', String(s.turns), 'num fact-turns', '轮'),
    fact('内存', mem, 'num fact-mem', s.stats ? 'MB' : '', kids ? `含 ${kids}` : '含子进程'),
    fact('PID', s.pid ? String(s.pid) : '—', 'num fact-pid'),
    fact('最近活动', ago(s.lastActiveAt), 'metric fact-active'),
    fact('模型', s.model || '默认模型', 'wide fact-model'),
    fact('会话', s.convId || '—', 'wide mono fact-conv'),
  );
  btnStop.disabled = s.state === 'exited';
  btnStop.textContent = s.state === 'busy' ? '中断并停止' : '停止';
}

export async function select(id: string): Promise<void> {
  if (id === selected) return;
  selected = id;
  live = null;
  output.replaceChildren();
  for (const row of tbody.rows) row.classList.toggle('selected', row.dataset.session === id);
  renderDetail();
  stagger(detailBody, '.detail-head, .facts > div, .output', 0, 12);
  const r = await api<LogEntry[]>(`/api/sessions/${id}/log`);
  if (selected !== id || r.status !== 200 || !Array.isArray(r.body)) return;
  output.replaceChildren();
  live = null;
  for (const e of r.body) appendEntry(e);
  output.scrollTop = output.scrollHeight;
  follow.stick();
}

async function act(action: 'stop' | 'restart'): Promise<void> {
  const id = selected;
  if (!id) return;
  btnRestart.disabled = btnStop.disabled = true;
  const r = await api<{ ok: boolean; session?: Session }>(`/api/sessions/${id}/${action}`, {});
  btnRestart.disabled = false;
  await refreshSessions();
  if (r.body?.session?.id) {
    selected = '';
    await select(r.body.session.id);
  }
}

// Set like a script: who speaks is a cue above the line, tools and system notes are stage directions.
const LABELS: Record<string, string> = { in: '发给 CLI', out: '回答', tool: '工具', info: '信息', warn: '警告', err: '错误', sys: '系统' };

// fresh: it arrived live, so it develops in; history loaded in bulk just appears.
function appendEntry(e: LogEntry, fresh = false): void {
  const kind = LABELS[e.kind] ? e.kind : 'sys';
  const block = kind === 'in' || kind === 'out';
  output.append(
    h(
      'div',
      { class: `entry ${kind}${block ? ' block' : ''}${fresh ? ' fresh' : ''}` },
      h('span', { class: 'when' }, fmtTime(e.ts)),
      h('span', { class: 'label' }, LABELS[kind]),
      h('span', { class: 'text' }, e.text),
    ),
  );
  while (output.childElementCount > 1500) output.firstElementChild!.remove();
  follow.stick();
}

export function onLog(id: string, entry: LogEntry): void {
  if (id !== selected) return;
  if (live && (entry.kind === 'out' || entry.kind === 'err')) {
    live.el.remove();
    live = null;
  }
  appendEntry(entry, true);
}

export function onDelta(id: string, text: string): void {
  if (id !== selected) return;
  if (!live) {
    const t = h('span', { class: 'text' });
    const el = h('div', { class: 'entry live block fresh' }, h('span', { class: 'when' }, fmtTime(Date.now())), h('span', { class: 'label' }, '正在回答'), t);
    output.append(el);
    live = { el, text: t };
  }
  streamText(live.text, text);
  follow.stick();
}
