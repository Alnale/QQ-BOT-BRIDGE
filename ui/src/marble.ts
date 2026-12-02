// The three themes in one liquid (WebGL): the dark crimson of 熔流 (its stripes run along the flow's
// contours, as marbling does), the violet night of 深色 and the pearl and pastel light of 浅色, the
// surface lit as glossy liquid from a light that slides with the tilt. Three ways to draw them:
//   marble  (the update card, whatsnew.ts) one slowly flowing field, domain-warped noise, cut along
//           its contours into the three paints like marbled paper, each edge a fine ink line;
//   erode   (the login card, login.ts) the three as separate territories with clean borders, kept
//           apart at erosion 0; as erosion grows the borders are eaten into, in bites, then pits, then
//           dust, so each theme corrodes its way into the others, the eating edges smouldering (they
//           burn brightest while the erosion is advancing: burn);
//   dissolve (over the whole window, login.ts) one ragged burning front spreading from a point
//           over the window (cover), the themes wholly marbled together behind it; then a hole
//           burning open from the same point like paper (reveal); clear wherever it is not.
// Nothing in it sways: every change runs one way.

const FRAG = `
#ifdef GL_OES_standard_derivatives
#extension GL_OES_standard_derivatives : enable
#endif
precision highp float;
uniform vec2 uRes;
uniform float uT;
uniform float uOpen;
uniform float uClose;
uniform vec2 uTilt;
uniform float uMode;
uniform float uErode;
uniform float uBurn;
uniform float uCover;
uniform float uReveal;
uniform vec2 uAt;
uniform float uFar;
float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * f * (f * (f * 6. - 15.) + 10.);
  return mix(mix(hash(i), hash(i + vec2(1., 0.)), u.x), mix(hash(i + vec2(0., 1.)), hash(i + vec2(1., 1.)), u.x), u.y);
}
float fbm(vec2 p){
  float v = 0., a = .5;
  mat2 m = mat2(1.6, 1.2, -1.2, 1.6);
  for (int i = 0; i < 4; i++){ v += a * noise(p); p = m * p; a *= .5; }
  return v;
}
vec2 turn(vec2 p, float a){ float c = cos(a), s = sin(a); return vec2(c * p.x - s * p.y, s * p.x + c * p.y); }
// the flow: noise warped by noise warped by noise, so it folds into the filaments of marbled paint
float flow(vec2 p, float t, out vec2 q){
  q = vec2(fbm(p + vec2(0., t * .6)), fbm(p + vec2(5.2, 1.3) - t * .5));
  vec2 r = vec2(fbm(p + 3.2 * q + vec2(1.7, 9.2) + t * .35), fbm(p + 3.2 * q + vec2(8.3, 2.8) - t * .3));
  return fbm(p + 2.6 * r);
}
// 熔流: stripes along the contours, crimson to hot pink on black, copper veins, a thread of gold
vec3 molten(float h, vec2 q){
  float ph = h * 115.;
  float s = .5 + .5 * sin(ph);
  vec3 c = vec3(.03, .004, .016);
  c = mix(c, vec3(.6, .05, .19), smoothstep(.35, .85, s));
  c = mix(c, vec3(1., .26, .56), smoothstep(.84, .99, s) * .85);
  c += vec3(.86, .42, .2) * pow(.5 + .5 * sin(ph * 2. + 1.3), 26.) * .5;
  c += vec3(1., .8, .32) * pow(.5 + .5 * sin(ph * .5 + q.x * 6.), 50.);
  return c;
}
// 深色: violet night, glowing where the flow gathers
vec3 night(float h, vec2 q){
  vec3 c = vec3(.05, .045, .12);
  c += vec3(.42, .29, 1.) * smoothstep(.42, .78, q.x) * .75;
  c += vec3(0., .62, .95) * smoothstep(.55, .85, q.y) * .4;
  return c;
}
// 浅色: pearl, with lilac, cyan and pink drifting through it
vec3 pearl(float h, vec2 q){
  vec3 c = vec3(.93, .935, .975);
  vec3 tint = mix(mix(vec3(.66, .58, 1.), vec3(.55, .87, 1.), smoothstep(.35, .7, q.y)), vec3(1., .66, .84), smoothstep(.55, .8, q.x));
  return mix(c, tint, .5 * smoothstep(.3, .75, q.x * .6 + q.y * .5));
}
// the glossy surface over a field h: its relief, lit from a light that moves with the tilt
vec3 gloss(vec3 col, float h){
#ifdef GL_OES_standard_derivatives
  vec2 g = vec2(dFdx(h), dFdy(h)) * uRes.y * .045;
#else
  vec2 g = vec2(0.);
#endif
  vec3 n = normalize(vec3(-g, 1.));
  vec3 L = normalize(vec3(-.45 + uTilt.x * 1.2, .55 - uTilt.y * 1.2, .75));
  float spec = pow(max(dot(reflect(-L, n), vec3(0., 0., 1.)), 0.), 36.);
  return col * (.82 + .18 * dot(n, L)) + vec3(1., .97, .96) * spec * .32;
}
// The three territories, eaten into by erosion e. Bands across the card (浅色, 深色, 熔流) whose two
// borders are pushed about by noise that gains amplitude and finer octaves as e grows: big bites
// first, then pits, then dust, until islands of each theme sit deep in the others.
vec3 eroded(vec2 p, float e, float t, float burn){
  vec2 q;
  float h = flow(p * .95 + vec2(3.1, 1.7), t * .03, q);
  float s = dot(p, normalize(vec2(1., -.3))) + .04 * sin(dot(p, vec2(1.3, 2.1)) * 2.2);
  float a1 = fbm(p * 2.6 + vec2(1.3, 7.1)) - .5, a2 = fbm(p * 2.6 + vec2(9.4, 2.2)) - .5;
  float b1 = fbm(p * 8. + 4.7) - .5, b2 = fbm(p * 8. + 12.9) - .5;
  float c1 = fbm(p * 21. + 2.3) - .5, c2 = fbm(p * 21. + 31.7) - .5;
  float k = e * e;
  float sa = s + e * .75 * a1 + k * .32 * b1 + k * e * .12 * c1;
  float sb = s + e * .75 * a2 + k * .32 * b2 + k * e * .12 * c2;
  const float B1 = -.27;
  const float B2 = .27;
  float w = .004 + .002 * e;
  float wp = 1. - smoothstep(B1 - w, B1 + w, sa);
  float wm = smoothstep(B2 - w, B2 + w, sb) * (1. - wp);
  vec3 col = wp * pearl(h, q) + wm * molten(h, q) + (1. - wp - wm) * night(h, q);
  col = gloss(col, h);
  // the borders: a fine ink line while they are clean; eaten, they char and smoulder
  float da = abs(sa - B1), db = abs(sb - B2);
  float d = min(da, db);
  float ink = exp(-pow(d / .006, 2.));
  col = mix(col, vec3(.02, .01, .03), ink * (.55 + .3 * min(e, 1.)));
  float glow = min(1.6, e * .55 + burn * 1.6);
  col += vec3(1., .5, .16) * exp(-d / (.006 + .01 * min(e, 1.5) + .022 * burn)) * glow * .9;
  col += vec3(1., .88, .62) * exp(-pow(d / .004, 2.)) * glow * .7;
  // pitting along the eaten borders
  float pit = smoothstep(.12, .3, c1 + c2 * .5) * smoothstep(.06 * e + .001, 0., d) * smoothstep(.15, .6, e);
  col = mix(col, vec3(.03, .01, .02), pit * .75);
  return col;
}
void main(){
  float aspect = uRes.x / uRes.y;
  vec2 p = (gl_FragCoord.xy / uRes - .5) * vec2(aspect, 1.);
  float d = length(p);
  if (uMode > 1.5) {
    // dissolve: one ragged burning front spreads from uAt over the window, the three themes wholly
    // fused behind it; then a hole burns open from the same place, like paper, onto what is beneath
    vec2 o = p - (uAt - .5) * vec2(aspect, 1.);
    float r = length(o) / uFar;
    float rc = (fbm(p * 2.2 + 7.3) - .5) * .32 + (fbm(p * 7. + 1.9) - .5) * .12 + (noise(p * 30.) - .5) * .035;
    float rr = (fbm(p * 2.6 - 3.1) - .5) * .3 + (fbm(p * 8. + 5.5) - .5) * .12 + (noise(p * 34. + 9.) - .5) * .035;
    float dc = mix(-.4, 1.45, uCover) - (r + rc); // > 0 behind the spreading front
    float dr = (r + rr) - mix(-.4, 1.45, uReveal); // > 0 not yet burnt through
    float d = min(dc, dr);
    float px = 1.6 / uRes.y;
    // the paint: the update card's marbling, flowing
    vec2 q;
    float h = flow(p * 1.55 + vec2(3.1, 1.7), uT * .12, q);
    float wm = 1. - smoothstep(.445, .465, h);
    float wp = smoothstep(.555, .575, h);
    vec3 col = wm * molten(h, q) + (1. - wm - wp) * night(h, q) + wp * pearl(h, q);
    col = mix(col, vec3(.02, .01, .04), (exp(-pow((h - .455) / .006, 2.)) + exp(-pow((h - .565) / .006, 2.))) * .55);
    col = gloss(col, h);
    // charring toward a burning edge, an ember line on it with a white-hot core
    col = mix(col, vec3(.06, .02, .012), (1. - smoothstep(0., .055, d)) * .88);
    col += vec3(1., .42, .1) * exp(-pow(d / .008, 2.)) * 1.5 + vec3(1., .88, .6) * exp(-pow(d / .0028, 2.)) * 1.3;
    float m = smoothstep(-px, px, d);
    // beyond the edge: a glow cast on the window, and sparks lifting off where it has burnt through
    float halo = (step(dc, 0.) * step(0., dr) * exp(min(dc, 0.) / .025) + step(dr, 0.) * exp(min(dr, 0.) / .01) * .6) * (1. - m);
    float spark = smoothstep(.86, .97, noise(p * 64. + vec2(0., uT * 3.))) * exp(min(dr, 0.) / .04) * step(dr, 0.) * step(.001, uReveal);
    vec3 glow = vec3(1., .5, .16) * (halo * .55 + spark * 1.4);
    gl_FragColor = vec4(col * m + glow, clamp(m + halo * .35 + spark * .8, 0., 1.));
    return;
  }
  if (uMode > .5) {
    gl_FragColor = vec4(eroded(p, uErode, uT, uBurn), 1.);
    return;
  }
  // marble. draining: the card itself spins down (whatsnew.ts turns it), the liquid near the middle a
  // little further, as in a real vortex, and everything is drawn in toward the middle
  float k = uClose * uClose;
  p = turn(p, k * 3.2 * exp(-d * 2.4)) * (1. + k * 2.2);
  vec2 s = p * .95 + uTilt * .16 + vec2(3.1, 1.7);
  vec2 q;
  float h = flow(s, uT * .045, q);
  // three paints cut along the contours, each edge a fine dark line with a little light on it
  const float A = .385;
  const float B = .485;
  float w = .01;
  float wm = 1. - smoothstep(A - w, A + w, h);
  float wp = smoothstep(B - w, B + w, h);
  vec3 col = wm * molten(h, q) + (1. - wm - wp) * night(h, q) + wp * pearl(h, q);
  float ink = exp(-pow((h - A) / .006, 2.)) + exp(-pow((h - B) / .006, 2.));
  col = mix(col, vec3(.02, .01, .04), ink * .55);
  col += vec3(1., .85, .95) * (exp(-pow((h - A - .009) / .004, 2.)) + exp(-pow((h - B - .009) / .004, 2.))) * .12;
  col = gloss(col, h);
  // arriving: the liquid fills out from the middle behind a soft, uneven front
  float front = uOpen * 1.6 - .1 + (h - .5) * .5;
  col *= smoothstep(front + .02, front - .18, d);
  // draining: the middle glows as it all goes down it
  col += vec3(1., .9, .96) * exp(-d * d / (.006 + .03 * (1. - k))) * k * 1.6;
  gl_FragColor = vec4(col, 1.);
}`;

