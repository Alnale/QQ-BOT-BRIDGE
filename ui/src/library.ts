import { app, on } from './app.ts';
import { api, inHost, onEvent, openLibraryFile, pickLibraryFile, post } from './bridge.ts';
import { confirmDialog, fmtWhen, h, toast } from './util.ts';
import { stagger } from './motion.ts';

const labels = { text: '文本', image: '图片', video: '视频' } as const;
type Kind = keyof typeof labels;
type Entry = {
  id: string;
  kind: Kind;
  name: string;
  bytes: number;
  extension?: string;
  revision?: number;
  updated_at?: number;
};
type Item = Entry & { text?: string; file_path?: string };
type Listing = { items: Entry[]; next_before?: string };
type Fields = { id?: string; kind?: Kind; name?: string; text?: string; file_path?: string; if_revision?: number; query?: string; before?: string };

const library = <T>(action: string, fields: Fields) => api<T & { error?: string }>('/api/library', { action, ...fields });
const fileName = (path: string) => path.split(/[\\/]/).at(-1) ?? '';
const revision = (item: Entry) => item.revision ?? 0;
const metadata = (item: Entry) => {
  const size = item.bytes >= 1024 ** 2 ? (item.bytes / 1024 ** 2).toFixed(1) + ' MiB'
    : item.bytes >= 1024 ? (item.bytes / 1024).toFixed(1) + ' KiB' : item.bytes + ' 字节';
  return [item.extension?.toUpperCase(), size, fmtWhen(item.updated_at ?? Number(item.id.slice(0, 13)))].filter(Boolean).map((part) => h('span', null, part));
};

