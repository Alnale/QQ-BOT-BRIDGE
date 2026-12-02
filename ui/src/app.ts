// The data the pages share, and a small change notifier.
import { api } from './bridge.ts';
import type { Chat, HostState, Overview, Session } from './types.ts';

export type Page = 'sessions' | 'chats' | 'clients' | 'settings' | 'menu' | 'library' | 'personas';
export type Topic = 'host' | 'overview' | 'sessions' | 'chats' | 'page' | 'credentials' | 'guest';

export const app = {
  host: null as HostState | null,
  overview: null as Overview | null,
  sessions: [] as Session[],
  chats: [] as Chat[],
  page: 'sessions' as Page,
};

const listeners = new Map<Topic, Set<() => void>>();

export function on(topic: Topic, f: () => void): void {
  if (!listeners.has(topic)) listeners.set(topic, new Set());
  listeners.get(topic)!.add(f);
}

export function emit(topic: Topic): void {
  for (const f of listeners.get(topic) ?? []) f();
}

let showPage: (p: Page) => void = () => {};
export const setPageSwitcher = (f: (p: Page) => void) => (showPage = f);
export const goTo = (p: Page) => showPage(p);

// Sessions from the event stream carry no memory figures; keep the last known ones.
export function setSessions(list: Session[]): void {
  const old = new Map(app.sessions.map((s) => [s.id, s]));
  for (const s of list) if (s.stats === undefined && old.get(s.id)?.stats) s.stats = old.get(s.id)!.stats;
  app.sessions = list;
  emit('sessions');
}

export async function refreshSessions(): Promise<void> {
  const r = await api<Session[]>('/api/sessions');
  if (r.status === 200 && Array.isArray(r.body)) setSessions(r.body);
}

export async function refreshChats(): Promise<void> {
  const r = await api<Chat[]>('/api/chats');
  if (r.status === 200 && Array.isArray(r.body)) {
    app.chats = r.body;
    emit('chats');
  }
}

export async function refreshOverview(): Promise<void> {
  const r = await api<Overview>('/api/overview');
  if (r.status === 200 && r.body) {
    app.overview = r.body;
    emit('overview');
  }
}
