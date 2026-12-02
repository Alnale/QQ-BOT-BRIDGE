// Unified persona cards: bind any card to any AI backend (at most one card per backend), or unbind cleanly.
import { app, on } from './app.ts';
import { api, inHost, onEvent, post } from './bridge.ts';
import { confirmDialog, fmtWhen, h, toast } from './util.ts';
import { stagger } from './motion.ts';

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

  function renderBindings(): void {
    bindingsBar.replaceChildren(...targetOrder.map((t) => {
      const id = bindings[t];
      const name = cardName(id);
      const jump = id
        ? h('button', {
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
          }, name)
        : h('span', { class: 'persona-slot-empty' }, '未绑定（默认）');
      return h('div', { class: `persona-slot${id ? ' bound' : ''}`, 'data-target': t },
        h('div', { class: 'persona-slot-head' },
          h('span', { class: 'persona-slot-label' }, targets[t].label),
          id ? h('button', { type: 'button', class: 'persona-slot-unbind', onclick: () => void unbind(t) }, '解绑') : null,
        ),
        jump,
      );
    }));
  }

  function renderRows(): void {
    const focusId = document.activeElement instanceof HTMLButtonElement ? document.activeElement.dataset.id : undefined;
    rowList.replaceChildren(...rows.map((item) => {
      const bound = boundTargetsOf(item);
      return h('button', {
        class: 'library-row', 'aria-pressed': selected === item.id ? 'true' : 'false',
        'data-id': item.id, type: 'button', onclick: () => void select(item.id),
      },
        h('span', { class: 'library-row-name', title: item.name }, item.name),
        bound.length
          ? h('span', { class: 'persona-badges' }, ...bound.map((t) => h('span', { class: 'persona-badge' }, targets[t].label)))
          : null,
        h('span', { class: 'library-meta' }, ...meta(item)),
      );
    }));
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
      renderDetail();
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

  function renderDetail(): void {
    const item = current;
    if (!item) {
      detail.replaceChildren(h('div', { class: 'library-placeholder' },
        detailLoading ? '正在读取人设卡…' : detailError || (rows.length ? '选择一张人设卡查看内容' : '还没有人设卡，可点击右上角「新建人设卡」；无人设卡时各 AI 后端将正常使用默认设置')));
      return;
    }
    const itemTargets = boundTargetsOf(item);
    const actions = h('div', { class: 'library-actions' },
      h('button', { onclick: () => edit(item) }, '编辑'),
      h('button', { onclick: () => {
        post({ kind: 'copy', text: item.text });
        toast('已复制');
      } }, '复制'),
      h('button', { class: 'danger', onclick: () => void remove(item) }, '删除'),
    );

    const bindPanel = h('div', { class: 'persona-bind-panel' },
      h('div', { class: 'persona-bind-head' },
        h('div', null,
          h('strong', null, '绑定 AI 后端'),
          h('span', { class: 'persona-bind-hint' }, '每个 AI 后端同时仅绑定一张人设卡'),
        ),
        itemTargets.length
          ? h('button', { type: 'button', onclick: () => void unbindAllForCard(item) }, '全部解绑')
          : null,
      ),
      h('div', { class: 'persona-bind-grid' }, ...targetOrder.map((t) => {
        const curId = bindings[t];
        const isHere = curId === item.id;
        const otherName = curId && !isHere ? cardName(curId) : '';
        return h('div', { class: `persona-bind-item${isHere ? ' bound' : ''}` },
          h('div', { class: 'persona-bind-info' },
            h('span', { class: 'persona-bind-name' }, targets[t].label),
            h('span', { class: 'persona-bind-state' },
              isHere ? '已绑定此卡' : otherName ? `当前：${otherName}` : '未绑定'),
          ),
          isHere
            ? h('button', { type: 'button', onclick: () => void unbind(t, item) }, '解绑')
            : h('button', { type: 'button', class: otherName ? '' : 'primary', onclick: () => void bind(t, item, otherName) }, otherName ? '改绑至此' : '绑定'),
        );
      })),
    );

    const statusText = itemTargets.length
      ? [`已绑定：${itemTargets.map((t) => targets[t].label).join('、')}`]
      : ['未绑定任何后端'];

    detail.replaceChildren(
      h('div', { class: 'library-item-head' },
        h('div', { class: 'library-item-title' },
          h('h2', { class: 'selectable' }, item.name),
          h('div', { class: 'library-meta' }, ...meta(item, ...statusText)),
        ),
        actions,
      ),
      bindPanel,
      h('div', { class: 'library-preview' }, h('pre', { class: 'selectable' }, item.text)),
    );
    stagger(detail, '.library-item-head, .persona-bind-panel, .library-preview', 0);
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
    void refresh(true);
  }

  async function unbind(t: Target, item?: Item): Promise<void> {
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
    void refresh(true);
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
    void refresh(true);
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
