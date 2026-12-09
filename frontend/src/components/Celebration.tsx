/**
 * The success celebration (p9, owner 4-Dec-2026): after an important action the server confirmed,
 * a short congratulations popup (confetti, an animated check, what happened and which document)
 * for about 2.6 s, then it leaves by itself; a click on it or Escape sends it sooner.
 *
 * Which actions earn one is lib/celebrate.ts (celebrationFor), fed by lib/api.ts's write-success
 * observer: a 2xx answer only, never a failed or partly done write, never a draft or an edit.
 * It never takes focus, only its card takes the pointer, and it is announced politely. Under
 * prefers-reduced-motion it is calm: no confetti, one plain fade. The confetti is one canvas
 * drawn by requestAnimationFrame that stops by itself: React does not render per frame.
 */
import { useCallback, useEffect, useId, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { addWriteSuccessObserver } from '../lib/api';
import { celebrate, celebrationFor, subscribeCelebrations, type Celebration } from '../lib/celebrate';
import { useEscapeLayer } from './ui';
import './celebration.css';

/** On screen in all, its exit included. */
const SHOW_MS = 2600;
/** The exit (celebration.css: zx-celebrate-out, the calm fade is shorter). */
const EXIT_MS = 400;

interface Shown {
  id: number;
  celebration: Celebration;
  calm: boolean;
  leaving: boolean;
}

const prefersReducedMotion = (): boolean =>
  typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Mounted once (main.tsx). Shows each celebration, a new one replacing the one on screen. */
export function CelebrationHost() {
  const [shown, setShown] = useState<Shown | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    const stopListening = subscribeCelebrations((celebration) => {
      seq.current += 1;
      setShown({ id: seq.current, celebration, calm: prefersReducedMotion(), leaving: false });
    });
    // Every write the server accepted; celebrationFor keeps the few that earn a celebration.
    const stopObserving = addWriteSuccessObserver((write) => {
      const celebration = celebrationFor(write);
      if (celebration) celebrate(celebration);
    });
    return () => { stopListening(); stopObserving(); };
  }, []);

  // SHOW_MS on screen: it starts leaving EXIT_MS before the end, then it is gone.
  useEffect(() => {
    if (!shown) return undefined;
    const { id, leaving } = shown;
    const timer = window.setTimeout(
      () => setShown((s) => (s === null || s.id !== id ? s : leaving ? null : { ...s, leaving: true })),
      leaving ? EXIT_MS : SHOW_MS - EXIT_MS,
    );
    return () => window.clearTimeout(timer);
  }, [shown]);

  const dismiss = useCallback(() => setShown((s) => (s && !s.leaving ? { ...s, leaving: true } : s)), []);
  // Escape closes the top-most layer only (components/ui.tsx): this one while it shows.
  useEscapeLayer(shown !== null && !shown.leaving, dismiss);

  // The live region is always there, so a screen reader hears what is put in it.
  return createPortal(
    <div className="zx-celebrate" role="status" aria-live="polite" aria-atomic="true">
      {shown && <CelebrationScene key={shown.id} shown={shown} onDismiss={dismiss} />}
    </div>,
    document.body,
  );
}

function CelebrationScene({ shown, onDismiss }: { shown: Shown; onDismiss: () => void }) {
  const cardRef = useRef<HTMLDivElement>(null);
  // Unique on the page; useId's colons do not belong in url(#…).
  const gradient = `zx-celebrate-gradient-${useId().replace(/[^A-Za-z0-9_-]/g, '')}`;
  const { celebration, calm, leaving } = shown;
  return (
    <div className={`zx-celebrate-scene${calm ? ' zx-celebrate--calm' : ''}${leaving ? ' zx-celebrate--out' : ''}`}>
      <span className="zx-celebrate-glow" aria-hidden="true" />
      {!calm && <Confetti from={cardRef} />}
      <div ref={cardRef} className="zx-celebrate-card" onClick={onDismiss}>
        <svg className="zx-celebrate-check" viewBox="0 0 64 64" aria-hidden="true">
          <defs>
            <linearGradient id={gradient} x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor="#b8795a" />
              <stop offset="1" stopColor="#e11d64" />
            </linearGradient>
          </defs>
          <circle className="zx-celebrate-check-ripple" cx="32" cy="32" r="27" stroke={`url(#${gradient})`} />
          <circle className="zx-celebrate-check-disc" cx="32" cy="32" r="27" fill={`url(#${gradient})`} />
          <path className="zx-celebrate-check-mark" d="M20 33l8.5 8.5L45 24.5" pathLength={1} />
        </svg>
        <p className="zx-celebrate-title">{celebration.title}</p>
        {celebration.message && <p className="zx-celebrate-message">{celebration.message}</p>}
      </div>
    </div>
  );
}

/* ── Confetti: one canvas, one burst ──────────────────────────────────────────── */

const CONFETTI_COUNT = 120;
/** Every piece has faded by then, and the burst stops. */
const CONFETTI_MS = 2400;
/** Per frame at 60 fps: a fast burst that slows, then a slow drifting fall. */
const GRAVITY = 0.25;
const DRAG_X = 0.955;
const DRAG_Y = 0.94;
/** Ribbons and dots, weighted to the roses; sparks in gold, ivory and white. */
const PIECE_COLOURS = [
  '#e11d64', '#e11d64', '#be185d', '#be185d', '#f9a8c9', '#f9a8c9', '#881337',
  '#4a0d24', '#d4af37', '#d4af37', '#dcbdad', '#b8795a', '#fdf1e7', '#ffffff',
];
const SPARK_COLOURS = ['#d4af37', '#d4af37', '#ffffff', '#fdf1e7', '#dcbdad'];

