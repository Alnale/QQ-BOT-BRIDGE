import { api, post } from './bridge.ts';
import { $, h } from './util.ts';
import { EASE_OUT, initMotion, reduced } from './motion.ts';
import { initTheme } from './theme.ts';

initTheme();
initMotion();

interface Context { chatKey: string; backend: 'agy' | 'claude' | 'deepseek'; title: string }
interface Archive { epoch: number; count: number; lastAt: number }
interface Attachment { name: string; kind: 'image' | 'video' | 'audio' | 'file'; src?: string; remoteUrl?: string }
interface Message { id: number; ts: number; role: string; sender: string; text: string; attachments?: Attachment[] }
interface Page {
  currentEpoch: number; epoch: number; archives: Archive[]; messages: Message[];
  nextArchive?: number; nextBefore?: number; error?: string;
}

const engine = $<HTMLSelectElement>('engine');
const active = $<HTMLButtonElement>('current');
const reload = $<HTMLButtonElement>('reload');
const olderMessages = $<HTMLButtonElement>('older-messages');
const olderArchives = $<HTMLButtonElement>('older-archives');
const archivesNode = $('archives');
const messagesNode = $('messages');
const transcript = $('transcript');
const status = $('status');
const date = (time: number) => time ? new Date(time).toLocaleString('zh-CN', {hour12: false}) : '时间未记录';

let context: Context | null = null;
let section: number | null = null;
let currentEpoch: number | undefined;
let archiveRows: Archive[] = [];
let nextArchive: number | undefined;
let nextBefore: number | undefined;
let requestRevision = 0;
let loading = false;
let lastMessage: number | undefined;

function renderArchives(): void {
  active.setAttribute('aria-current', String(section === null));
  archivesNode.replaceChildren(...archiveRows.map((row) => {
    const remove = h('button', {
      type: 'button', class: 'archive-delete', title: '删除这个归档', 'aria-label': '删除这个归档',
      onclick: () => void deleteArchive(row, remove),
    }, '删除');
    return h('div', { class: 'archive-row', 'data-epoch': String(row.epoch) },
      h('button', { type: 'button', class: 'archive-open', 'aria-current': String(row.epoch === section), onclick: () => switchSection(row.epoch) },
        date(row.lastAt), h('small', null, String(row.count) + ' 条消息')),
      remove);
  }));
  if (!archiveRows.length) archivesNode.append(h('p', {class: 'archive-empty'}, '暂无归档'));
  olderArchives.hidden = nextArchive === undefined;
}

// Two presses: the first arms the button ("确认删除") for a few seconds, the second deletes. No
// dialog in this window, and an accidental single click never loses an archive.
const armed = new WeakMap<HTMLButtonElement, number>();
async function deleteArchive(row: Archive, button: HTMLButtonElement): Promise<void> {
  if (!armed.has(button)) {
    button.classList.add('armed');
    button.textContent = '确认删除';
    armed.set(button, window.setTimeout(() => {
      armed.delete(button);
      button.classList.remove('armed');
      button.textContent = '删除';
    }, 3000));
    return;
  }
  clearTimeout(armed.get(button));
  armed.delete(button);
  button.disabled = true;
  button.textContent = '正在删除…';
  const r = await api<{ ok?: boolean; error?: string }>('/api/context', { action: 'delete', epoch: row.epoch });
  if (r.status !== 200 && r.status !== 404) {
    button.disabled = false;
    button.classList.remove('armed');
    button.textContent = '删除';
    status.hidden = false;
    status.textContent = r.body?.error ?? '删除归档失败';
    return;
  }
  const el = button.closest<HTMLElement>('.archive-row');
  const gone = () => {
    archiveRows = archiveRows.filter((a) => a.epoch !== row.epoch);
    if (section === row.epoch) switchSection(null);
    else renderArchives();
  };
  if (!el || reduced.matches) return gone();
  // The row folds away out of a blur before the list closes the gap.
  el.style.overflow = 'hidden';
  el.animate(
    [
      { height: `${el.offsetHeight}px`, opacity: 1, filter: 'blur(0)', transform: 'none' },
      { height: '0px', opacity: 0, filter: 'blur(8px)', transform: 'translateX(-12px)', marginBottom: '0px' },
    ],
    { duration: 380, easing: EASE_OUT, fill: 'forwards' },
  ).onfinish = gone;
}

const attachmentLabels = {image: '图片', video: '视频', audio: '音频', file: '文件'};

function remoteMediaUrl(source: string): string | undefined {
  try {
    const url = new URL(source);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.hostname.endsWith('.invalid')) return url.href;
  } catch {
    return undefined;
  }
}

