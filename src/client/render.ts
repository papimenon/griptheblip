export interface DrawState {
  arena: { width: number; height: number };
  square: { x: number; y: number; size: number };
  dot: { x: number; y: number; r: number };
  /** ring fill 0..1 (already smoothed by the caller) */
  ring: number;
}

const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#fff';

export function drawArena(canvas: HTMLCanvasElement, s: DrawState): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const k = canvas.width / s.arena.width;
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  // faint grid for depth
  ctx.strokeStyle = 'rgba(255,255,255,0.035)';
  ctx.lineWidth = 1;
  for (let i = 10; i < s.arena.width; i += 10) {
    ctx.beginPath();
    ctx.moveTo(i * k, 0);
    ctx.lineTo(i * k, canvas.height);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, i * k);
    ctx.lineTo(canvas.width, i * k);
    ctx.stroke();
  }

  // outlined square
  const half = s.square.size / 2;
  ctx.strokeStyle = css('--text');
  ctx.lineWidth = 3;
  ctx.lineJoin = 'round';
  ctx.strokeRect((s.square.x - half) * k, (s.square.y - half) * k, s.square.size * k, s.square.size * k);

  // ring around the square: fills while gripped
  const ringR = (half * Math.SQRT2 + 2.2) * k;
  ctx.lineWidth = 7;
  ctx.strokeStyle = 'rgba(255,255,255,0.08)';
  ctx.beginPath();
  ctx.arc(s.square.x * k, s.square.y * k, ringR, 0, Math.PI * 2);
  ctx.stroke();
  if (s.ring > 0.002) {
    ctx.strokeStyle = css('--glow');
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(s.square.x * k, s.square.y * k, ringR, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.min(1, s.ring));
    ctx.stroke();
    ctx.lineCap = 'butt';
  }

  // blip, with a soft halo so it reads against the grid. It pulses gently while moving; inside the square it
  // pulses faster and shifts to a slightly darker shade. Purely visual: the real radius is unchanged.
  const inside = Math.abs(s.dot.x - s.square.x) <= half && Math.abs(s.dot.y - s.square.y) <= half;
  const { phase, mix } = pulse.update(inside);
  const scale = 1 + (0.07 + 0.05 * mix) * Math.sin(phase);
  const blip = mixColor(css('--blip'), 0.78, mix);
  ctx.save();
  ctx.shadowColor = blip;
  ctx.shadowBlur = 14 + 4 * Math.sin(phase);
  ctx.fillStyle = blip;
  ctx.beginPath();
  ctx.arc(s.dot.x * k, s.dot.y * k, s.dot.r * k * scale, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/** Pulse state: the phase advances faster inside the square, and the colour mix eases in and out. */
class BlipPulse {
  phase = 0;
  mix = 0;
  private last = performance.now();
  update(inside: boolean): { phase: number; mix: number } {
    const now = performance.now();
    const dt = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    const hz = inside ? 3.6 : 1.2;
    this.phase = (this.phase + dt * hz * Math.PI * 2) % (Math.PI * 2);
    const target = inside ? 1 : 0;
    this.mix += (target - this.mix) * Math.min(1, dt * 10);
    return { phase: this.phase, mix: this.mix };
  }
}
const pulse = new BlipPulse();

/** Scales a #rrggbb colour's brightness by `factor` (<1 darkens), blended in by `amount` 0..1. */
function mixColor(hex: string, factor: number, amount: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const n = parseInt(m[1] as string, 16);
  const f = 1 + (factor - 1) * amount;
  const ch = (v: number) => Math.round(Math.min(255, v * f));
  return `rgb(${ch((n >> 16) & 255)},${ch((n >> 8) & 255)},${ch(n & 255)})`;
}

/** Smooths the ring: rises with the server value, empties visibly after a miss. */
export class RingSmoother {
  value = 0;
  private last = performance.now();
  update(target: number): number {
    const now = performance.now();
    const dt = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    if (target >= this.value) this.value = Math.min(target, this.value + dt * 3);
    else this.value = Math.max(target, this.value - dt * 2.2);
    return this.value;
  }
}
