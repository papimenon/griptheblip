/** Spots wall bounces from successive blip positions: a velocity component flips sign while the blip is at a wall. */
export class BounceDetector {
  private prev: { x: number; y: number } | null = null;
  private vx = 0;
  private vy = 0;

  /** Feed each new blip position; returns true when it just bounced off a wall. */
  update(x: number, y: number, arena: { width: number; height: number }, r: number): boolean {
    const p = this.prev;
    this.prev = { x, y };
    if (!p) return false;
    const vx = x - p.x;
    const vy = y - p.y;
    const near = r * 4;
    const hitX = this.vx * vx < 0 && (Math.min(x, p.x) < near || Math.max(x, p.x) > arena.width - near);
    const hitY = this.vy * vy < 0 && (Math.min(y, p.y) < near || Math.max(y, p.y) > arena.height - near);
    if (vx !== 0) this.vx = vx;
    if (vy !== 0) this.vy = vy;
    return hitX || hitY;
  }

  reset(): void {
    this.prev = null;
    this.vx = 0;
    this.vy = 0;
  }
}
