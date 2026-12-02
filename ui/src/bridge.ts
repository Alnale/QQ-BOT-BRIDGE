// The page's line to QQBot.exe: window.chrome.webview messages, answered in-process by the host
// (native\src\host.c). Requests carry an id; the host answers {type:"reply", id, status, body}. It also
// pushes {type:"event"} (the management API's live events) and {type:"host"} (the bot's state).
import type { HostState } from './types.ts';

interface WebView {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (e: MessageEvent) => void): void;
}

declare global {
  interface Window {
    chrome?: { webview?: WebView };
  }
}

export interface Reply<T> {
  status: number; // 0: not running inside QQBot.exe
  body: T;
}

type Incoming =
  | { type: 'reply'; id: number; status: number; body: unknown }
  | { type: 'event'; event: string; data: unknown }
  | ({ type: 'host' } & HostState);

const webview = window.chrome?.webview;
export const inHost = !!webview;

let nextId = 1;
const pending = new Map<number, (r: Reply<unknown>) => void>();
const eventHandlers: ((event: string, data: unknown) => void)[] = [];
const hostHandlers: ((h: HostState) => void)[] = [];

webview?.addEventListener('message', (e) => {
  const m = e.data as Incoming;
  if (m.type === 'reply') {
    const done = pending.get(m.id);
    pending.delete(m.id);
    done?.({ status: m.status, body: m.body });
  } else if (m.type === 'event') {
    for (const f of eventHandlers) f(m.event, m.data);
  } else if (m.type === 'host') {
    for (const f of hostHandlers) f(m);
  }
});

export function post(msg: Record<string, unknown>): void {
  webview?.postMessage(msg);
}

function request<T>(msg: Record<string, unknown>, timeoutMs?: number): Promise<Reply<T>> {
  if (!webview) return Promise.resolve({ status: 0, body: null as T });
  const id = nextId++;
  return new Promise((resolve) => {
    const timer = timeoutMs === undefined ? 0 : window.setTimeout(() => {
      pending.delete(id);
      resolve({ status: 0, body: null as T });
    }, timeoutMs);
    pending.set(id, (r) => {
      clearTimeout(timer);
      resolve(r as Reply<T>);
    });
    webview.postMessage({ ...msg, id });
  });
}

export function captureHelpPreview(): Promise<Reply<string | null>> {
  return request({ kind: 'help-capture' }, 650);
}

// The management API (/api/...), same paths and answers as over HTTP. A body makes it a POST.
export function api<T>(path: string, body?: unknown): Promise<Reply<T>> {
  return request<T>({ kind: 'api', method: body === undefined ? 'GET' : 'POST', path, body });
}

// extra: { signIn, remember, autoLogin } signs in with the imported account (the login screen)
export function transferCredentials<T>(action: 'export' | 'import', password: string, extra: Record<string, unknown> = {}): Promise<Reply<T>> {
  return request<T>({ ...extra, kind: 'credentials-transfer', action, password });
}

export function botAction(action: 'start' | 'stop' | 'restart'): Promise<Reply<{ ok: boolean; error?: string }>> {
  return request({ kind: 'bot', action });
}

export function pickLibraryFile(mediaKind: 'image' | 'video'): Promise<Reply<{ file_path?: string; error?: string }>> {
  return request({ kind: 'library-pick', mediaKind });
}

export function openLibraryFile(id: string): Promise<Reply<{ error?: string }>> {
  // "id" is reserved for the request sequence number added by request().
  return request({ kind: 'library-open', entryId: id });
}

export const onEvent = (f: (event: string, data: unknown) => void) => eventHandlers.push(f);
export const onHost = (f: (h: HostState) => void) => hostHandlers.push(f);

// Tells the host the page is listening: it answers with the host state and starts the event stream.
export const ready = () => post({ kind: 'ready' });
