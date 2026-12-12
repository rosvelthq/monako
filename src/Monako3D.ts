import { emotions } from './emotions.js';
import { fnv1a, resolveTraits } from './identity.js';
import type { EmotionConfig, EyeGeometry } from './emotions.js';
import type { EmotionName, EyeStyleName, MonakoOptions } from './traits.js';

/**
 * Monako3D — the face as a real sphere.
 *
 * The ball is ray-traced per pixel in one fragment shader (no meshes, no
 * three.js): each pixel finds where it hits the sphere, rotates that point
 * into the ball's own frame and asks whether it lies inside an eye. The eyes
 * are therefore painted *on the surface*: they foreshorten towards the limb,
 * slide behind the ball and come back round the other side when it spins.
 */

export type SpinDirection = 'left' | 'right' | 'up' | 'down';

export interface Monako3DOptions extends MonakoOptions {
  /** Spin all the way round every now and then while idle. Default true. */
  autoSpin?: boolean;
  /** Spin when the ball is clicked. Default true. */
  spinOnClick?: boolean;
  /** How far, in radians, the ball turns to follow the pointer. Default 0.75. */
  lookAngle?: number;
  /**
   * Draw a mesh over the ball, like a subdivided sphere in a 3D viewport.
   * `true` for white lines, or a `#rrggbb` line colour. Default off.
   */
  wireframe?: boolean | string;
  /** Mesh cells along each edge of the underlying cube. Default 8. */
  wireframeDensity?: number;
  /** Line opacity, 0..1. Default 0.55. */
  wireframeOpacity?: number;
  /**
   * Where the ball looks when nobody is moving the pointer, in radians:
   * x turns right, y tilts down. Default `{ x: -0.55, y: -0.45 }`, up and to
   * the left.
   */
  restLook?: { x: number; y: number };
}

type Vec3 = [number, number, number];
type Quat = [number, number, number, number]; // x, y, z, w

interface EyeFrame {
  center: Vec3;
  tangent: Vec3;
  bitangent: Vec3;
  halfSize: [number, number];
}

const quatAxisAngle = (axis: Vec3, angle: number): Quat => {
  const s = Math.sin(angle / 2);
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(angle / 2)];
};

const quatMul = (a: Quat, b: Quat): Quat => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];

/** Row-major 3x3 rotation for a unit quaternion. */
const quatToMat = ([x, y, z, w]: Quat): number[] => [
  1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
  2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
  2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y),
];

const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

const normalize = (v: Vec3): Vec3 => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};

const hexToRgb = (hex: string): Vec3 => {
  let h = hex.replace('#', '');
  if (h.length === 3) h = h.split('').map(c => c + c).join('');
  const n = parseInt(h.slice(0, 6), 16);
  if (Number.isNaN(n)) return [0, 0, 0];
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};

/** Back-in-out easing: a small wind-up, the turn, a small settle. */
const easeSpin = (t: number): number => {
  const c = 1.2;
  const c2 = c * 1.525;
  return t < 0.5
    ? (Math.pow(2 * t, 2) * ((c2 + 1) * 2 * t - c2)) / 2
    : (Math.pow(2 * t - 2, 2) * ((c2 + 1) * (t * 2 - 2) + c2) + 2) / 2;
};

/** Radius of the ball in clip space; the rest is room for anti-aliasing. */
const BALL_RADIUS = 0.94;

const VERT = `
attribute vec2 a_position;
varying vec2 v_uv;
void main() {
  v_uv = a_position;
  gl_Position = vec4(a_position, 0.0, 1.0);
}
`;

