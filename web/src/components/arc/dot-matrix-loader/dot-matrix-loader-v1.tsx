"use client";

import { useEffect, useLayoutEffect, useRef } from "react";
import type { CSSProperties } from "react";
import { useInView, useReducedMotion } from "motion/react";
import styles from "./dot-matrix-loader.module.css";
import type { DotMatrixLoaderProps, DotMatrixLoaderState } from "./dot-matrix-loader";

/** The original 7 by 7 loader, kept for Arc v1. Variants added later fall back to the wave here. */
type V1Variant = "wave" | "spiral" | "rain" | "ripple" | "snake" | "scan";


const N = 7;
const COUNT = N * N;
const PITCH = 10;
const R_MIN = 1.35;
const R_MAX = 3.3;
const FLOOR = .11;
const C = (N - 1) / 2;

const cells = Array.from({ length: COUNT }, (_, i) => {
  const x = i % N, y = Math.floor(i / N);
  const dx = x - C, dy = y - C;
  return { x, y, rho: Math.hypot(dx, dy), theta: Math.atan2(dy, dx) };
});

/** A stable pseudo random number from 0 to 1 per integer seed. */
const hash = (n: number) => { const s = Math.sin(n * 127.1 + 311.7) * 43758.5453; return s - Math.floor(s); };
const mod = (a: number, n: number) => ((a % n) + n) % n;
const clamp01 = (v: number) => v < 0 ? 0 : v > 1 ? 1 : v;
const smooth = (v: number) => { const c = clamp01(v); return c * c * (3 - 2 * c); };

/** Sort keys into ranks from 0 to COUNT - 1: the order dots light in as progress arrives. */
function ranksFrom(key: (i: number) => number) {
  const order = cells.map((_, i) => i).sort((a, b) => key(a) - key(b));
  const ranks = new Array<number>(COUNT);
  order.forEach((cell, rank) => { ranks[cell] = rank; });
  return ranks;
}

/** Concentric square rings, outermost first, each walked clockwise from its top left corner. */
const rings: number[][] = (() => {
  const out: number[][] = [];
  for (let k = 0; k <= C; k++) {
    const lo = k, hi = N - 1 - k, ring: number[] = [];
    if (lo === hi) { out.push([lo * N + lo]); break; }
    for (let x = lo; x < hi; x++) ring.push(lo * N + x);
    for (let y = lo; y < hi; y++) ring.push(y * N + hi);
    for (let x = hi; x > lo; x--) ring.push(hi * N + x);
    for (let y = hi; y > lo; y--) ring.push(y * N + lo);
    out.push(ring);
  }
  return out;
})();
const ringOf = new Array<[number, number]>(COUNT);
rings.forEach((ring, k) => ring.forEach((cell, j) => { ringOf[cell] = [k, j]; }));
const snakeOrder = rings.flat();

/** Clockwise angle from twelve o'clock, 0 to 1. */
const clockAngle = (i: number) => mod(cells[i].theta + Math.PI / 2, Math.PI * 2) / (Math.PI * 2);

const RANKS: Record<V1Variant, number[]> = {
  // A slanted front sweeping left to right.
  wave: ranksFrom(i => cells[i].x + cells[i].y * .42),
  // A clock hand sweeping round from twelve, center first.
  spiral: ranksFrom(i => cells[i].rho === 0 ? -1 : clockAngle(i) + cells[i].rho * .001),
  // A tank filling from the bottom, each row settling in a scattered order.
  rain: ranksFrom(i => (N - 1 - cells[i].y) + hash(i * 3.1) * .92),
  // A disc growing from the center.
  ripple: ranksFrom(i => cells[i].rho + clockAngle(i) * .02),
  // Rings walked from the outside in.
  snake: ranksFrom(i => snakeOrder.indexOf(i)),
  // A printer raster, row by row, alternating direction.
  scan: ranksFrom(i => cells[i].y * N + (cells[i].y % 2 ? N - 1 - cells[i].x : cells[i].x)),
};

