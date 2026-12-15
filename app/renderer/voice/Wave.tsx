// The microphone's level as a strip of bars that runs right to left, newest at the right, while Serra listens.
import { useEffect, useRef } from 'react';

const BARS = 32;
const GAP = 3;
const BAR = 2.5;

export const Wave = ({ level, width = 132, height = 28 }: { level: number; width?: number; height?: number }) => {
  const canvas = useRef<HTMLCanvasElement>(null);
  const latest = useRef(level);
  latest.current = level;

  useEffect(() => {
    const element = canvas.current;
    const context = element?.getContext('2d');
    if (!element || !context) return;
    const ratio = window.devicePixelRatio || 1;
    element.width = Math.round(width * ratio);
    element.height = Math.round(height * ratio);
    context.scale(ratio, ratio);
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const history: number[] = Array.from({ length: BARS }, () => 0);
    let smooth = 0;
    let last = performance.now();
    let carry = 0;
    let frame = 0;
    const gradient = context.createLinearGradient(0, 0, width, 0);
    gradient.addColorStop(0, 'rgba(61, 99, 255, 0)');
    gradient.addColorStop(0.35, 'rgba(61, 140, 255, 0.75)');
    gradient.addColorStop(1, 'rgba(102, 255, 214, 1)');

    const draw = (now: number): void => {
      const delta = now - last;
      last = now;
      smooth += (latest.current - smooth) * Math.min(1, delta / 60);
      carry += delta;
      // A new bar every 45 ms, so the strip moves at an even pace whatever the frame rate.
      while (carry >= 45) {
        carry -= 45;
        history.shift();
        // The helper's level is a decibel scale (speech sits around 0.7 to 0.95): spread the top of it over the bar's
        // height, and vary each bar a little so speech reads as speech, not a solid block.
        const shaped = Math.pow(Math.max(0, (smooth - 0.3) / 0.7), 1.8);
        history.push(Math.min(1, Math.max(0.04, shaped * (0.55 + Math.random() * 0.45))));
      }
      context.clearRect(0, 0, width, height);
      context.fillStyle = gradient;
      const step = BAR + GAP;
      const start = width - BARS * step + GAP;
      history.forEach((value, index) => {
        const tall = Math.max(BAR, value * (height - 2));
        const x = start + index * step;
        const y = (height - tall) / 2;
        context.beginPath();
        context.roundRect(x, y, BAR, tall, BAR / 2);
        context.fill();
      });
      if (!still) frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [width, height]);

  return <canvas ref={canvas} className="vp-wave" style={{ width, height }} aria-hidden="true" />;
};
