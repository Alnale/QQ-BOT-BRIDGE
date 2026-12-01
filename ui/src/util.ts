// DOM and formatting helpers shared by the pages.
import type { SessionState } from './types.ts';
import { EASE_OUT, reduced } from './motion.ts';

type Child = Node | string | number | null | undefined | false;
type Attrs = Record<string, unknown> | null;

const PROPS = new Set(['value', 'checked', 'disabled', 'tabIndex']);

// h('div', {class: 'x', onclick: f}, 'text', child...): event handlers and live form state (value,
// checked, disabled) as properties, everything else as attributes.
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Attrs, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = String(v);
    else if (k.startsWith('on') || PROPS.has(k)) (el as unknown as Record<string, unknown>)[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, ...children);
  return el;
}

export function append(el: Element, ...children: Child[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
}

export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const pad = (n: number) => String(n).padStart(2, '0');

export function fmtTime(ms: number | null | undefined): string {
  if (!ms) return '—';
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// Today: the time; another day: the date too.
export function fmtWhen(ms: number | null | undefined): string {
  if (!ms) return '—';
  const d = new Date(ms);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return fmtTime(ms);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function ago(ms: number | null | undefined): string {
  if (!ms) return '—';
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return `${Math.floor(s)} 秒前`;
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}

export function sessionStateText(state: SessionState | string): string {
  if (state === 'busy') return '运行中';
  if (state === 'idle') return '空闲';
  if (state === 'starting' || state === 'new') return '启动中';
  return '已结束';
}

export function sessionDot(state: SessionState | string | undefined): HTMLSpanElement {
  const cls = state === 'busy' ? 'green pulse' : state === 'idle' ? 'green' : state === 'starting' || state === 'new' ? 'blue' : 'hollow';
  return h('span', { class: `dot ${cls}` });
}

export function backendText(b: string): string {
  if (b === 'agy') return 'Gemini（agy）';
  if (b === 'claude') return 'Claude（claude）';
  if (b === 'deepseek') return 'DeepSeek（dsh）';
  if (b === 'client') return '第三方';
  return b;
}

// The toast rises out of a blur and sinks back into one; a new message while it shows re-develops in place.
let toastTimer = 0;
let toastOut: Animation | null = null;
export function toast(text: string): void {
  const el = $('toast');
  const showing = el.classList.contains('show');
  toastOut?.cancel();
  toastOut = null;
  el.textContent = text;
  // A subtitle: low over the picture, just above the film strip of the log.
  const stage = document.getElementById('pages');
  if (stage) el.style.bottom = `${Math.max(24, window.innerHeight - stage.getBoundingClientRect().bottom + 34)}px`;
  el.classList.add('show');
  el.style.opacity = '1';
  if (!reduced.matches) {
    el.animate(
      showing
        ? [{ filter: 'blur(6px)', opacity: 0.3 }, { filter: 'blur(0)', opacity: 1 }]
        : [
            { opacity: 0, transform: 'translateY(14px) scale(.96)', filter: 'blur(10px)' },
            { opacity: 1, transform: 'none', filter: 'blur(0)' },
          ],
      { duration: showing ? 260 : 480, easing: EASE_OUT },
    );
  }
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    const done = () => {
      el.classList.remove('show');
      el.style.opacity = '0';
    };
    if (reduced.matches) return done();
    toastOut = el.animate(
      [
        { opacity: 1, transform: 'none', filter: 'blur(0)' },
        { opacity: 0, transform: 'translateY(6px)', filter: 'blur(8px)' },
      ],
      { duration: 260, easing: 'ease-in', fill: 'forwards' },
    );
    toastOut.onfinish = () => {
      done();
      toastOut?.cancel();
      toastOut = null;
    };
  }, 2000);
}

export function confirmDialog(text: string, ok = '确定'): Promise<boolean> {
  const dlg = $<HTMLDialogElement>('confirm');
  $('confirmText').textContent = text;
  $('confirmOk').textContent = ok;
  dlg.returnValue = '';
  dlg.showModal();
  $('confirmCancel').focus();
  return new Promise((resolve) => dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true }));
}

// localStorage is not available to a page loaded from a string; keep the value for this run then.
const memory = new Map<string, string>();
export function load(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return memory.get(key) ?? null;
  }
}
export function save(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    memory.set(key, value);
  }
}

// Keeps a scrolled pane pinned to the bottom while the reader leaves it there, also across the times
// the pane is hidden (another page, a collapsed log): call stick() after adding to it.
export function followBottom(el: HTMLElement): { stick(): void } {
  let pinned = true;
  el.addEventListener('scroll', () => {
    if (el.clientHeight) pinned = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  });
  const stick = () => {
    if (pinned) el.scrollTop = el.scrollHeight;
  };
  new ResizeObserver(stick).observe(el); // shown again, or resized
  return { stick };
}