const RIBBON = 0;
const DOT = 1;
const SPARK = 2;

interface Piece {
  kind: typeof RIBBON | typeof DOT | typeof SPARK;
  colour: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  /** Width, the dot's radius or the spark's reach; height for a ribbon. */
  w: number;
  h: number;
  rot: number;
  spin: number;
  /** A ribbon turning over (and a spark's twinkle). */
  flip: number;
  flipSpeed: number;
  sway: number;
  swaySpeed: number;
  swayAmp: number;
  /** ms after the start when it has faded out. */
  life: number;
}

const between = (a: number, b: number) => a + Math.random() * (b - a);
const pick = (list: readonly string[]) => list[Math.floor(Math.random() * list.length)]!;

/** From behind the card, level with its check. Offsets, not the box: they ignore the entrance transform. */
function Confetti({ from }: { from: RefObject<HTMLElement> }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const card = from.current;
    const origin = card
      ? { x: card.offsetLeft + card.offsetWidth / 2, y: card.offsetTop + Math.min(60, card.offsetHeight / 2) }
      : { x: canvas.clientWidth / 2, y: canvas.clientHeight * 0.45 };
    return burst(canvas, origin);
  }, [from]);
  return <canvas ref={canvasRef} className="zx-celebrate-confetti" aria-hidden="true" />;
}

/** Draws one burst on `canvas` until every piece has fallen or faded; returns the stop. */
function burst(canvas: HTMLCanvasElement, origin: { x: number; y: number }): () => void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return () => {};
  const width = canvas.clientWidth || window.innerWidth;
  const height = canvas.clientHeight || window.innerHeight;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  // A smaller screen, a smaller burst.
  const reach = Math.min(1.3, Math.max(0.7, Math.min(width, height) / 760));

  const pieces: Piece[] = Array.from({ length: CONFETTI_COUNT }, () => {
    const kind = Math.random() < 0.58 ? RIBBON : Math.random() < 0.6 ? DOT : SPARK;
    const angle = -Math.PI / 2 + between(-0.8, 0.8) * Math.PI; // mostly up and out, a few down
    const speed = between(9, 24) * reach;
    return {
      kind,
      colour: pick(kind === SPARK ? SPARK_COLOURS : PIECE_COLOURS),
      x: origin.x + between(-24, 24),
      y: origin.y + between(-10, 10),
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      w: kind === RIBBON ? between(5, 8) : kind === DOT ? between(2, 3.6) : between(4, 7),
      h: kind === RIBBON ? between(9, 14) : 0,
      rot: between(0, Math.PI * 2),
      spin: between(-0.18, 0.18),
      flip: between(0, Math.PI * 2),
      flipSpeed: between(0.08, 0.22),
      sway: between(0, Math.PI * 2),
      swaySpeed: between(0.04, 0.11),
      swayAmp: between(0.3, 1.1),
      life: between(1500, CONFETTI_MS),
    };
  });

  const start = performance.now();
  let last = start;
  let frame = 0;
  const draw = (now: number) => {
    // Frames passed at 60 fps; after a stall (a hidden tab) pieces move at most 3 frames.
    const k = Math.min(Math.max((now - last) / 16.667, 0), 3);
    last = now;
    const t = now - start;
    const dragX = DRAG_X ** k;
    const dragY = DRAG_Y ** k;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    let live = 0;
    for (const p of pieces) {
      if (t >= p.life) continue;
      p.vx *= dragX;
      p.vy = p.vy * dragY + GRAVITY * k;
      p.sway += p.swaySpeed * k;
      p.x += (p.vx + Math.sin(p.sway) * p.swayAmp) * k;
      p.y += p.vy * k;
      if (p.y > height + 30) continue;
      live += 1;
      p.rot += p.spin * k;
      p.flip += p.flipSpeed * k;
      const fade = t > p.life * 0.7 ? (p.life - t) / (p.life * 0.3) : 1;
      const cos = Math.cos(p.rot);
      const sin = Math.sin(p.rot);
      ctx.fillStyle = p.colour;
      if (p.kind === RIBBON) {
        const tilt = Math.cos(p.flip);
        ctx.globalAlpha = fade * (0.6 + 0.4 * Math.abs(tilt));
        ctx.setTransform(dpr * cos, dpr * sin, -dpr * sin * tilt, dpr * cos * tilt, dpr * p.x, dpr * p.y);
        ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      } else if (p.kind === DOT) {
        ctx.globalAlpha = fade;
        ctx.setTransform(dpr, 0, 0, dpr, dpr * p.x, dpr * p.y);
        ctx.beginPath();
        ctx.arc(0, 0, p.w, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.globalAlpha = fade * (0.55 + 0.45 * Math.abs(Math.sin(p.flip)));
        ctx.setTransform(dpr * cos, dpr * sin, -dpr * sin, dpr * cos, dpr * p.x, dpr * p.y);
        const s = p.w;
        ctx.beginPath();
        ctx.moveTo(0, -s);
        ctx.quadraticCurveTo(0, 0, s, 0);
        ctx.quadraticCurveTo(0, 0, 0, s);
        ctx.quadraticCurveTo(0, 0, -s, 0);
        ctx.quadraticCurveTo(0, 0, 0, -s);
        ctx.fill();
      }
    }
    if (live > 0 && t < CONFETTI_MS) {
      frame = requestAnimationFrame(draw);
    } else {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      frame = 0;
    }
  };
  frame = requestAnimationFrame(draw);
  return () => cancelAnimationFrame(frame);
}