const VERT = 'attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}';

export interface MarbleLook {
  t: number;
  open: number; // marble: the card filling out from the middle, 0..1
  close: number; // marble: the card draining down its middle, 0..1
  tilt: [number, number]; // -1..1
  mode: 'marble' | 'erode' | 'dissolve';
  erode: number; // erode: how far the territories have eaten into each other (0 apart, 1 deep, 2 wild)
  burn: number; // erode: how hard the eaten borders smoulder (while the erosion advances)
  cover: number; // dissolve: the corrosion spreading over the window, 0..1
  reveal: number; // dissolve: the corrosion eating through, 0..1
  at: [number, number]; // dissolve: where it spreads from (0..1 of the canvas, y up)
  far: number; // dissolve: the distance to the farthest corner from there, in canvas heights
}

export function marbleLook(t = Math.random() * 40): MarbleLook {
  return { t, open: 1, close: 0, tilt: [0, 0], mode: 'marble', erode: 0, burn: 0, cover: 0, reveal: 0, at: [0.5, 0.5], far: 1 };
}

export interface Marble {
  draw(l: MarbleLook): void;
  stop(): void;
}

const MODES = { marble: 0, erode: 1, dissolve: 2 };

// The liquid on `canvas`, sized to `box` (a fraction of its pixels: it is soft anyway); null without
// WebGL. A dissolve canvas is transparent wherever the corrosion is not.
export function marble(canvas: HTMLCanvasElement, box: HTMLElement, { clear = false, scale = 0.75 } = {}): Marble | null {
  const gl = canvas.getContext('webgl', { antialias: false, depth: false, alpha: clear, premultipliedAlpha: true, powerPreference: 'low-power' });
  if (!gl) return null;
  gl.getExtension('OES_standard_derivatives');
  const sh = (type: number, src: string) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader');
    return s;
  };
  let prog: WebGLProgram;
  try {
    prog = gl.createProgram()!;
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FRAG));
    gl.bindAttribLocation(prog, 0, 'p');
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('link');
  } catch (e) {
    console.warn('marble: no liquid', e);
    return null;
  }
  gl.useProgram(prog);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const names = ['uRes', 'uT', 'uOpen', 'uClose', 'uTilt', 'uMode', 'uErode', 'uBurn', 'uCover', 'uReveal', 'uAt', 'uFar'] as const;
  const u = Object.fromEntries(names.map((n) => [n, gl.getUniformLocation(prog, n)])) as Record<(typeof names)[number], WebGLUniformLocation | null>;
  const size = () => {
    const s = Math.min(devicePixelRatio || 1, 1.5) * scale;
    canvas.width = Math.max(32, Math.round(box.offsetWidth * s));
    canvas.height = Math.max(32, Math.round(box.offsetHeight * s));
  };
  const ro = new ResizeObserver(size);
  ro.observe(box);
  size();
  return {
    draw(l) {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(u.uRes, canvas.width, canvas.height);
      gl.uniform1f(u.uT, l.t);
      gl.uniform1f(u.uOpen, l.open);
      gl.uniform1f(u.uClose, l.close);
      gl.uniform2f(u.uTilt, l.tilt[0], l.tilt[1]);
      gl.uniform1f(u.uMode, MODES[l.mode]);
      gl.uniform1f(u.uErode, l.erode);
      gl.uniform1f(u.uBurn, l.burn);
      gl.uniform1f(u.uCover, l.cover);
      gl.uniform1f(u.uReveal, l.reveal);
      gl.uniform2f(u.uAt, l.at[0], l.at[1]);
      gl.uniform1f(u.uFar, l.far);
      if (l.mode === 'dissolve') {
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    stop() {
      ro.disconnect();
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    },
  };
}