export function initLibrary(root: HTMLElement): void {
  let kind: Kind = 'text';
  let rows: Entry[] = [];
  let cursors: (string | undefined)[] = [undefined];
  let next: string | undefined;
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

  const add = h('button', { class: 'primary', onclick: () => edit() }, '新建文本');
  const refreshButton = h('button', { onclick: () => void refresh(true) }, '刷新');
  const search = h('input', {
    type: 'search', placeholder: '搜索名称', 'aria-label': '搜索媒体名称', maxlength: 512,
    oninput: () => {
      clearTimeout(searchTimer);
      searchTimer = window.setTimeout(reset, 220);
    },
  });
  const tabs = h('div', { class: 'library-tabs', role: 'radiogroup', 'aria-label': '素材类型' });
  for (const category of Object.keys(labels) as Kind[]) {
    tabs.append(h('label', null,
      h('input', { type: 'radio', name: 'library-kind', checked: kind === category, onchange: () => {
        kind = category;
        add.textContent = kind === 'text' ? '新建文本' : '导入' + labels[kind];
        reset();
      } }),
      h('span', null, labels[category]),
    ));
  }

  const rowList = h('div', { class: 'library-rows' });
  const summary = h('div', { class: 'library-summary', role: 'status' });
  const previous = h('button', { type: 'button', disabled: true, onclick: () => {
    if (cursors.length > 1) {
      cursors.pop();
      changePage();
    }
  } }, '上一页');
  const following = h('button', { type: 'button', disabled: true, onclick: () => {
    if (next) {
      cursors.push(next);
      changePage();
    }
  } }, '下一页');
  const pageIndex = h('span');
  const pager = h('div', { class: 'library-pager', hidden: true }, previous, pageIndex, following);
  const detail = h('div', { class: 'library-detail', 'aria-label': '条目详情' });
  root.append(
    h('div', { class: 'library-heading' }, h('h1', null, '媒体库'), refreshButton, add),
    h('div', { class: 'library-toolbar' }, tabs, search),
    h('div', { class: 'library-workspace' }, h('div', { class: 'library-results' }, summary, rowList, pager), detail),
  );

  const editor = h('dialog', { class: 'library-editor', 'aria-labelledby': 'library-editor-title' });
  document.body.append(editor);

  let entering = false; // the next listing is a new tab / search / page: its rows arrive in sequence

  function changePage(): void {
    entering = true;
    listKey = '';
    rowList.scrollTop = 0;
    void refresh();
  }

  function reset(): void {
    clearTimeout(searchTimer);
    cursors = [undefined];
    rows = [];
    selected = '';
    current = undefined;
    detailError = '';
    detailLoading = false;
    detailVersion++;
    listKey = '';
    next = undefined;
    renderRows();
    renderDetail();
    changePage();
  }

  function renderRows(): void {
    const focusId = document.activeElement instanceof HTMLButtonElement ? document.activeElement.dataset.id : undefined;
    rowList.replaceChildren(...rows.map((item) =>
      h('button', {
        class: 'library-row', 'aria-pressed': selected === item.id ? 'true' : 'false',
        'data-id': item.id, type: 'button', onclick: () => void select(item.id),
      },
        h('span', { class: 'library-row-name', title: item.name }, item.name),
        h('span', { class: 'library-meta' }, ...metadata(item)),
      ),
    ));
    if (focusId) [...rowList.querySelectorAll('button')].find((row) => row.dataset.id === focusId)?.focus({ preventScroll: true });
    if (entering && rows.length) {
      entering = false;
      stagger(rowList, '.library-row', 0, 16);
    }
    summary.textContent = rows.length ? '本页 ' + rows.length + ' 条'
      : search.value.trim() ? '没有匹配的条目' : '还没有' + labels[kind];
    pager.hidden = cursors.length === 1 && !next;
    previous.disabled = cursors.length === 1 || listing;
    following.disabled = !next || listing;
    pageIndex.textContent = '第 ' + cursors.length + ' 页';
  }

  async function refresh(forceDetail = false, quiet = false): Promise<void> {
    if (!inHost) {
      summary.textContent = '请在 QQ Bot 桌面程序中打开媒体库';
      return;
    }
    const version = ++listVersion;
    listing = true;
    if (!rows.length && !quiet) summary.textContent = '正在读取媒体库…';
    previous.disabled = following.disabled = true;
    const r = await library<Listing>('list', { kind, query: search.value.trim(), before: cursors.at(-1) });
    if (version !== listVersion) return;
    listing = false;
    if (r.status !== 200) {
      listKey = '';
      previous.disabled = cursors.length === 1;
      following.disabled = !next;
      summary.textContent = r.body?.error ?? '无法读取媒体库';
      return;
    }
    rows = r.body.items;
    next = r.body.next_before;
    if (!rows.length && cursors.length > 1) {
      cursors.pop();
      changePage();
      return;
    }
    const entry = rows.find((row) => row.id === selected) ?? rows[0];
    const changedSelection = selected !== (entry?.id ?? '');
    const key = JSON.stringify([rows, cursors.length, next]);
    if (changedSelection) selected = entry?.id ?? '';
    if (changedSelection || key !== listKey) renderRows();
    else {
      previous.disabled = cursors.length === 1;
      following.disabled = !next;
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
    const r = await library<Item>('get', { id });
    if (version !== detailVersion) return;
    detailLoading = false;
    if (r.status === 200) current = r.body;
    else detailError = r.body?.error ?? '无法读取条目';
    renderDetail();
  }

  function renderDetail(): void {
    const item = current;
    if (!item) {
      detail.replaceChildren(h('div', { class: 'library-placeholder' },
        detailLoading ? '正在读取条目…' : detailError || (rows.length ? '选择一条素材查看详情' : '素材详情将在这里显示')));
      return;
    }
    const more = h('details', { class: 'library-more' },
      h('summary', { 'aria-label': '更多条目操作' }, '更多'),
      h('div', null, h('button', { class: 'danger', onclick: () => {
        more.open = false;
        void remove(item);
      } }, '删除')),
    );
    const box = h('div', { class: 'library-preview' });
    const actions = h('div', { class: 'library-actions' },
      h('button', { onclick: () => edit(item) }, '编辑'),
      more,
    );
    if (item.kind === 'text') {
      box.append(h('pre', { class: 'selectable' }, item.text ?? ''));
      actions.prepend(h('button', { onclick: () => {
        post({ kind: 'copy', text: item.text ?? '' });
        toast('已复制');
      } }, '复制'));
    } else {
      const name = fileName(item.file_path ?? '');
      const asset = /^\d{13}-[0-9a-f]{24}\.[a-z0-9]{3,4}$/.test(name) ? 'https://qqbot-media.invalid/' + name : '';
      const failed = () => box.replaceChildren(h('div', { class: 'library-placeholder' }, '无法在此预览，请尝试用系统应用打开'));
      if (asset) {
        box.append(item.kind === 'image'
          ? h('img', { src: asset, alt: item.name, onerror: failed })
          : h('video', { src: asset, controls: true, preload: 'metadata', onerror: failed }));
      } else failed();
      actions.prepend(h('button', { onclick: async () => {
        const r = await openLibraryFile(item.id);
        if (r.status !== 200) toast(r.body?.error ?? '无法打开文件');
      } }, '用系统应用打开'));
    }
    detail.replaceChildren(
      h('div', { class: 'library-item-head' },
        h('div', { class: 'library-item-title' }, h('h2', { class: 'selectable' }, item.name), h('div', { class: 'library-meta' }, ...metadata(item))),
        actions,
      ),
      box,
    );
    stagger(detail, '.library-item-head, .library-preview', 0);
  }

  function edit(item?: Item): void {
    if (editor.open) return;
    const category = item?.kind ?? kind;
    const isText = category === 'text';
    let path = '';
    let busy = false;
    const name = h('input', { type: 'text', value: item?.name ?? '', maxlength: 512, placeholder: '留空时自动命名', required: !!item });
    const contents = h('textarea', { rows: 9, required: true, value: item?.text ?? '', placeholder: '输入要保存的文本' });
    const formError = h('p', { class: 'library-form-error', role: 'alert' });
    const selectedFile = h('span', { class: 'library-file-name' }, item ? '保留当前文件' : '尚未选择文件');
    const choose = h('button', { type: 'button', onclick: async () => {
      if (isText) return;
      const r = await pickLibraryFile(category);
      const chosen = r.body?.file_path;
      if (r.status !== 200) formError.textContent = r.body?.error ?? '无法选择文件';
      else if (chosen && editor.open) {
        path = chosen;
        selectedFile.textContent = fileName(path);
        selectedFile.title = selectedFile.textContent;
        formError.textContent = '';
      }
    } }, item ? '替换文件…' : '选择文件…');
    const cancel = h('button', { type: 'button', onclick: () => editor.close() }, '取消');
    const submit = h('button', { type: 'submit', class: 'primary' }, '保存');
    const form = h('form', null,
      h('h2', { id: 'library-editor-title' }, item ? '编辑' + labels[category] : (isText ? '新建文本' : '导入' + labels[category])),
      h('label', null, '名称', name),
      isText ? h('label', null, '内容', contents) : h('div', { class: 'library-file-picker' }, choose, selectedFile),
      formError,
      h('div', { class: 'dialog-buttons' }, cancel, submit),
    );
    editor.replaceChildren(form);
    editor.oncancel = (e) => { if (busy) e.preventDefault(); };
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (busy) return;
      if (!isText && !path && !item) {
        formError.textContent = '请先选择文件';
        choose.focus();
        return;
      }
      const fields: Fields = { kind: category, name: name.value.trim() };
      if (item) Object.assign(fields, { id: item.id, if_revision: revision(item) });
      if (isText) fields.text = contents.value;
      else if (path) fields.file_path = path;
      busy = true;
      for (const input of [name, contents, choose, cancel, submit]) input.disabled = true;
      formError.textContent = '';
      submit.textContent = '正在保存…';
      const r = await library<Item>(item ? 'update' : 'save', fields);
      busy = false;
      for (const input of [name, contents, choose, cancel, submit]) input.disabled = false;
      submit.textContent = '保存';
      if (r.status !== 200) {
        formError.textContent = r.body?.error ?? '保存失败';
        return;
      }
      editor.close();
      toast(item ? '已保存修改' : '已加入媒体库');
      if (kind === category) {
        if (!item) {
          search.value = '';
          cursors = [undefined];
        }
        selected = r.body.id;
        void refresh(true);
      }
    };
    editor.showModal();
    name.focus();
  }

  async function remove(item: Item): Promise<void> {
    if (!await confirmDialog('确定删除「' + item.name + '」？', '删除')) return;
    const r = await library('delete', { id: item.id, if_revision: revision(item) });
    toast(r.status === 200 ? '已删除' : r.body?.error ?? '删除失败');
    void refresh(true);
  }

  on('page', () => {
    if (app.page === 'library') void refresh();
    else detail.querySelector('video')?.pause();
  });
  onEvent((event, data) => {
    if (event !== 'library' || data !== kind || app.page !== 'library') return;
    clearTimeout(changeTimer);
    changeTimer = window.setTimeout(() => void refresh(false, true), 140);
  });
  if (inHost) window.setInterval(() => {
    if (app.page === 'library' && !document.hidden && !listing) void refresh(false, true);
  }, 8000);
}
