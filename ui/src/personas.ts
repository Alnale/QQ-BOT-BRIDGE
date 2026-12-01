// Persona cards and active selection are scoped to the consumer.
import { app, on } from './app.ts';
import { api, inHost, onEvent, post } from './bridge.ts';
import { confirmDialog, fmtWhen, h, toast } from './util.ts';
import { stagger } from './motion.ts';

type Row = { id: string; name: string; revision?: number; updated_at?: number; active?: boolean };
type Item = Row & { text: string; restartRequired?: boolean };
type Listing = { items: Row[]; active: string };
type Fields = { id?: string; name?: string; text?: string; if_revision?: number; query?: string };

const targets = {
  claude: { label: 'Claude', effect: '新启动的 Claude 会话会载入这套人设。已运行的 Claude 常驻进程需要重启。' },
  gemini: { label: 'Gemini', effect: '从下一条 Gemini QQ 消息生效。已连接的 Gemini MCP 客户端重新连接后会收到新指引。' },
  deepseek: { label: 'DeepSeek', effect: '从下一条 DeepSeek QQ 消息生效。' },
  'third-party': { label: '第三方', effect: '通过 QQ Bot MCP 发送给第三方客户端。重新连接可取到最新指引。' },
} as const;
type Target = keyof typeof targets;
const personas = <T>(target: Target, action: string, fields: Fields) => api<T & { error?: string; restartRequired?: boolean }>('/api/personas', { target, action, ...fields });
const revision = (item: Row) => item.revision ?? 0;
const meta = (item: Row, ...extra: string[]) => [`第 ${revision(item)} 版`, fmtWhen(item.updated_at), ...extra].map((part) => h('span', null, part));

