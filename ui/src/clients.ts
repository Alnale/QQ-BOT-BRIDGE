// MCP 客户端: clients without their own adapter (Cursor, Claude Desktop, Codex...) that connect to the
// gateway's /mcp endpoint and take chats over.
import { post } from './bridge.ts';
import { app, on } from './app.ts';
import { ago, h, toast } from './util.ts';

const info = h('div', { class: 'info card' });
const tbody = h('tbody');
const empty = h('div', { class: 'empty' }, h('strong', null, '还没有客户端连过来'), h('span', null, '客户端第一次调用工具以后会出现在这里。'));
const tableWrap = h(
  'div',
  { class: 'card', style: 'overflow:hidden' },
  h(
    'table',
    null,
    h('colgroup', null, h('col'), h('col', { style: 'width:140px' }), h('col', { style: 'width:80px' }), h('col', { style: 'width:160px' })),
    h('thead', null, h('tr', null, h('th', null, '客户端'), h('th', null, '状态'), h('th', { style: 'text-align:right' }, '排队'), h('th', null, '最近联系'))),
    tbody,
  ),
);

export function initClients(root: HTMLElement): void {
  root.append(
    h('div', { class: 'page-head' }, h('h1', null, 'MCP 客户端')),
    h('div', { class: 'scroll' }, info, tableWrap, empty),
  );
  on('overview', render);
  render();
}

function render(): void {
  const o = app.overview;
  const url = o?.mcpUrl;
  if (url) {
    info.replaceChildren(
      h('p', null, '没有适配的客户端（Cursor、Claude Desktop、Codex 等）通过 MCP 接入网关，地址后面加上客户端的名字：'),
      h(
        'div',
        { class: 'url' },
        h('code', null, `${url}?client=<客户端名字>`),
        h('button', { onclick: () => (post({ kind: 'copy', text: `${url}?client=` }), toast('已复制 MCP 地址')) }, '复制 MCP 地址'),
        h('button', { onclick: () => (post({ kind: 'copy-token' }), toast('已复制 token')) }, '复制 token'),
      ),
      h('p', { class: 'hint', style: 'margin:0' }, '请求要带 token（Authorization: Bearer）。在 QQ 里发 /model client <名字>，或者让客户端调用 qq_claim_chat，就能把一个聊天交给它。'),
    );
  } else {
    info.replaceChildren(h('p', { style: 'margin:0' }, o ? 'MCP 服务没有开启（.env 里 QQ_MCP_PORT=0），或者端口被别的程序占用了，见网关日志。' : '正在读取…'));
  }
  const clients = o?.clients ?? [];
  tableWrap.style.display = clients.length ? '' : 'none';
  empty.style.display = clients.length ? 'none' : '';
  tbody.replaceChildren(
    ...clients.map((c) => {
      const dot = c.online ? (c.waiting ? 'green' : 'blue') : 'hollow';
      const seen = c.lastSeenAt ? Date.parse(c.lastSeenAt) : null;
      return h(
        'tr',
        null,
        h('td', null, c.transport === 'stdio' ? `${c.name}（stdio）` : c.name),
        h('td', { class: 'state' }, h('span', { class: `dot ${dot}` }), c.online ? (c.waiting ? '正在等消息' : '在线') : '离线'),
        h('td', { class: 'num' }, c.queued),
        h('td', { title: c.lastSeenAt ?? '' }, ago(seen)),
      );
    }),
  );
}