const FRAG = `
#ifdef GL_OES_standard_derivatives
#extension GL_OES_standard_derivatives : enable
#endif
precision highp float;
varying vec2 v_uv;

uniform float u_radius;
uniform float u_pixel;      // one pixel, in clip units
uniform mat3 u_toBody;      // view space -> ball space
uniform vec3 u_baseColor;
uniform vec3 u_eyeColor;
uniform int u_eyeStyle;     // 0 smooth, 1 pixel, 2 pill, 3 none

uniform vec3 u_eyeC[2];
uniform vec3 u_eyeT[2];
uniform vec3 u_eyeB[2];
uniform vec2 u_eyeH[2];

uniform vec3 u_wireColor;
uniform float u_wireAlpha;  // 0 = no mesh
uniform float u_wireDiv;

// Cube-sphere coordinates: which face of the cube a point projects to, and
// where on that face, evened out with atan so the quads stay close in size.
vec2 cubeFaceUV(vec3 p) {
  vec3 a = abs(p);
  vec2 uv;
  if (a.x >= a.y && a.x >= a.z) uv = p.yz / a.x;
  else if (a.y >= a.z) uv = p.xz / a.y;
  else uv = p.xy / a.z;
  return atan(uv) * 1.27323954; // 4 / pi: maps -45..45 degrees to -1..1
}

float sdEllipse(vec2 p, vec2 r) {
  return (length(p / r) - 1.0) * min(r.x, r.y);
}

float sdBox(vec2 p, vec2 h, float round) {
  vec2 q = abs(p) - h + round;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - round;
}

float eyeDistance(vec3 p, vec3 c, vec3 t, vec3 b, vec2 h) {
  if (dot(p, c) < 0.2) return 1.0;
  vec2 l = vec2(dot(p, t), dot(p, b));
  if (u_eyeStyle == 1) return sdBox(l, h, 0.0);
  if (u_eyeStyle == 2) return sdBox(l, h, min(h.x, h.y));
  return sdEllipse(l, h);
}

void main() {
  vec2 uv = v_uv;
  float r = length(uv);
  float alpha = 1.0 - smoothstep(u_radius - u_pixel, u_radius + u_pixel * 0.5, r);
  if (alpha <= 0.0) {
    gl_FragColor = vec4(0.0);
    return;
  }

  vec2 s = uv / u_radius;
  float z = sqrt(max(0.0, 1.0 - dot(s, s)));
  vec3 n = vec3(s, z);
  vec3 p = u_toBody * n;

  // Flat colour, no lighting: the eyes wrapping round the surface are
  // what make it read as a ball.
  vec3 color = u_baseColor;
  float wire = 0.0;
  if (u_wireAlpha > 0.0) {
    vec2 uv = cubeFaceUV(p);
    vec2 g = uv * u_wireDiv * 0.5;
    // Line width from the pixel's footprint on the surface, worked out rather
    // than taken from fwidth(): across a cube seam the face coordinates jump,
    // and fwidth there would dash the seam lines.
    float px = u_pixel / u_radius / max(z, 0.4);
    vec2 w = px * u_wireDiv * 0.5 * 1.27 * (1.0 + 0.35 * uv * uv);
    vec2 dist = abs(fract(g + 0.5) - 0.5) / w;
    float line = 1.0 - clamp(min(dist.x, dist.y) - 0.35, 0.0, 1.0);
    // Lines crowd together at the limb; let them fade out there.
    wire = line * u_wireAlpha * smoothstep(0.02, 0.4, z);
  }

  if (u_eyeStyle != 3) {
    float d = min(
      eyeDistance(p, u_eyeC[0], u_eyeT[0], u_eyeB[0], u_eyeH[0]),
      eyeDistance(p, u_eyeC[1], u_eyeT[1], u_eyeB[1], u_eyeH[1])
    );
#ifdef GL_OES_standard_derivatives
    // Exactly one screen pixel of edge, however the surface is foreshortened.
    float aa = clamp(fwidth(d), 1e-5, 0.08) * 0.75;
#else
    float aa = u_pixel / u_radius / max(z, 0.18);
#endif
    float eye = 1.0 - smoothstep(-aa, aa, d);
    color = mix(color, u_eyeColor, eye);
  }

  color = mix(color, u_wireColor, wire);

  gl_FragColor = vec4(color * alpha, alpha);
}
`;