function renderAttachment(attachment: Attachment): HTMLElement {
  const label = attachmentLabels[attachment.kind] + ' · ' + attachment.name;
  const preview = h('div', {class: 'context-media-preview'});
  const box = h('figure', {class: 'context-media'},
    preview, h('figcaption', {title: attachment.name}, label),
  );
  const unavailable = (message: string) =>
    preview.replaceChildren(h('p', {class: 'context-media-status', role: 'status'}, message));

  function show(src: string): void {
    const onerror = () => unavailable('此媒体已无法读取，或当前播放器不支持其格式');
    if (attachment.kind === 'image') {
      preview.replaceChildren(h('img', {src, alt: attachment.name, loading: 'lazy', decoding: 'async', onerror}));
    } else if (attachment.kind === 'video') {
      preview.replaceChildren(h('video', {src, controls: true, playsinline: true, preload: 'metadata', 'aria-label': label, onerror}));
    } else if (attachment.kind === 'audio') {
      preview.replaceChildren(h('audio', {src, controls: true, preload: 'none', 'aria-label': label, onerror}));
    }
  }

  const remote = attachment.remoteUrl && remoteMediaUrl(attachment.remoteUrl);
  if (attachment.src) show(attachment.src);
  else if (remote) preview.append(h('button', {type: 'button', onclick: () => show(remote)}, '加载远程媒体'));
  else if (attachment.kind !== 'file') unavailable('附件没有可用的本地预览');
  else preview.remove();
  return box;
}

function entry(item: Message): HTMLElement {
  const mediaOnly = item.attachments?.length && /^\[(?:附件|发送了 \d+ 个图片\/附件)\]$/.test(item.text);
  return h('li', { 'data-role': item.role },
    h('div', { class: 'context-message-meta' },
      h('strong', null, item.sender || (item.role === 'user' ? '用户' : '机器人')),
      h('time', null, date(item.ts))),
    item.text && !mediaOnly && h('p', { class: 'context-message-text' }, item.text),
    item.attachments?.length ? h('div', {class: 'context-attachments'}, ...item.attachments.map(renderAttachment)) : null,
  );
}

function switchSection(epoch: number | null): void {
  section = epoch;
  nextBefore = undefined;
  lastMessage = undefined;
  messagesNode.replaceChildren();
  olderMessages.hidden = true;
  status.hidden = false;
  status.textContent = '正在读取会话…';
  $('section-title').textContent = epoch === null ? '当前上下文' : '历史上下文';
  renderArchives();
  void load();
}

async function load(before?: number, archiveBefore?: number): Promise<void> {
  if (!context) return;
  const revision = ++requestRevision;
  loading = true;
  const r = await api<Page>('/api/context', {
    epoch: section ?? undefined, before, archiveBefore,
  });
  if (revision !== requestRevision) return;
  loading = false;
  if (r.status !== 200) {
    status.hidden = false;
    status.textContent = r.body?.error ?? '无法读取会话上下文';
    return;
  }
  const body = r.body;
  if (archiveBefore !== undefined) {
    archiveRows.push(...body.archives);
    nextArchive = body.nextArchive;
    renderArchives();
    return;
  }
  if (currentEpoch !== body.currentEpoch || !archiveRows.length) {
    const pages = new Map(archiveRows.map((row) => [row.epoch, row]));
    for (const row of body.archives) pages.set(row.epoch, row);
    archiveRows = [...pages.values()].sort((a, b) => b.epoch - a.epoch);
    if (archiveRows.length === body.archives.length) nextArchive = body.nextArchive;
    renderArchives();
  }
  const newContext = currentEpoch !== body.currentEpoch;
  currentEpoch = body.currentEpoch;
  const atBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 12;
  if (before !== undefined) {
    const oldHeight = transcript.scrollHeight;
    messagesNode.prepend(...body.messages.map(entry));
    transcript.scrollTop += transcript.scrollHeight - oldHeight;
    nextBefore = body.nextBefore;
  } else if (newContext || lastMessage === undefined || (body.nextBefore !== undefined && body.nextBefore > lastMessage)) {
    messagesNode.replaceChildren(...body.messages.map(entry));
    lastMessage = body.messages.at(-1)?.id;
    nextBefore = body.nextBefore;
    transcript.scrollTop = transcript.scrollHeight;
  } else {
    const newer = body.messages.filter((message) => message.id > lastMessage!);
    if (newer.length) {
      messagesNode.append(...newer.map(entry));
      lastMessage = newer.at(-1)!.id;
      if (atBottom) transcript.scrollTop = transcript.scrollHeight;
    }
  }
  olderMessages.hidden = nextBefore === undefined;
  status.hidden = messagesNode.childElementCount > 0;
  status.textContent = '此上下文还没有消息';
}

engine.onchange = () => post({kind: 'context-backend', backend: engine.value});
active.onclick = () => switchSection(null);
reload.onclick = () => switchSection(section);
olderMessages.onclick = () => { if (!loading && nextBefore !== undefined) void load(nextBefore); };
olderArchives.onclick = () => { if (!loading && nextArchive !== undefined) void load(undefined, nextArchive); };
window.chrome?.webview?.addEventListener('message', (event) => {
  if (event.data.type !== 'session-context') return;
  context = event.data as Context;
  engine.value = context.backend;
  $('chat-name').textContent = context.title || '会话上下文';
  $('chat-meta').textContent = context.chatKey;
  currentEpoch = undefined;
  archiveRows = [];
  nextArchive = undefined;
  switchSection(null);
});
post({ kind: 'context-ready' });
setInterval(() => {
  if (!document.hidden && !loading && section === null) void load();
}, 2200);