/** Indeterminate brightness of one dot at time t, from 0 to 1. */
function pattern(variant: V1Variant, i: number, t: number): number {
  const { x, y, rho, theta } = cells[i];
  switch (variant) {
    case "wave": {
      const phase = t * 3.1 - (x * .66 + y * .4);
      const s = (Math.sin(phase) + 1) / 2;
      return s * s * s;
    }
    case "spiral": {
      // Two spiral arms turning around the center, tightening toward the middle.
      const arm = Math.cos(2 * theta - rho * 1.25 - t * 3.6);
      const s = (arm + 1) / 2;
      return rho === 0 ? .45 + .35 * Math.sin(t * 3.6) : Math.pow(s, 3.2);
    }
    case "rain": {
      const speed = 7 + hash(x + 1) * 5, tail = 3.4, gap = 2 + hash(x + 9) * 5;
      const head = mod(t * speed + hash(x + 21) * 20, N + tail + gap) - 1;
      const d = head - y;
      if (d < -.5 || d > tail) return 0;
      return d < 0 ? 1 + d * 2 : Math.pow(1 - d / tail, 1.6);
    }
    case "ripple": {
      let v = 0;
      for (let k = 0; k < 2; k++) {
        const front = mod(t * 3.1 - k * 2.6, 5.2) - .35;
        const fade = 1 - clamp01(front / 5.2);
        v = Math.max(v, Math.exp(-((rho - front) ** 2) / .36) * fade);
      }
      return v;
    }
    case "snake": {
      const [k, j] = ringOf[i];
      const ring = rings[k];
      if (ring.length === 1) return .3 + .3 * (Math.sin(t * 4) + 1) / 2;
      const speed = [11, 8, 6][k], length = [7, 5, 3][k], dir = k % 2 ? -1 : 1;
      const head = mod(dir * t * speed, ring.length);
      const d = Math.floor(mod(dir * (head - j), ring.length));
      return d < length ? Math.pow(1 - d / length, .9) : 0;
    }
    case "scan": {
      // A sweeping line, eased at the ends; the phosphor afterglow is added by the loop.
      const line = C + (C + .6) * Math.sin(t * 2.3);
      return Math.pow(clamp01(1 - Math.abs(y - line) / 1.05), 1.4) * (.82 + .18 * hash(x * 7 + Math.floor(t * 12)));
    }
  }
}

const mask = (rows: string[]) => rows.join("").split("").map(c => c === "#");
const CHECK = mask([".......", "......#", ".....#.", "#...#..", ".#.#...", "..#....", "......."]);
const CROSS = mask([".......", ".#...#.", "..#.#..", "...#...", "..#.#..", ".#...#.", "......."]);
/** Stroke order of each glyph, so the check and the cross are drawn rather than switched on. */
const CHECK_ORDER = [3 * N, 4 * N + 1, 5 * N + 2, 4 * N + 3, 3 * N + 4, 2 * N + 5, N + 6];
const CROSS_ORDER = [N + 1, 2 * N + 2, 3 * N + 3, 4 * N + 4, 5 * N + 5, N + 5, 2 * N + 4, 4 * N + 2, 5 * N + 1];

/** Springs a value toward a target with semi implicit Euler, in two substeps so a long frame stays stable. */
function spring(x: number, v: number, target: number, dt: number, omega: number, zeta: number): [number, number] {
  const h = dt / 2;
  for (let s = 0; s < 2; s++) {
    v += (-omega * omega * (x - target) - 2 * zeta * omega * v) * h;
    x += v * h;
  }
  return [x, v];
}