const EYE_STYLE_INDEX: Record<EyeStyleName, number> = { smooth: 0, pixel: 1, pill: 2, none: 3 };

export class Monako3D {
  readonly options: {
    size: number;
    color: string;
    eyeColor: string;
    emotion: EmotionName;
    eyeStyle: EyeStyleName;
    followCursor: boolean;
    autoAnimate: boolean;
    autoSpin: boolean;
    spinOnClick: boolean;
    lookAngle: number;
    wireframe: string | null;
    wireframeDensity: number;
    wireframeOpacity: number;
    restLook: { x: number; y: number };
  };

  private canvas: HTMLCanvasElement;
  private gl: WebGLRenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private uniforms: Record<string, WebGLUniformLocation | null> = {};
  private emotion: EmotionConfig;
  private random: () => number;

  // Look spring (yaw, pitch), in radians.
  private look = { x: 0, y: 0, vx: 0, vy: 0 };
  private lookTarget = { x: 0, y: 0 };
  private wanderTarget = { x: 0, y: 0 };
  private lastPointer = -Infinity;

  private spinState: { axis: Vec3; start: number; duration: number } | null = null;
  private blinkStart = -Infinity;
  private visible = true;
  private reducedMotion = false;

  private rafId: number | null = null;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private cleanups: (() => void)[] = [];

  constructor(options: Monako3DOptions = {}) {
    const traits = resolveTraits(options);
    this.options = {
      size: options.size || 100,
      color: traits.color,
      eyeColor: traits.eyeColor,
      emotion: traits.emotion,
      eyeStyle: traits.eyeStyle,
      followCursor: options.followCursor ?? true,
      autoAnimate: options.autoAnimate ?? true,
      autoSpin: options.autoSpin ?? true,
      spinOnClick: options.spinOnClick ?? true,
      lookAngle: options.lookAngle ?? 0.75,
      wireframe: options.wireframe === true
        ? '#ffffff'
        : typeof options.wireframe === 'string' ? options.wireframe : null,
      wireframeDensity: options.wireframeDensity ?? 8,
      wireframeOpacity: options.wireframeOpacity ?? 0.55,
      restLook: options.restLook ?? { x: -0.55, y: -0.45 },
    };
    this.emotion = emotions[this.options.emotion] ?? emotions.neutral;
    // Start already resting, rather than swinging there from dead ahead.
    const rest = this.options.restLook;
    this.look.x = this.wanderTarget.x = this.lookTarget.x = rest.x;
    this.look.y = this.wanderTarget.y = this.lookTarget.y = rest.y;
    this.random = this.createRandom(traits.seed ?? options.seed ?? null);

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'monako-3d';
    this.canvas.style.display = 'block';
    this.applySize();

    if (!this.initGL()) {
      this.ctx2d = this.canvas.getContext('2d');
    }

    const container = typeof options.container === 'string'
      ? document.querySelector(options.container)
      : options.container;
    container?.appendChild(this.canvas);

    this.reducedMotion = typeof matchMedia === 'function'
      && matchMedia('(prefers-reduced-motion: reduce)').matches;

    this.setupInteraction();
    this.render(performance.now());

    if (this.options.autoAnimate) {
      this.scheduleBlink();
      this.scheduleWander();
      this.scheduleAutoSpin();
      this.loop();
    }
  }

  // ── Setup ──────────────────────────────────────────────────────────────

  private createRandom(seed: string | number | null): () => number {
    if (seed === null || seed === undefined) return Math.random;
    let s = typeof seed === 'number' ? seed >>> 0 : fnv1a(String(seed));
    if (s === 0) s = 0x9e3779b9;
    return () => {
      s = (Math.imul(s, 1103515245) + 12345) >>> 0;
      return s / 0x100000000;
    };
  }

