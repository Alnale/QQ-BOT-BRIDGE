// The field of light behind the glass, drawn live: a small WebGL canvas (a quarter of the window's
// resolution, smoothed up by the browser) renders domain-warped noise in the theme's aurora colours,
// with thin bright ribbons running along its contours, slowly flowing all the time.
//
// It answers the window:
//   - each page has its own place in the field and its own tint; changing page glides there;
//   - a page change "kicks" it: the flow speeds up, the field is pushed the way the pages travel and
//     brightens, then settles.
// It runs at 30 fps while calm and 60 while moving, stops while the window is hidden, and draws one
// still frame under prefers-reduced-motion. Without WebGL the CSS lights (.aurora i) stay instead.

const VERT = `attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}`;

const FRAG = `
precision highp float;
uniform vec2 uRes;
uniform float uTime;
uniform float uKick;
uniform float uDir;
uniform vec2 uScene;
uniform float uHue;
uniform vec3 uBase;
uniform vec4 uC1;
uniform vec4 uC2;
uniform vec4 uC3;
uniform vec4 uC4;
uniform float uDark;

float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3. - 2. * f);
  return mix(mix(hash(i), hash(i + vec2(1., 0.)), u.x), mix(hash(i + vec2(0., 1.)), hash(i + vec2(1., 1.)), u.x), u.y);
}
float fbm(vec2 p){
  float v = 0., a = .5;
  mat2 m = mat2(1.6, 1.2, -1.2, 1.6);
  for (int i = 0; i < 4; i++){ v += a * noise(p); p = m * p; a *= .45; }
  return v;
}
vec3 hue(vec3 c, float a){
  const vec3 k = vec3(.57735);
  float ca = cos(a);
  return c * ca + cross(k, c) * sin(a) + k * dot(k, c) * (1. - ca);
}

void main(){
  vec2 uv = gl_FragCoord.xy / uRes;
  float aspect = uRes.x / uRes.y;
  vec2 p = (uv - .5) * vec2(aspect, 1.);

  p.x -= uDir * uKick * .35;
  p += uScene;
  // broad features, stretched sideways like curtains of light
  p *= vec2(.5, .72);
  float t = uTime;

  vec2 q = vec2(fbm(p * 1.25 + vec2(0., t * .55)), fbm(p * 1.25 + vec2(5.2, -t * .7)));
  vec2 r = vec2(fbm(p * 1.05 + 3.2 * q + vec2(1.7, 9.2) + t * .6), fbm(p * 1.05 + 3.2 * q + vec2(8.3, 2.8) - t * .5));
  float f = fbm(p * 1.15 + 2.6 * r);

  vec3 col = uBase;
  col = mix(col, uC1.rgb, smoothstep(.28, .82, f) * uC1.a);
  col = mix(col, uC2.rgb, smoothstep(.32, .88, q.x) * uC2.a);
  col = mix(col, uC3.rgb, smoothstep(.42, .92, r.y) * uC3.a);
  col = mix(col, uC4.rgb, smoothstep(.5, .95, q.y * r.x * 1.7) * uC4.a);

  // ribbons of brighter light along the contours, drifting through the field
  float lines = f * 3. + t * .45;
  float rib = pow(1. - abs(fract(lines) - .5) * 2., 9.) * smoothstep(.4, .75, f);
  vec3 glow = mix(vec3(1.), uC2.rgb, .35);
  col += glow * rib * (uDark > .5 ? .16 : .12);

  col = hue(col - uBase, uHue) + uBase;
  col *= 1. + uKick * (uDark > .5 ? .35 : .12);

  // keep the edges from going flat or blown
  float vig = smoothstep(1.25, .2, length((uv - .5) * vec2(aspect * .8, 1.)));
  col = mix(uBase, col, .78 + .22 * vig);
  gl_FragColor = vec4(col, 1.);
}`;

type Vec4 = [number, number, number, number];

const SCENES: Record<string, [number, number, number]> = {
  sessions: [0, 0, 0],
  chats: [0.7, 0.25, 0.32],
  clients: [1.45, -0.35, -0.38],
  settings: [-0.8, 0.65, 0.5],
  library: [2.1, 0.9, -0.55],
  personas: [-1.5, -0.85, 0.7],
};

let gl: WebGLRenderingContext | null = null;
let canvas: HTMLCanvasElement | null = null;
let loc: Record<string, WebGLUniformLocation | null> = {};
let running = false;
let last = 0;
let time = Math.random() * 40;
let kick = 0;
let dir = 1;
let scene: [number, number, number] = [...SCENES.sessions];
let target: [number, number, number] = [...SCENES.sessions];
let frame = 0;

const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const dark = () => matchMedia('(prefers-color-scheme: dark)').matches;