export function DotMatrixLoaderV1({
  variant: requested = "wave",
  state = "loading",
  progress,
  size = 48,
  accent,
  label = "Loading",
  successLabel = "Done",
  errorLabel = "Failed",
  decorative = false,
  className,
  style,
}: DotMatrixLoaderProps) {
  const variant: V1Variant = requested in RANKS ? requested as V1Variant : "wave";
  const root = useRef<HTMLSpanElement>(null);
  const group = useRef<SVGGElement>(null);
  const dots = useRef<(SVGCircleElement | null)[]>([]);
  const reduced = useReducedMotion() ?? false;
  const inView = useInView(root, { margin: "80px" });
  const determinate = typeof progress === "number" && Number.isFinite(progress);
  const value = determinate ? clamp01(progress) : 0;

  const input = useRef({ variant, state, value, determinate, reduced });
  useLayoutEffect(() => { input.current = { variant, state, value, determinate, reduced }; });
  const wake = useRef<() => void>(() => {});

  /** Everything the loop animates. It lives across renders so every change continues from where the dots are. */
  const sim = useRef({
    t: 0, d: 0, dv: 0, p: 0, pv: 0,
    w: new Float32Array(COUNT), wv: new Float32Array(COUNT),
    g: new Float32Array(COUNT), gv: new Float32Array(COUNT),
    wTarget: new Float32Array(COUNT), gTarget: new Float32Array(COUNT),
    switchAt: new Float32Array(COUNT), pendingW: new Float32Array(COUNT), pendingG: new Float32Array(COUNT),
    glow: new Float32Array(COUNT),
    clock: 0, shakeAt: -1, lastState: null as DotMatrixLoaderState | null, written: new Float32Array(COUNT * 2).fill(-1), shake: 0,
  });

  // Schedule the per dot hand off whenever the state changes.
  useEffect(() => {
    const s = sim.current;
    if (s.lastState === state) return;
    const first = s.lastState === null;
    s.lastState = state;
    const now = s.clock;
    const glyph = state === "success" ? CHECK : state === "error" ? CROSS : null;
    const order = state === "success" ? CHECK_ORDER : CROSS_ORDER;
    for (let i = 0; i < COUNT; i++) {
      // A loader that mounts already resolved shows its glyph at once.
      if (first) { s.w[i] = s.wTarget[i] = s.pendingW[i] = glyph ? 1 : 0; s.g[i] = s.gTarget[i] = s.pendingG[i] = glyph?.[i] ? 1 : 0; continue; }
      let delay = 0;
      if (glyph && !reduced) delay = glyph[i] ? .1 + order.indexOf(i) * .045 : cells[i].rho * .028;
      s.switchAt[i] = now + delay;
      s.pendingW[i] = glyph ? 1 : 0;
      s.pendingG[i] = glyph ? (glyph[i] ? 1 : 0) : s.gTarget[i];
    }
    if (state === "error" && !reduced && !first) s.shakeAt = now + .12;
    wake.current();
  }, [state, reduced]);

  useEffect(() => { wake.current(); }, [variant, value, determinate, reduced]);

  useEffect(() => {
    if (!inView) return;
    let frame = 0, last = 0, running = false;
    const s = sim.current;

    const tick = (now: number) => {
      const dt = Math.min(last ? (now - last) / 1000 : 1 / 60, 1 / 30);
      last = now;
      const { variant: v, state: st, value: target, determinate: det, reduced: rm } = input.current;
      s.clock += dt;
      if (!rm) s.t += dt;
      const loading = st === "loading";

      [s.d, s.dv] = spring(s.d, s.dv, det ? 1 : 0, dt, rm ? 30 : 9, 1);
      [s.p, s.pv] = spring(s.p, s.pv, det ? target : s.p, dt, rm ? 30 : 11, 1);

      const ranks = RANKS[v];
      const breathe = rm && loading ? .62 + .38 * (.5 + .5 * Math.cos(s.clock * Math.PI * 2 / 2.4)) : 1;
      const fillFront = s.p * COUNT;
      const decay = Math.exp(-dt * 4.2);
      let busy = loading || Math.abs(s.d - (det ? 1 : 0)) > .002 || Math.abs(s.p - target) > .002 && det;

      for (let i = 0; i < COUNT; i++) {
        if (s.clock >= s.switchAt[i]) { s.wTarget[i] = s.pendingW[i]; s.gTarget[i] = s.pendingG[i]; }
        [s.w[i], s.wv[i]] = spring(s.w[i], s.wv[i], s.wTarget[i], dt, rm ? 40 : 20, rm ? 1 : .52);
        [s.g[i], s.gv[i]] = spring(s.g[i], s.gv[i], s.gTarget[i], dt, rm ? 40 : 22, rm ? 1 : .6);
        if (Math.abs(s.w[i] - s.wTarget[i]) > .002 || Math.abs(s.wv[i]) > .01 || Math.abs(s.g[i] - s.gTarget[i]) > .002 || Math.abs(s.gv[i]) > .01 || s.clock < s.switchAt[i]) busy = true;

        // Skip the pattern entirely once a dot shows the result, so a settled check costs nothing.
        let lit = 0;
        if (s.w[i] < .999 || Math.abs(s.wv[i]) > .01) {
          let ind = pattern(v, i, rm ? 1.35 : s.t);
          if (v === "scan") { s.glow[i] = Math.max(ind, s.glow[i] * decay); ind = s.glow[i]; }
          // Filled dots rest a step below full so the leading dot, and later the glyph, stand out from the body.
          const ahead = fillFront - ranks[i];
          const fill = smooth(ahead + .5);
          const front = s.p < .999 ? Math.max(0, 1 - Math.abs(ahead - .4) / 1.6) * .24 : 0;
          const detLit = fill * .74 + front + (1 - fill) * ind * .3;
          lit = (ind + (detLit - ind) * s.d) * breathe;
        }
        lit += (s.g[i] - lit) * s.w[i];

        const r = R_MIN + (R_MAX - R_MIN) * Math.max(0, lit);
        const o = FLOOR + (1 - FLOOR) * clamp01(lit);
        const el = dots.current[i];
        if (el) {
          const rr = Math.round(r * 100) / 100, oo = Math.round(o * 1000) / 1000;
          if (s.written[i * 2] !== rr) { el.setAttribute("r", String(rr)); s.written[i * 2] = rr; }
          if (s.written[i * 2 + 1] !== oo) { el.setAttribute("fill-opacity", String(oo)); s.written[i * 2 + 1] = oo; }
        }
      }

      // A short damped shake when the cross lands.
      let shake = 0;
      if (s.shakeAt >= 0 && !rm) {
        const tau = s.clock - s.shakeAt;
        if (tau > 0 && tau < .7) { shake = 2.4 * Math.exp(-tau * 7.5) * Math.sin(tau * 44); busy = true; }
        else if (tau >= .7) s.shakeAt = -1;
        else busy = true;
      }
      if (shake !== s.shake && group.current) { group.current.setAttribute("transform", `translate(${shake.toFixed(2)} 0)`); s.shake = shake; }

      if (busy || (rm && loading)) frame = requestAnimationFrame(tick);
      else { running = false; last = 0; }
    };

    const start = () => {
      if (running || document.hidden) return;
      running = true; last = 0;
      frame = requestAnimationFrame(tick);
    };
    const onVisibility = () => {
      if (document.hidden) { cancelAnimationFrame(frame); running = false; } else start();
    };
    wake.current = start;
    start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", onVisibility);
      wake.current = () => {};
    };
  }, [inView]);

  const loading = state === "loading";
  const announcement = state === "success" ? successLabel : state === "error" ? errorLabel : "";
  const view = N * PITCH;

  return <span
    ref={root}
    className={[styles.root, className].filter(Boolean).join(" ")}
    data-state={state}
    data-variant={variant}
    style={{ ...(accent ? { "--dot-matrix-accent": accent } : null), width: size, height: size, ...style } as CSSProperties}
  >
    <svg className={styles.svg} viewBox={`0 0 ${view} ${view}`} width={size} height={size} focusable="false"
      role={decorative ? undefined : loading ? "progressbar" : "img"} aria-hidden={decorative || undefined} aria-label={decorative ? undefined : loading ? label : announcement} aria-busy={decorative ? undefined : loading} aria-valuemin={!decorative && loading && determinate ? 0 : undefined} aria-valuemax={!decorative && loading && determinate ? 100 : undefined} aria-valuenow={!decorative && loading && determinate ? Math.round(value * 100) : undefined}
    >
      <g ref={group}>
        {cells.map((cell, i) => <circle
          key={i}
          ref={el => { dots.current[i] = el; }}
          cx={(cell.x + .5) * PITCH}
          cy={(cell.y + .5) * PITCH}
          r={R_MIN}
          fillOpacity={FLOOR}
        />)}
      </g>
    </svg>
    {!decorative && <span className={styles.srOnly} role="status" aria-live="polite">{announcement}</span>}
  </span>;
}