  private applySize(): void {
    const dpr = Math.min(typeof devicePixelRatio === 'number' ? devicePixelRatio : 1, 3);
    const px = Math.max(1, Math.round(this.options.size * dpr));
    this.canvas.width = px;
    this.canvas.height = px;
    this.canvas.style.width = `${this.options.size}px`;
    this.canvas.style.height = `${this.options.size}px`;
    if (this.gl) {
      this.gl.viewport(0, 0, px, px);
      this.gl.uniform1f(this.uniforms.pixel!, 2 / px);
    }
  }

  private initGL(): boolean {
    const gl = this.canvas.getContext('webgl', {
      alpha: true,
      antialias: false,
      premultipliedAlpha: true,
    });
    if (!gl) return false;
    // Enables fwidth() in the shader for pixel-exact eye edges.
    gl.getExtension('OES_standard_derivatives');

    const compile = (type: number, src: string): WebGLShader | null => {
      const shader = gl.createShader(type);
      if (!shader) return null;
      gl.shaderSource(shader, src);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        console.warn('[monako3d]', gl.getShaderInfoLog(shader));
        return null;
      }
      return shader;
    };

    const vs = compile(gl.VERTEX_SHADER, VERT);
    const fs = compile(gl.FRAGMENT_SHADER, FRAG);
    const program = gl.createProgram();
    if (!vs || !fs || !program) return false;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return false;
    gl.useProgram(program);

    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(program, 'a_position');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    const u = (name: string) => gl.getUniformLocation(program, name);
    this.uniforms = {
      radius: u('u_radius'),
      pixel: u('u_pixel'),
      toBody: u('u_toBody'),
      baseColor: u('u_baseColor'),
      eyeColor: u('u_eyeColor'),
      eyeStyle: u('u_eyeStyle'),
      wireColor: u('u_wireColor'),
      wireAlpha: u('u_wireAlpha'),
      wireDiv: u('u_wireDiv'),
      eyeC: u('u_eyeC'),
      eyeT: u('u_eyeT'),
      eyeB: u('u_eyeB'),
      eyeH: u('u_eyeH'),
    };

    this.gl = gl;
    gl.uniform1f(this.uniforms.radius!, BALL_RADIUS);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.uniform1f(this.uniforms.pixel!, 2 / this.canvas.width);

