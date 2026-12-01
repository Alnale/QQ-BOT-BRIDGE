import { captureHelpPreview } from './bridge.ts';

export async function captureHelpFrame(): Promise<HTMLImageElement | null> {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return null;
  try {
    const { status, body } = await captureHelpPreview();
    if (status !== 200 || !body) return null;
    const frame = new Image();
    frame.src = `data:image/jpeg;base64,${body}`;
    await frame.decode();
    return frame;
  } catch {
    return null;
  }
}

// A fixed canvas keeps the liquid separate from the live help and console layout.
export function makeHelpCover(): CanvasRenderingContext2D | null {
  const canvas = document.createElement('canvas');
  const scale = Math.min(devicePixelRatio || 1, 1.5);
  canvas.className = 'help-drop';
  canvas.setAttribute('aria-hidden', 'true');
  canvas.width = Math.max(1, Math.round(innerWidth * scale));
  canvas.height = Math.max(1, Math.round(innerHeight * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.scale(scale, scale);
  document.body.append(canvas);
  return ctx;
}

// Opening clears the old console inside the drop so Help shows through. Closing retains
// the old Help image inside the drop while the live console is uncovered around it.
export function paintHelpFrame(
  ctx: CanvasRenderingContext2D,
  image: HTMLImageElement,
  w: number,
  h: number,
  dir: 1 | -1,
  path?: Path2D,
): void {
  ctx.clearRect(0, 0, w + 1, h + 1);
  ctx.save();
  if (path && dir < 0) ctx.clip(path);
  ctx.drawImage(image, 0, 0, w, h);
  if (path && dir > 0) {
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillStyle = '#fff';
    ctx.fill(path);
  }
  ctx.restore();
}

export function fadeHelpCover(ctx: CanvasRenderingContext2D, duration: number): Promise<void> {
  const start = performance.now();
  let opacity = 1;
  return new Promise((resolve) => {
    const step = (now: number) => {
      const next = Math.pow(Math.max(0, 1 - (now - start) / duration), 2);
      if (next === 0) {
        ctx.canvas.remove();
        resolve();
        return;
      }
      ctx.save();
      ctx.resetTransform();
      ctx.globalCompositeOperation = 'destination-in';
      ctx.globalAlpha = Math.min(1, next / opacity);
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
      ctx.restore();
      opacity = next;
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}
