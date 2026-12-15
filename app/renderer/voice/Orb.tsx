// The bubble's voice element: a small glass sphere with light moving inside it. It swells with the microphone's level
// while listening, swirls while Serra thinks, beats with each spoken word, and turns amber when something needs you.
// Drawn on a canvas each frame; with Reduce Motion it is drawn still.
import { useEffect, useRef } from 'react';
import type { Mood } from './pill.logic.ts';

type Rgb = [number, number, number];

const PALETTES: Record<Mood, { colors: [string, string, string]; speed: number; glow: number }> = {
  rest: { colors: ['#6f86c7', '#4a3f8f', '#5fb6d6'], speed: 0.35, glow: 0.16 },
  listen: { colors: ['#36dcff', '#3d63ff', '#66ffc2'], speed: 1.1, glow: 0.42 },
  think: { colors: ['#8f7bff', '#36b0ff', '#e07bff'], speed: 2.4, glow: 0.34 },
  speak: { colors: ['#ff8257', '#ff4f9d', '#9f7bff'], speed: 1.3, glow: 0.4 },
  attention: { colors: ['#ffb240', '#ff7433', '#ffe08f'], speed: 0.9, glow: 0.4 },
  error: { colors: ['#ff5c6c', '#b5344b', '#ffa0aa'], speed: 0.5, glow: 0.3 },
};

const rgb = (hex: string): Rgb => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
const css = ([r, g, b]: Rgb, alpha: number): string => `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${alpha})`;
const mix = (from: Rgb, to: Rgb, amount: number): Rgb => [from[0] + (to[0] - from[0]) * amount, from[1] + (to[1] - from[1]) * amount, from[2] + (to[2] - from[2]) * amount];

const reducedMotion = (): boolean => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export const Orb = ({ mood, level, beat, size = 40 }: { mood: Mood; level: number; beat: number; size?: number }) => {
  const canvas = useRef<HTMLCanvasElement>(null);
  const target = useRef({ mood, level, beat });
  target.current = { mood, level, beat };
  // Reduce Motion: one still frame per mood, the same light each time, so the orb changes colour and nothing moves.
  const redraw = reducedMotion() ? mood : '';

  useEffect(() => {
    const element = canvas.current;
    const context = element?.getContext('2d');
    if (!element || !context) return;
    // Room around the sphere for its glow.
    const box = size * 1.6;
    const ratio = window.devicePixelRatio || 1;
    element.width = Math.round(box * ratio);
    element.height = Math.round(box * ratio);
    context.scale(ratio, ratio);

    const still = reducedMotion();
    let colors = PALETTES[target.current.mood].colors.map(rgb);
    let speed = PALETTES[target.current.mood].speed;
    let glow = PALETTES[target.current.mood].glow;
    let swell = 0;
    let lastBeat = target.current.beat;
    let bump = 0;
    let time = still ? 1.2 : Math.random() * 100;
    let last = performance.now();
    let frame = 0;

    const draw = (now: number): void => {
      const delta = Math.min(0.05, (now - last) / 1000);
      last = now;
      const { mood: current, level: heard, beat: words } = target.current;
      const palette = PALETTES[current];
      const ease = still ? 1 : Math.min(1, delta * 6);
      colors = colors.map((color, index) => mix(color, rgb(palette.colors[index] ?? '#ffffff'), ease));
      speed += (palette.speed - speed) * ease;
      glow += (palette.glow - glow) * ease;
      if (words !== lastBeat) { lastBeat = words; bump = 1; }
      bump *= Math.pow(0.02, delta);
      const wanted = current === 'listen' ? Math.min(1, heard * 1.4)
        : current === 'speak' ? 0.25 + bump * 0.55 + Math.sin(time * 7) * 0.05
          : current === 'think' ? 0.18 + Math.sin(time * 3) * 0.08
            : 0.05 + Math.sin(time * 1.4) * 0.04;
      swell += (wanted - swell) * (still ? 1 : Math.min(1, delta * 14));
      time += delta * speed;

      const center = box / 2;
      const radius = (size / 2) * (0.92 + swell * 0.16);
      context.clearRect(0, 0, box, box);

      // The glow behind the sphere.
      const halo = context.createRadialGradient(center, center, radius * 0.6, center, center, box / 2);
      halo.addColorStop(0, css(colors[0] ?? [255, 255, 255], glow * (0.55 + swell * 0.9)));
      halo.addColorStop(1, css(colors[1] ?? [255, 255, 255], 0));
      context.fillStyle = halo;
      context.fillRect(0, 0, box, box);

      context.save();
      context.beginPath();
      context.arc(center, center, radius, 0, Math.PI * 2);
      context.clip();
      // Deep glass.
      const base = context.createRadialGradient(center, center - radius * 0.3, radius * 0.1, center, center, radius);
      base.addColorStop(0, '#1d1f2a');
      base.addColorStop(1, '#07080c');
      context.fillStyle = base;
      context.fillRect(0, 0, box, box);
      // Light moving inside it.
      context.globalCompositeOperation = 'lighter';
      colors.forEach((color, index) => {
        const angle = time * (0.8 + index * 0.37) + index * 2.1;
        const reach = radius * (0.38 + 0.12 * Math.sin(time * 0.7 + index));
        const x = center + Math.cos(angle) * reach;
        const y = center + Math.sin(angle * 1.13) * reach;
        const blob = context.createRadialGradient(x, y, 0, x, y, radius * (0.95 + swell * 0.3));
        blob.addColorStop(0, css(color, 0.95));
        blob.addColorStop(0.55, css(color, 0.32));
        blob.addColorStop(1, css(color, 0));
        context.fillStyle = blob;
        context.fillRect(0, 0, box, box);
      });
      context.globalCompositeOperation = 'source-over';
      // A highlight up and to the left, and a rim of light at the edge.
      const shine = context.createRadialGradient(center - radius * 0.35, center - radius * 0.45, 0, center - radius * 0.35, center - radius * 0.45, radius * 0.7);
      shine.addColorStop(0, 'rgba(255, 255, 255, 0.55)');
      shine.addColorStop(1, 'rgba(255, 255, 255, 0)');
      context.fillStyle = shine;
      context.fillRect(0, 0, box, box);
      context.restore();
      context.beginPath();
      context.arc(center, center, radius - 0.5, 0, Math.PI * 2);
      context.strokeStyle = 'rgba(255, 255, 255, 0.18)';
      context.lineWidth = 1;
      context.stroke();

      if (!still) frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
    // Reduce Motion draws once per change; otherwise the loop reads the latest values itself.
  }, [size, redraw]);

  const box = size * 1.6;
  return <canvas ref={canvas} className="vp-orb" style={{ width: box, height: box, margin: -(box - size) / 2 }} aria-hidden="true" />;
};