export function initPersonas(root: HTMLElement): void {
  let target: Target = 'claude';
  let rows: Row[] = [];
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
  const rowList = h('div', { class: 'library-rows' });
  const scope = h('select', { class: 'model-select scope-select', 'aria-label': '应用人设的程序', onchange: () => {
    target = scope.value as Target;
    effect.textContent = targets[target].effect;
    search.value = '';
    reset();
  } }, ...Object.entries(targets).map(([value, option]) => h('option', { value }, option.label)));
  const effect = h('p', { class: 'note' }, targets[target].effect);
  const summary = h('div', { class: 'library-summary', role: 'status' });
  const detail = h('div', { class: 'library-detail', 'aria-label': '人设卡详情' });
  root.append(
    h('div', { class: 'library-heading' }, h('h1', null, '人设卡'), refreshButton, add),
    h('div', { class: 'library-toolbar' }, scope, effect, search),
    h('div', { class: 'library-workspace' }, h('div', { class: 'library-results' }, summary, rowList), detail),
  );

  const editor = h('dialog', { class: 'library-editor', 'aria-labelledby': 'persona-editor-title' });
  document.body.append(editor);

  function reset(): void {
    clearTimeout(searchTimer);
    rows = [];
    selected = '';
    current = undefined;
    detailError = '';
    detailLoading = false;
    detailVersion++;
    listKey = '';
    renderRows();
    renderDetail();
    void refresh();
  }

  function renderRows(): void {
    const focusId = document.activeElement instanceof HTMLButtonElement ? document.activeElement.dataset.id : undefined;
    rowList.replaceChildren(...rows.map((item) =>
      h('button', {
        class: 'library-row', 'aria-pressed': selected === item.id ? 'true' : 'false',
        'data-id': item.id, type: 'button', onclick: () => void select(item.id),
      },
        h('span', { class: 'library-row-name', title: item.name }, item.name),
        item.active ? h('span', { class: 'persona-badge' }, '启用') : null,
        h('span', { class: 'library-meta' }, ...meta(item)),
      ),
    ));
    if (focusId) [...rowList.querySelectorAll('button')].find((row) => row.dataset.id === focusId)?.focus({ preventScroll: true });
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
    const r = await personas<Listing>(target, 'list', { query: search.value.trim() });
    if (version !== listVersion) return;
    listing = false;
    if (r.status !== 200) {
      listKey = '';
      summary.textContent = r.body?.error ?? '无法读取人设卡';
      return;
    }
    rows = r.body.items;
    const entry = rows.find((row) => row.id === selected) ?? rows[0];
    const changedSelection = selected !== (entry?.id ?? '');
    const key = JSON.stringify([rows, r.body.active]);
    if (changedSelection) selected = entry?.id ?? '';
    if (changedSelection || key !== listKey) renderRows();
    listKey = key;
    if (!entry) {
      current = undefined;
      detailLoading = false;
      detailError = '';
      detailVersion++;
      if (!quiet || changedSelection) renderDetail();
    } else if (forceDetail || changedSelection || (!detailLoading && (!current || revision(entry) !== revision(current)))) {
      await select(entry.id);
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
    const r = await personas<Item>(target, 'get', { id });
    if (version !== detailVersion) return;
    detailLoading = false;
    if (r.status === 200) current = r.body;
    else detailError = r.body?.error ?? '无法读取人设卡';
    renderDetail();
  }

  function renderDetail(): void {
    const item = current;
    if (!item) {
      detail.replaceChildren(h('div', { class: 'library-placeholder' },
        detailLoading ? '正在读取人设卡…' : detailError || (rows.length ? '选择一张人设卡查看内容' : '人设卡内容将在这里显示')));
      return;
    }
    const actions = h('div', { class: 'library-actions' },
      h('button', { onclick: () => edit(item) }, '编辑'),
      item.active ? null : h('button', { class: 'primary', onclick: () => void activate(item) }, '启用'),
      h('button', { onclick: () => {
        post({ kind: 'copy', text: item.text });
        toast('已复制');
      } }, '复制'),
      h('button', { class: 'danger', onclick: () => void remove(item) }, '删除'),
    );
    detail.replaceChildren(
      h('div', { class: 'library-item-head' },
        h('div', { class: 'library-item-title' },
          h('h2', { class: 'selectable' }, item.name),
          h('div', { class: 'library-meta' }, ...meta(item, ...(item.active ? ['正在启用'] : []))),
        ),
        actions,
      ),
      h('div', { class: 'library-preview' }, h('pre', { class: 'selectable' }, item.text)),
    );
    stagger(detail, '.library-item-head, .library-preview', 0);
  }

  function edit(item?: Item): void {
    if (editor.open) return;
    const editedTarget = target;
    let busy = false;
    const name = h('input', { type: 'text', value: item?.name ?? '', maxlength: 512, placeholder: '例如：默认人设', required: true });
    const contents = h('textarea', { rows: 14, required: true, value: item?.text ?? '', placeholder: '输入人设指引' });
    const formError = h('p', { class: 'library-form-error', role: 'alert' });
    const cancel = h('button', { type: 'button', onclick: () => editor.close() }, '取消');
    const submit = h('button', { type: 'submit', class: 'primary' }, '保存');
    const form = h('form', null,
      h('h2', { id: 'persona-editor-title' }, `${item ? '编辑' : '新建'} ${targets[editedTarget].label} 人设卡`),
      h('label', null, '名称', name),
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
      for (const input of [name, contents, cancel, submit]) input.disabled = true;
      formError.textContent = '';
      submit.textContent = '正在保存…';
      const fields: Fields = { name: name.value.trim(), text: contents.value };
      if (item) Object.assign(fields, { id: item.id, if_revision: revision(item) });
      const r = await personas<Item>(editedTarget, item ? 'update' : 'save', fields);
      busy = false;
      for (const input of [name, contents, cancel, submit]) input.disabled = false;
      submit.textContent = '保存';
      if (r.status !== 200) {
        formError.textContent = r.body?.error ?? '保存失败';
        return;
      }
      editor.close();
      toast(r.body?.restartRequired ? '已保存，重启常驻进程后生效' : item ? '已保存修改' : '已新建人设卡');
      if (target === editedTarget) {
        selected = r.body.id;
        void refresh(true);
      }
    };
    editor.showModal();
    name.focus();
  }

  async function activate(item: Item): Promise<void> {
    const chosen = target;
    if (!await confirmDialog(`为 ${targets[chosen].label} 启用「${item.name}」？${targets[chosen].effect}`, '启用')) return;
    const r = await personas<Item>(chosen, 'activate', { id: item.id });
    toast(r.status === 200 ? (r.body.restartRequired ? '已启用，重启 Claude 常驻进程后生效' : '已启用') : r.body?.error ?? '启用失败');
    if (target === chosen) void refresh(true);
  }

  async function remove(item: Item): Promise<void> {
    const chosen = target;
    if (!await confirmDialog('确定删除「' + item.name + '」？', '删除')) return;
    const r = await personas(chosen, 'delete', { id: item.id, if_revision: revision(item) });
    toast(r.status === 200 ? '已删除' : r.body?.error ?? '删除失败');
    if (target === chosen) void refresh(true);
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
