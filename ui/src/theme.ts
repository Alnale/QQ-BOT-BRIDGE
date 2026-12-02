// The window's theme. The preference ("system", "light", "dark" or "molten") is chosen in 设置 and kept
// by the host (data\ui.json), which writes it into <html data-theme-pref> before the page paints, so
// the first frame is already right; it also comes back in every host state.
// The resolved theme goes on <html>: data-theme="light|dark|molten", and the class "dark" for both
// dark themes, which is what the CSS and the aurora key on.
//   light / dark  the liquid glass over the violet aurora (dark follows Windows under "system");
//   molten (熔流)  near-black glass over a slow crimson liquid metal, swirled like marbled ink.

export type ThemePref = 'system' | 'light' | 'dark' | 'molten';
export type Theme = 'light' | 'dark' | 'molten';

export const THEME_PREFS: ThemePref[] = ['system', 'light', 'dark', 'molten'];

const system = matchMedia('(prefers-color-scheme: dark)');
const listeners = new Set<(t: Theme) => void>();

function valid(p: unknown): p is ThemePref {
  return typeof p === 'string' && (THEME_PREFS as string[]).includes(p);
}

let pref: ThemePref = valid(document.documentElement.dataset.themePref) ? (document.documentElement.dataset.themePref as ThemePref) : 'system';
let current: Theme | null = null;

export function themePref(): ThemePref {
  return pref;
}

export function theme(): Theme {
  return pref === 'system' ? (system.matches ? 'dark' : 'light') : pref;
}

export function isDark(): boolean {
  return theme() !== 'light';
}

export function onTheme(fn: (t: Theme) => void): void {
  listeners.add(fn);
}

function apply(): void {
  const t = theme();
  if (t === current) return;
  current = t;
  const root = document.documentElement;
  root.dataset.theme = t;
  root.classList.toggle('dark', t !== 'light');
  for (const fn of listeners) fn(t);
}

// The main window's own change of theme (theme-morph.ts registers it): it is handed the change to
// make and the point it starts from, and answers false when it cannot run.
export type ThemeMorph = (apply: () => void, from?: { x: number; y: number }) => boolean;
let morph: ThemeMorph | null = null;
export function setThemeMorph(fn: ThemeMorph): void {
  morph = fn;
}

// A change of theme bursts out of the point it was picked at (theme-morph.ts); where that cannot run
// it cross-fades the whole window (a view transition: snapshots, so nothing under it is animated);
// without either, or under reduced motion, it simply changes.
function change(next: ThemePref, from?: { x: number; y: number }): void {
  pref = next;
  document.documentElement.dataset.themePref = next;
  if (current === theme() || matchMedia('(prefers-reduced-motion: reduce)').matches) return apply();
  if (morph?.(apply, from)) return;
  const doc = document as Document & { startViewTransition?: (cb: () => void) => unknown };
  if (doc.startViewTransition) doc.startViewTransition(apply);
  else apply();
}

// The user picked a theme (at the point from, in window pixels): show it and tell the host to keep it.
export function setThemePref(next: ThemePref, save: (p: ThemePref) => void, from?: { x: number; y: number }): void {
  if (!valid(next) || next === pref) return;
  change(next, from);
  save(next);
}

// The host reported the stored preference (on start, and after another window changed it). While the
// intro holds the theme, the report is only kept for when it lets go.
let held = false;
let heldPref: ThemePref | null = null;
let awaiting: ThemePref | null = null; // a theme just saved, until the host reports it back
export function syncThemePref(next: unknown): void {
  if (!valid(next)) return;
  if (held) {
    heldPref = next;
    return;
  }
  if (awaiting) {
    if (next === awaiting) awaiting = null;
    return;
  }
  if (next !== pref) change(next);
}

// The intro (intro.ts) shows each theme in turn: at once, with no cross-fade of its own (it runs its
// own transition round this) and without keeping it.
export function showThemePref(next: ThemePref): void {
  if (!valid(next)) return;
  pref = next;
  document.documentElement.dataset.themePref = next;
  apply();
}

// While held, the host's reports do not change the theme. Letting go applies the last one reported,
// unless keep names a theme the intro has just saved: then reports are ignored until the host has it
// (a report already on its way would otherwise put the old theme back for a moment).
export function holdTheme(on: boolean, keep?: ThemePref): void {
  held = on;
  if (on) {
    heldPref = pref;
    return;
  }
  const next = heldPref;
  heldPref = null;
  if (keep) {
    awaiting = keep;
    setTimeout(() => (awaiting = null), 4000);
    return;
  }
  if (next && next !== pref) showThemePref(next);
}

export function initTheme(): void {
  apply();
  system.addEventListener('change', () => pref === 'system' && change('system'));
}
