// Liquid glass. A surface marked as glass gets an SVG lens sized to it and used in its
// backdrop-filter: what lies behind it is bent along the rounded rim, the way a thick slab of glass
// pulls the picture towards its middle near the edge, and the colours part very slightly there (a
// little chromatic dispersion, fitting for 故障极其猫). The middle stays clear. The CSS supplies the
// frost (blur, saturation) and the rim highlights through var(--lens); this module only builds the
// filter and keeps it matched to the surface's size.

const NS = 'http://www.w3.org/2000/svg';
let defs: SVGDefsElement | null = null;
let seq = 0;

interface Lens {
  filter: SVGFilterElement;
  image: SVGFEImageElement;
  maps: SVGFEDisplacementMapElement[];
  bevel: number;
  scale: number;
  key: string;
}

const lenses = new WeakMap<HTMLElement, Lens>();
const cache = new Map<string, string>();

function host(): SVGDefsElement {
  if (defs) return defs;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('width', '0');
  svg.setAttribute('height', '0');
  svg.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
  defs = document.createElementNS(NS, 'defs');
  svg.append(defs);
  document.body.append(svg);
  return defs;
}

function node<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

// The displacement map for a rounded rectangle: red and green carry the x / y shift (128 = none).
// Inside the rim the picture is drawn from further in, strongest right at the edge and easing off
// with a curved profile, so the bend reads as a bevel and not as a hard step.
function rimMap(w: number, h: number, r: number, bevel: number): string {
  const key = `${w}x${h}r${r}b${bevel}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(w, h);
  const px = img.data;
  const hw = w / 2;
  const hh = h / 2;
  for (let y = 0; y < h; y++) {
    const cy = y + 0.5 - hh;
    const qy = Math.abs(cy) - (hh - r);
    for (let x = 0; x < w; x++) {
      const cx = x + 0.5 - hw;
      const qx = Math.abs(cx) - (hw - r);
      const ox = Math.max(qx, 0);
      const oy = Math.max(qy, 0);
      const out = Math.hypot(ox, oy);
      const depth = -(out + Math.min(Math.max(qx, qy), 0) - r); // distance in from the edge
      let dx = 0;
      let dy = 0;
      if (depth < bevel) {
        let nx: number;
        let ny: number;
        if (qx > 0 && qy > 0 && out > 0) (nx = ox / out), (ny = oy / out);
        else if (qx > qy) (nx = 1), (ny = 0);
        else (nx = 0), (ny = 1);
        nx *= Math.sign(cx) || 1;
        ny *= Math.sign(cy) || 1;
        const t = 1 - Math.max(depth, 0) / bevel; // 1 at the rim, 0 where the glass is flat
        const m = 1 - Math.sqrt(1 - t * t); // a circular bevel
        dx = -nx * m;
        dy = -ny * m;
      }
      const i = (y * w + x) * 4;
      px[i] = Math.round(128 + dx * 127);
      px[i + 1] = Math.round(128 + dy * 127);
      px[i + 2] = 128;
      px[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const url = canvas.toDataURL();
  if (cache.size > 40) cache.clear();
  cache.set(key, url);
  return url;
}

function build(scale: number, dispersion: number): Pick<Lens, 'filter' | 'image' | 'maps'> {
  const id = `lg-${++seq}`;
  const filter = node('filter', { id, x: 0, y: 0, width: '100%', height: '100%', 'color-interpolation-filters': 'sRGB' });
  const image = node('feImage', { x: 0, y: 0, width: 1, height: 1, preserveAspectRatio: 'none', result: 'map' });
  filter.append(image);
  const maps: SVGFEDisplacementMapElement[] = [];
  // three passes, one per colour channel, each bent a little more than the last. Each channel is
  // taken out opaque so the three add up exactly; the green pass's alpha is put back at the end.
  const channels = ['1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 0 1', '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 0 1', '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 0 1'];
  channels.forEach((matrix, i) => {
    const map = node('feDisplacementMap', { in: 'SourceGraphic', in2: 'map', scale: scale * (1 + i * dispersion), xChannelSelector: 'R', yChannelSelector: 'G', result: `d${i}` });
    maps.push(map);
    filter.append(map, node('feColorMatrix', { in: `d${i}`, type: 'matrix', values: matrix, result: `c${i}` }));
  });
  filter.append(node('feBlend', { in: 'c0', in2: 'c1', mode: 'screen', result: 'c01' }), node('feBlend', { in: 'c01', in2: 'c2', mode: 'screen', result: 'rgb' }), node('feComposite', { in: 'rgb', in2: 'd1', operator: 'in' }));
  host().append(filter);
  return { filter, image, maps };
}

function fit(el: HTMLElement, lens: Lens): void {
  const w = Math.round(el.offsetWidth);
  const h = Math.round(el.offsetHeight);
  if (w < 8 || h < 8) return;
  const r = Math.min(parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0, w / 2, h / 2);
  const bevel = Math.min(lens.bevel, w / 2, h / 2);
  const key = `${w}x${h}r${Math.round(r)}b${Math.round(bevel)}`;
  if (key === lens.key) return;
  lens.key = key;
  lens.image.setAttribute('width', String(w));
  lens.image.setAttribute('height', String(h));
  lens.image.setAttribute('href', rimMap(w, h, Math.round(r), Math.round(bevel)));
}

let resizer: ResizeObserver | null = null;
const pending = new Set<HTMLElement>();
let frame = 0;

function observe(el: HTMLElement): void {
  resizer ??= new ResizeObserver((entries) => {
    for (const e of entries) pending.add(e.target as HTMLElement);
    cancelAnimationFrame(frame);
    // settle first: a window being dragged larger should not rebuild the map every frame
    frame = requestAnimationFrame(() =>
      window.setTimeout(() => {
        for (const t of pending) {
          const lens = lenses.get(t);
          if (lens) fit(t, lens);
        }
        pending.clear();
      }, 90),
    );
  });
  resizer.observe(el);
}

// Makes el a lens. bevel: how far in from the rim the glass bends (px); scale: how strongly.
export function liquid(el: HTMLElement, opts: { bevel?: number; scale?: number; dispersion?: number } = {}): void {
  if (lenses.has(el)) {
    fit(el, lenses.get(el)!);
    return;
  }
  const parts = build(opts.scale ?? 34, opts.dispersion ?? 0.12);
  const lens: Lens = { ...parts, bevel: opts.bevel ?? 16, scale: opts.scale ?? 34, key: '' };
  lenses.set(el, lens);
  el.style.setProperty('--lens', `url(#${parts.filter.id})`);
  fit(el, lens);
  observe(el);
}

// The light under a pointer on glass: a soft specular spot that follows it (CSS reads --gx / --gy).
export function initGlassLight(): void {
  document.addEventListener(
    'pointermove',
    (e) => {
      const el = (e.target as Element | null)?.closest?.('.top, .gwlog, dialog, .glass-lit') as HTMLElement | null;
      if (!el) return;
      const r = el.getBoundingClientRect();
      el.style.setProperty('--gx', `${e.clientX - r.left}px`);
      el.style.setProperty('--gy', `${e.clientY - r.top}px`);
    },
    { passive: true },
  );
}