function color(name: string): Vec4 {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const m = v.match(/[\d.]+/g)?.map(Number) ?? [];
  if (v.startsWith('#')) {
    const n = parseInt(v.slice(1), 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1];
  }
  return [(m[0] ?? 0) / 255, (m[1] ?? 0) / 255, (m[2] ?? 0) / 255, m[3] ?? 1];
}

function palette(): void {
  if (!gl) return;
  const base = color('--bg');
  gl.uniform3f(loc.uBase, base[0], base[1], base[2]);
  // the CSS alphas were tuned for soft blobs; the shader's fields overlap less, so lift them
  const lift = dark() ? 1.2 : 1.0;
  for (const [u, v] of [
    ['uC1', '--aurora-1'],
    ['uC2', '--aurora-2'],
    ['uC3', '--aurora-3'],
    ['uC4', '--aurora-4'],
  ] as const) {
    const c = color(v);
    gl.uniform4f(loc[u], c[0], c[1], c[2], Math.min(1, c[3] * lift));
  }
  gl.uniform1f(loc.uDark, dark() ? 1 : 0);
}

function size(): void {
  if (!canvas || !gl) return;
  const w = Math.max(64, Math.ceil(innerWidth / 4));
  const h = Math.max(64, Math.ceil(innerHeight / 4));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
    gl.viewport(0, 0, w, h);
  }
  gl.uniform2f(loc.uRes, w, h);
}

function draw(): void {
  if (!gl) return;
  gl.uniform1f(loc.uTime, time);
  gl.uniform1f(loc.uKick, kick);
  gl.uniform1f(loc.uDir, dir);
  gl.uniform2f(loc.uScene, scene[0], scene[1]);
  gl.uniform1f(loc.uHue, scene[2]);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
}

function tick(now: number): void {
  if (!running) return;
  requestAnimationFrame(tick);
  const dt = Math.min(0.05, last ? (now - last) / 1000 : 0.016);
  last = now;
  const moving = kick > 0.01 || Math.abs(scene[0] - target[0]) + Math.abs(scene[1] - target[1]) > 0.002;
  // calm: every other frame is enough for a slow flow
  if (!moving && ++frame % 2) return;
  const step = moving ? dt : dt * 2;
  time += step * (0.1 + kick * 0.55);
  kick *= Math.exp(-step * 2.1);
  const ease = 1 - Math.exp(-step * 2.6);
  for (let i = 0; i < 3; i++) scene[i] += (target[i] - scene[i]) * ease;
  draw();
}

function start(): void {
  if (running || !gl || document.hidden) return;
  if (still()) {
    draw();
    return;
  }
  running = true;
  last = 0;
  requestAnimationFrame(tick);
}

function stop(): void {
  running = false;
}

export function initAurora(host: HTMLElement): boolean {
  canvas = document.createElement('canvas');
  canvas.setAttribute('aria-hidden', 'true');
  gl = canvas.getContext('webgl', { antialias: false, depth: false, stencil: false, alpha: false, preserveDrawingBuffer: false, powerPreference: 'low-power' });
  if (!gl) return false;
  const compile = (type: number, src: string) => {
    const s = gl!.createShader(type)!;
    gl!.shaderSource(s, src);
    gl!.compileShader(s);
    if (!gl!.getShaderParameter(s, gl!.COMPILE_STATUS)) throw new Error(gl!.getShaderInfoLog(s) ?? 'shader');
    return s;
  };
  try {
    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('link');
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const a = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(a);
    gl.vertexAttribPointer(a, 2, gl.FLOAT, false, 0, 0);
    loc = {};
    for (const u of ['uRes', 'uTime', 'uKick', 'uDir', 'uScene', 'uHue', 'uBase', 'uC1', 'uC2', 'uC3', 'uC4', 'uDark']) loc[u] = gl.getUniformLocation(prog, u);
  } catch (e) {
    console.warn('aurora: WebGL unavailable', e);
    gl = null;
    return false;
  }
  host.prepend(canvas);
  host.classList.add('gl');
  palette();
  size();
  draw();
  addEventListener('resize', () => {
    size();
    if (!running) draw();
  });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    palette();
    if (!running) draw();
  });
  matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', () => (still() ? stop() : start()));
  document.addEventListener('visibilitychange', () => (document.hidden ? stop() : start()));
  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    stop();
  });
  canvas.addEventListener('webglcontextrestored', () => location.reload());
  start();
  return true;
}

// The page the field should settle on.
export function auroraPage(page: string): void {
  target = [...(SCENES[page] ?? SCENES.sessions)];
  if (still() && gl) {
    scene = [...target];
    draw();
  }
}

// A page change: push the field the way the pages travel (d = +1 right, -1 left), speed its flow
// up and brighten it. Returns false when there is no live field.
export function auroraKick(d: number): boolean {
  if (!gl) return false;
  if (still()) return true;
  dir = d;
  kick = 1;
  start();
  return true;
}
