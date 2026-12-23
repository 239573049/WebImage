"use client";

import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { CSSProperties } from "react";
import { useInView, useReducedMotion } from "motion/react";
import styles from "./dot-matrix-loader.module.css";
import { DotMatrixLoaderV1 } from "./dot-matrix-loader-v1";

export type DotMatrixLoaderVariant = "wave" | "spiral" | "rain" | "ripple" | "snake" | "scan" | "bars" | "spin";
export type DotMatrixLoaderState = "loading" | "success" | "error";

export interface DotMatrixLoaderProps {
  /** Pattern the dots play while loading, and the order they fill in once progress arrives. */
  variant?: DotMatrixLoaderVariant;
  /** "success" resolves the grid into a check drawn in dots, "error" into a cross. "loading" plays the pattern again. */
  state?: DotMatrixLoaderState;
  /** Progress from 0 to 1. Leave undefined while the amount of work is unknown; the pattern hands off into a fill as soon as a number arrives. */
  progress?: number;
  /** Rendered width and height in px. The grid is 5 by 5 dots (7 by 7 on Arc v1). */
  size?: number;
  /** Any CSS color for the dots while loading. Defaults to the accent. Success and error use --success and --danger. */
  accent?: string;
  /** Accessible name while loading. */
  label?: string;
  /** Announced when the state becomes success. */
  successLabel?: string;
  /** Announced when the state becomes error. */
  errorLabel?: string;
  /** Hides the loader from assistive technology, for loaders inside a control that already announces its state. */
  decorative?: boolean;
  className?: string;
  style?: CSSProperties;
}

const N = 5;
const COUNT = N * N;
const PITCH = 10;
/* Every dot keeps one size, like the onboarding matrix: light comes from opacity alone, so the grid always reads as a clean lattice. */
const R = 3.1;
const FLOOR = .14;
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
/** The plus through the center, and the two diagonals: the two frames the spin pattern turns between. */
const onPlus = (i: number) => cells[i].x === C || cells[i].y === C;
const onDiagonal = (i: number) => cells[i].x === cells[i].y || cells[i].x + cells[i].y === N - 1;

const RANKS: Record<DotMatrixLoaderVariant, number[]> = {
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
  // Columns filling bottom up, left to right, like levels settling.
  bars: ranksFrom(i => cells[i].x * N + (N - 1 - cells[i].y)),
  // The center, then the plus, then the diagonals, then the rest, each outward.
  spin: ranksFrom(i => (cells[i].rho === 0 ? 0 : onPlus(i) ? 1 : onDiagonal(i) ? 2 : 3) * 10 + cells[i].rho),
};

/** Indeterminate brightness of one dot at time t, from 0 to 1. Each loop runs about 1.4 to 1.8s: calm, never busy. */
function pattern(variant: DotMatrixLoaderVariant, i: number, t: number): number {
  const { x, y, rho, theta } = cells[i];
  switch (variant) {
    case "wave": {
      // One soft diagonal band crossing the grid, then a short beat before the next.
      const s = (Math.sin(t * 4.2 - (x + y) * .62) + 1) / 2;
      return Math.pow(s, 3.2);
    }
    case "spiral": {
      // One arm turning round the center, tightening toward the middle.
      const s = (Math.cos(theta - rho * 1.1 - t * 4) + 1) / 2;
      return rho === 0 ? .5 + .3 * Math.sin(t * 4) : Math.pow(s, 4);
    }
    case "rain": {
      const speed = 4 + hash(x + 1) * 2.5, tail = 2.5, gap = 1.5 + hash(x + 9) * 4;
      const head = mod(t * speed + hash(x + 21) * 20, N + tail + gap) - 1;
      const d = head - y;
      if (d < -.5 || d > tail) return 0;
      return d < 0 ? 1 + d * 2 : Math.pow(1 - d / tail, 1.4);
    }
    case "ripple": {
      // A ring leaves the center and thins out as it reaches the corners; the next follows half a beat later.
      let v = 0;
      const span = 3.4;
      for (let k = 0; k < 2; k++) {
        const front = mod(t * 2.2 - k * span / 2, span) - .3;
        v = Math.max(v, Math.exp(-((rho - front) ** 2) / .3) * (1 - clamp01(front / span) * .7));
      }
      return v;
    }
    case "snake": {
      // A comet laps the outer ring clockwise while a shorter one laps the inner ring the other way; the center breathes.
      const [k, j] = ringOf[i];
      const ring = rings[k];
      if (ring.length === 1) return .25 + .3 * (Math.sin(t * 3.6) + 1) / 2;
      const length = k === 0 ? 5 : 3, dir = k % 2 ? -1 : 1;
      const head = mod(dir * t * ring.length / 1.6, ring.length);
      const d = mod(dir * (head - j), ring.length);
      return d < length ? Math.pow(1 - d / length, 1.2) : 0;
    }
    case "scan": {
      // A level line sweeping up and down, eased at the ends; the afterglow is added by the loop.
      const line = C + (C + .4) * Math.sin(t * 2.6);
      return Math.pow(clamp01(1 - Math.abs(y - line) / .9), 1.4);
    }
    case "bars": {
      // An equalizer: each column rises and falls at its own steady rate, with a soft top edge.
      const level = 1.2 + 3.6 * (Math.sin(t * (3 + hash(x + 3) * 2.2) + hash(x + 17) * 6.3) + 1) / 2;
      return smooth(level - (N - 1 - y));
    }
    case "spin": {
      // The plus and the cross trade places, so the mark seems to turn an eighth at a time; the center holds.
      if (rho === 0) return 1;
      const s = (Math.sin(t * 4.4) + 1) / 2, turn = s * s * (3 - 2 * s);
      const plus = onPlus(i) ? 1 - turn : 0, cross = onDiagonal(i) ? turn : 0;
      return Math.max(plus, cross) * (rho > 1.5 ? .7 : 1);
    }
  }
}

