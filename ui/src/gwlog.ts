// The gateway log pane at the bottom: what the gateway logged (INFO and ERROR), live.
import { api, post } from './bridge.ts';
import type { GatewayLine } from './types.ts';
import { $, fmtTime, followBottom, h, load, save } from './util.ts';
import { blurIn, EASE_OUT, reduced } from './motion.ts';

const MAX_LINES = 2000;
let follow: { stick(): void } = { stick() {} };
let frames = 0; // how far the strip's sprocket holes have advanced

export function initGatewayLog(): void {
  const pane = $('gwlog');
  const body = $('logBody');
  const toggle = $('logToggle');
  follow = followBottom(body);
  const setHeight = (px: number) => {
    const limit = Math.max(120, window.innerHeight - 320);
    const v = Math.round(Math.min(Math.max(px, 80), limit));
    pane.style.setProperty('--log-h', `${v}px`);
    return v;
  };
  const savedHeight = Number(load('logHeight'));
  if (savedHeight) setHeight(savedHeight);
  const setCollapsed = (c: boolean) => {
    pane.classList.toggle('collapsed', c);
    toggle.textContent = c ? '展开' : '收起';
    save('logCollapsed', c ? '1' : '');
  };
  setCollapsed(load('logCollapsed') === '1');
  toggle.onclick = () => {
    const before = pane.offsetHeight;
    setCollapsed(!pane.classList.contains('collapsed'));
    if (reduced.matches) return;
    pane.animate([{ height: `${before}px` }, { height: `${pane.offsetHeight}px` }], { duration: 460, easing: EASE_OUT });
    if (!pane.classList.contains('collapsed')) blurIn(body, 10, 520);
  };
  $('logClear').onclick = () => body.replaceChildren();
  $('logOpen').onclick = () => post({ kind: 'open', what: 'log' });

  // drag the top edge to resize
  $('logResizer').addEventListener('pointerdown', (e) => {
    const startY = e.clientY;
    const startH = pane.getBoundingClientRect().height;
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const move = (m: PointerEvent) => setHeight(startH + startY - m.clientY);
    const up = (u: PointerEvent) => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      save('logHeight', String(setHeight(startH + startY - u.clientY)));
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
  });
}

// fresh: live lines develop in; the backlog loaded at start just appears.
export function appendGatewayLines(lines: GatewayLine[], fresh = true): void {
  const body = $('logBody');
  for (const l of lines) {
    const error = l.level === 'ERROR';
    body.append(
      h('div', { class: `gwline${error ? ' error' : ''}${fresh ? ' fresh' : ''}` }, h('span', { class: 'when' }, fmtTime(l.ts)), `${error ? '[错误] ' : ''}${l.msg}${l.extra ? ` ${l.extra}` : ''}`),
    );
  }
  while (body.childElementCount > MAX_LINES) body.firstElementChild!.remove();
  follow.stick();
  // Each live line pulls the strip on by a frame.
  if (fresh && lines.length) $('gwlog').style.setProperty('--advance', `${-24 * (frames += lines.length)}px`);
}

export async function loadGatewayLog(): Promise<GatewayLine[]> {
  const r = await api<GatewayLine[]>('/api/logs');
  if (r.status !== 200 || !Array.isArray(r.body)) return [];
  $('logBody').replaceChildren();
  appendGatewayLines(r.body, false);
  return r.body;
}