    const onLost = (e: Event) => e.preventDefault();
    this.canvas.addEventListener('webglcontextlost', onLost);
    this.cleanups.push(() => this.canvas.removeEventListener('webglcontextlost', onLost));
    return true;
  }

  private setupInteraction(): void {
    if (this.options.followCursor) {
      const onMove = (e: PointerEvent) => {
        const rect = this.canvas.getBoundingClientRect();
        const dx = e.clientX - (rect.left + rect.width / 2);
        const dy = e.clientY - (rect.top + rect.height / 2);
        // Saturating curve: close to the ball the head turns a lot, far away
        // it never quite reaches the limit.
        const reach = Math.max(window.innerWidth, window.innerHeight) * 0.35;
        this.lookTarget.x = Math.tanh(dx / reach) * this.options.lookAngle;
        this.lookTarget.y = Math.tanh(dy / reach) * this.options.lookAngle * 0.7;
        this.lastPointer = performance.now();
      };
      document.addEventListener('pointermove', onMove);
      this.cleanups.push(() => document.removeEventListener('pointermove', onMove));
    }

    if (this.options.spinOnClick) {
      const onClick = () => this.spin(this.random() < 0.5 ? 'left' : 'right');
      this.canvas.addEventListener('click', onClick);
      this.canvas.style.cursor = 'pointer';
      this.cleanups.push(() => this.canvas.removeEventListener('click', onClick));
    }

    if (typeof IntersectionObserver === 'function') {
      const io = new IntersectionObserver(([entry]) => {
        this.visible = entry?.isIntersecting ?? true;
      });
      io.observe(this.canvas);
      this.cleanups.push(() => io.disconnect());
    }
  }

  // ── Behaviour ──────────────────────────────────────────────────────────

  private later(fn: () => void, ms: number): void {
    const id = setTimeout(() => {
      this.timers = this.timers.filter(t => t !== id);
      fn();
    }, ms);
    this.timers.push(id);
  }

  private scheduleBlink(): void {
    const [min, max] = this.emotion.blinkInterval;
    this.later(() => {
      this.blink();
      // Now and then, a double blink.
      if (this.random() < 0.15) this.later(() => this.blink(), 260);
      this.scheduleBlink();
    }, min + this.random() * (max - min));
  }

  private scheduleWander(): void {
    this.later(() => {
      const a = this.options.lookAngle;
      // Mostly hold the resting gaze, with small glances around it.
      const rest = this.options.restLook;
      this.wanderTarget.x = rest.x + (this.random() - 0.5) * a * 0.35;
      this.wanderTarget.y = rest.y + (this.random() - 0.5) * a * 0.25;
      this.scheduleWander();
    }, 1400 + this.random() * 2600);
  }

  private scheduleAutoSpin(): void {
    this.later(() => {
      if (this.options.autoSpin && !this.reducedMotion && this.visible) {
        const r = this.random();
        this.spin(r < 0.4 ? 'left' : r < 0.8 ? 'right' : r < 0.9 ? 'up' : 'down');
      }
      this.scheduleAutoSpin();
    }, 5000 + this.random() * 7000);
  }

  private loop(): void {
    let last = performance.now();
    const frame = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      this.step(now, dt);
      if (this.visible) this.render(now);
      this.rafId = requestAnimationFrame(frame);
    };
    this.rafId = requestAnimationFrame(frame);
  }

  private step(now: number, dt: number): void {
    const idle = now - this.lastPointer;
    let tx = this.lookTarget.x;
    let ty = this.lookTarget.y;
    if (!this.options.followCursor || idle > 1500) {
      const k = this.options.followCursor ? Math.min(1, (idle - 1500) / 800) : 1;
      tx = tx * (1 - k) + this.wanderTarget.x * k;
      ty = ty * (1 - k) + this.wanderTarget.y * k;
    }

    // Slightly under-damped spring: the head arrives with a little settle.
    const stiffness = 90;
    const damping = 13;
    const l = this.look;
    l.vx += ((tx - l.x) * stiffness - l.vx * damping) * dt;
    l.vy += ((ty - l.y) * stiffness - l.vy * damping) * dt;
    l.x += l.vx * dt;
    l.y += l.vy * dt;
  }

  // ── Rendering ──────────────────────────────────────────────────────────

  private orientation(now: number): Quat {
    // Look: yaw about Y, then pitch about X (positive pitch looks down).
    let q = quatMul(
      quatAxisAngle([0, 1, 0], this.look.x),
      quatAxisAngle([1, 0, 0], this.look.y),
    );

    // Breathing: a tiny roll so a still ball never looks frozen.
    q = quatMul(quatAxisAngle([0, 0, 1], Math.sin(now / 1900) * 0.03), q);

    if (this.spinState) {
      const t = (now - this.spinState.start) / this.spinState.duration;
      if (t >= 1) {
        this.spinState = null;
      } else {
        q = quatMul(quatAxisAngle(this.spinState.axis, easeSpin(Math.max(0, t)) * Math.PI * 2), q);
      }
    }
    return q;
  }

  private blinkAmount(now: number): number {
    const t = (now - this.blinkStart) / 170;
    if (t < 0 || t > 1) return 0;
    return t < 0.45 ? t / 0.45 : 1 - (t - 0.45) / 0.55;
  }

  /** Where each eye sits on the unit sphere, in the ball's own frame. */
  private eyeFrames(blink: number): [EyeFrame, EyeFrame] {
    const style = this.options.eyeStyle;
    const frame = (g: EyeGeometry, side: -1 | 1): EyeFrame => {
      // The 2D face is a circle of radius 48 in a 100-unit box: map its eye
      // positions onto the front of the sphere.
      const x = (g.cx - 0.5) / 0.48;
      const y = (0.5 - g.cy) / 0.48;
      const center = normalize([x * 1.05, y, Math.sqrt(Math.max(0.05, 1 - x * x - y * y))]);

      let tangent = normalize(cross([0, 1, 0], center));
      let bitangent = cross(center, tangent);

      // Emotion tilts, in the same sense as the SVG face (whose y points down).
      const tilt = ((this.emotion.tiltAngle ?? 0) - (this.emotion.droopAngle ?? 0)) * side;
      if (tilt) {
        const a = (-tilt * Math.PI) / 180;
        const c = Math.cos(a);
        const s = Math.sin(a);
        const t0 = tangent;
        tangent = [t0[0] * c + bitangent[0] * s, t0[1] * c + bitangent[1] * s, t0[2] * c + bitangent[2] * s];
        bitangent = [bitangent[0] * c - t0[0] * s, bitangent[1] * c - t0[1] * s, bitangent[2] * c - t0[2] * s];
      }

      let hx = (g.rx * 0.8) / 0.48;
      let hy = (g.ry * 0.8) / 0.48;
      if (style === 'pill') { hx *= 0.68; hy *= 0.78; }
      if (style === 'pixel') { hx *= 0.7; hy *= 0.8; }
      hy *= Math.max(0.06, 1 - blink);
      return { center, tangent, bitangent, halfSize: [hx * 0.92, hy * 0.92] };
    };
    return [frame(this.emotion.leftEye, -1), frame(this.emotion.rightEye, 1)];
  }

  private render(now: number): void {
    const q = this.orientation(now);
    const eyes = this.eyeFrames(this.blinkAmount(now));

    if (this.gl) {
      const gl = this.gl;
      const u = this.uniforms;
      // view -> body is the inverse (transpose) of body -> view. GLSL reads
      // column-major, so handing it the row-major body -> view matrix as-is
      // gives exactly that transpose.
      gl.uniformMatrix3fv(u.toBody!, false, quatToMat(q));
      gl.uniform3fv(u.baseColor!, hexToRgb(this.options.color));
      gl.uniform3fv(u.eyeColor!, hexToRgb(this.options.eyeColor));
      gl.uniform1i(u.eyeStyle!, EYE_STYLE_INDEX[this.options.eyeStyle] ?? 0);
      gl.uniform3fv(u.eyeC!, [...eyes[0].center, ...eyes[1].center]);
      gl.uniform3fv(u.eyeT!, [...eyes[0].tangent, ...eyes[1].tangent]);
      gl.uniform3fv(u.eyeB!, [...eyes[0].bitangent, ...eyes[1].bitangent]);
      gl.uniform2fv(u.eyeH!, [...eyes[0].halfSize, ...eyes[1].halfSize]);
      const wire = this.options.wireframe;
      gl.uniform3fv(u.wireColor!, hexToRgb(wire ?? '#ffffff'));
      gl.uniform1f(u.wireAlpha!, wire ? Math.max(0, Math.min(1, this.options.wireframeOpacity)) : 0);
      gl.uniform1f(u.wireDiv!, Math.max(2, Math.round(this.options.wireframeDensity / 2) * 2));
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      return;
    }

    this.render2D(q, eyes);
  }

  /** No WebGL: flat disc, eyes projected from the same sphere. */
  private render2D(q: Quat, eyes: [EyeFrame, EyeFrame]): void {
    const ctx = this.ctx2d;
    if (!ctx) return;
    const w = this.canvas.width;
    const R = (w / 2) * BALL_RADIUS;
    const m = quatToMat(q);
    const rot = (v: Vec3): Vec3 => [
      m[0]! * v[0] + m[1]! * v[1] + m[2]! * v[2],
      m[3]! * v[0] + m[4]! * v[1] + m[5]! * v[2],
      m[6]! * v[0] + m[7]! * v[1] + m[8]! * v[2],
    ];
    ctx.clearRect(0, 0, w, w);
    ctx.fillStyle = this.options.color;
    ctx.beginPath();
    ctx.arc(w / 2, w / 2, R, 0, Math.PI * 2);
    ctx.fill();
    if (this.options.eyeStyle === 'none') return;
    ctx.fillStyle = this.options.eyeColor;
    for (const e of eyes) {
      const c = rot(e.center);
      if (c[2] <= 0.05) continue;
      const t = rot(e.tangent);
      const b = rot(e.bitangent);
      ctx.save();
      ctx.setTransform(
        t[0] * R, -t[1] * R, b[0] * R, -b[1] * R,
        w / 2 + c[0] * R, w / 2 - c[1] * R,
      );
      ctx.beginPath();
      ctx.ellipse(0, 0, e.halfSize[0], e.halfSize[1], 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  // ── Public API ─────────────────────────────────────────────────────────

  /** One full turn of the ball. The eyes travel all the way round the surface. */
  spin(direction: SpinDirection = 'right', duration = 1150): void {
    const axes: Record<SpinDirection, Vec3> = {
      right: [0, 1, 0],
      left: [0, -1, 0],
      down: [1, 0, 0],
      up: [-1, 0, 0],
    };
    this.spinState = { axis: axes[direction], start: performance.now(), duration };
    if (!this.options.autoAnimate) this.loopOnce(duration);
  }

  /** Without the main loop, animate just long enough to finish a gesture. */
  private loopOnce(ms: number): void {
    const end = performance.now() + ms + 50;
    const frame = (now: number) => {
      this.render(now);
      if (now < end) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }

  get isSpinning(): boolean {
    return this.spinState !== null;
  }

  blink(): void {
    this.blinkStart = performance.now();
    if (!this.options.autoAnimate) this.loopOnce(200);
  }

  /** Point the face at a spot: x and y in 0..1 across the ball's view. */
  lookAt(x: number, y: number): void {
    this.lookTarget.x = (x - 0.5) * 2 * this.options.lookAngle;
    this.lookTarget.y = (y - 0.5) * 2 * this.options.lookAngle * 0.7;
    this.lastPointer = performance.now();
  }

  setEmotion(emotion: EmotionName): void {
    if (!emotions[emotion]) return;
    this.options.emotion = emotion;
    this.emotion = emotions[emotion];
    this.redraw();
  }

  setEyeStyle(style: EyeStyleName): void {
    this.options.eyeStyle = style;
    this.redraw();
  }

  setColor(color: string): void {
    this.options.color = color;
    this.redraw();
  }

  setEyeColor(color: string): void {
    this.options.eyeColor = color;
    this.redraw();
  }

  /** Show the mesh (`true` = white, or a `#rrggbb` colour), or hide it. */
  setWireframe(wireframe: boolean | string): void {
    this.options.wireframe = wireframe === true ? '#ffffff' : wireframe || null;
    this.redraw();
  }

  setAutoSpin(on: boolean): void {
    this.options.autoSpin = on;
  }

  setSize(size: number): void {
    this.options.size = size;
    this.applySize();
    this.redraw();
  }

  private redraw(): void {
    if (!this.options.autoAnimate) this.render(performance.now());
  }

  getElement(): HTMLCanvasElement {
    return this.canvas;
  }

  destroy(): void {
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.timers.forEach(clearTimeout);
    this.timers = [];
    this.cleanups.forEach(fn => fn());
    this.cleanups = [];
    this.gl?.getExtension('WEBGL_lose_context')?.loseContext();
    this.gl = null;
    this.canvas.remove();
  }
}
