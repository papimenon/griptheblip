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
  ctx.strokeStyle = 'rgba(255,255,255,0.04)';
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

  // blip
  ctx.fillStyle = css('--blip');
  ctx.beginPath();
  ctx.arc(s.dot.x * k, s.dot.y * k, s.dot.r * k, 0, Math.PI * 2);
  ctx.fill();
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