const mask = (rows: string[]) => rows.join("").split("").map(c => c === "#");
const CHECK = mask([".....", "....#", "...#.", "#.#..", ".#..."]);
const CROSS = mask(["#...#", ".#.#.", "..#..", ".#.#.", "#...#"]);

/** Springs a value toward a target with semi implicit Euler, in two substeps so a long frame stays stable. */
function spring(x: number, v: number, target: number, dt: number, omega: number, zeta: number): [number, number] {
  const h = dt / 2;
  for (let s = 0; s < 2; s++) {
    v += (-omega * omega * (x - target) - 2 * zeta * omega * v) * h;
    x += v * h;
  }
  return [x, v];
}

/** The v2 loader: a 5 by 5 matrix of even dots, lit by opacity alone. */
function DotMatrixLoaderV2({
  variant = "wave",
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
  const root = useRef<HTMLSpanElement>(null);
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
    glow: new Float32Array(COUNT),
    lastState: null as DotMatrixLoaderState | null, written: new Float32Array(COUNT).fill(-1),
  });

  // Retarget all dots together, keeping their current intensity and velocity.
  useEffect(() => {
    const s = sim.current;
    if (s.lastState === state) return;
    const first = s.lastState === null;
    s.lastState = state;
    const glyph = state === "success" ? CHECK : state === "error" ? CROSS : null;
    for (let i = 0; i < COUNT; i++) {
      s.wTarget[i] = glyph ? 1 : 0;
      s.gTarget[i] = glyph?.[i] ? 1 : 0;
      if (first || reduced) { s.w[i] = s.wTarget[i]; s.g[i] = s.gTarget[i]; s.wv[i] = s.gv[i] = 0; }
    }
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
      if (!rm) s.t += dt;
      const loading = st === "loading";

      if (rm) { s.d = det ? 1 : 0; s.p = target; s.dv = s.pv = 0; }
      [s.d, s.dv] = spring(s.d, s.dv, det ? 1 : 0, dt, rm ? 30 : 9, 1);
      [s.p, s.pv] = spring(s.p, s.pv, det ? target : s.p, dt, rm ? 30 : 11, 1);

      const ranks = RANKS[v];
      const fillFront = s.p * COUNT;
      const decay = Math.exp(-dt * 4.2);
      let busy = (loading && !rm) || Math.abs(s.d - (det ? 1 : 0)) > .002 || Math.abs(s.p - target) > .002 && det;

      for (let i = 0; i < COUNT; i++) {
        [s.w[i], s.wv[i]] = spring(s.w[i], s.wv[i], s.wTarget[i], dt, 32, 1);
        [s.g[i], s.gv[i]] = spring(s.g[i], s.gv[i], s.gTarget[i], dt, 32, 1);
        if (Math.abs(s.w[i] - s.wTarget[i]) > .002 || Math.abs(s.wv[i]) > .01 || Math.abs(s.g[i] - s.gTarget[i]) > .002 || Math.abs(s.gv[i]) > .01) busy = true;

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
          lit = ind + (detLit - ind) * s.d;
        }
        lit += (s.g[i] - lit) * s.w[i];

        const o = Math.round((FLOOR + (1 - FLOOR) * clamp01(lit)) * 1000) / 1000;
        const el = dots.current[i];
        if (el && s.written[i] !== o) { el.setAttribute("fill-opacity", String(o)); s.written[i] = o; }
      }

      if (busy) frame = requestAnimationFrame(tick);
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
      <g>
        {cells.map((cell, i) => <circle
          key={i}
          ref={el => { dots.current[i] = el; }}
          cx={(cell.x + .5) * PITCH}
          cy={(cell.y + .5) * PITCH}
          r={R}
          fillOpacity={FLOOR}
        />)}
      </g>
    </svg>
    {!decorative && <span className={styles.srOnly} role="status" aria-live="polite">{announcement}</span>}
  </span>;
}

const watchArcVersion = (onChange: () => void) => {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-arc-version"] });
  return () => observer.disconnect();
};
const useArcV2 = () => useSyncExternalStore(watchArcVersion, () => document.documentElement.dataset.arcVersion !== "1", () => false);

/**
 * A dot matrix loader: an indeterminate pattern that hands off into a determinate fill when progress arrives, then resolves
 * into a check or a cross drawn in dots. Arc v2 draws a 5 by 5 matrix; v1 keeps its original 7 by 7 one.
 */
export function DotMatrixLoader(props: DotMatrixLoaderProps) {
  return useArcV2() ? <DotMatrixLoaderV2 {...props} /> : <DotMatrixLoaderV1 {...props} />;
}

export default DotMatrixLoader;
