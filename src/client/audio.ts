/** Soft rising tone while the grip ring fills, plus a short fanfare on a win. */
export class Sound {
  private ctx: AudioContext | null = null;
  private osc: OscillatorNode | null = null;
  private gain: GainNode | null = null;

  /** Must be called from a user gesture at least once. */
  unlock(): void {
    try {
      if (!this.ctx) {
        const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        this.ctx = new Ctor();
      }
      if (this.ctx.state !== 'running') void this.ctx.resume().catch(() => {});
    } catch {
      this.ctx = null;
    }
  }

  setRing(ring: number): void {
    const ctx = this.ctx;
    if (!ctx) return;
    if (!this.osc) {
      this.osc = ctx.createOscillator();
      this.gain = ctx.createGain();
      this.osc.type = 'sine';
      this.gain.gain.value = 0;
      this.osc.connect(this.gain).connect(ctx.destination);
      this.osc.start();
    }
    const t = ctx.currentTime;
    const f = 220 * Math.pow(2, Math.min(1, ring) * 1.5);
    this.osc.frequency.setTargetAtTime(f, t, 0.05);
    this.gain?.gain.setTargetAtTime(ring > 0.002 ? 0.05 + 0.05 * ring : 0, t, 0.06);
  }

  /** Short percussive blip on a wall bounce; `pitch` (0..1) varies the note a little. Silent if audio is unavailable. */
  bounce(pitch = 0.5, delaySec = 0): void {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return;
    try {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      const t0 = ctx.currentTime + delaySec;
      o.type = 'sine';
      o.frequency.setValueAtTime(520 + 260 * pitch, t0);
      o.frequency.exponentialRampToValueAtTime(300 + 100 * pitch, t0 + 0.09);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(0.12, t0 + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.1);
      o.connect(g).connect(ctx.destination);
      o.start(t0);
      o.stop(t0 + 0.12);
    } catch {
      /* audio is optional */
    }
  }

  fanfare(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    this.setRing(0);
    const notes = [523.25, 659.25, 783.99, 1046.5, 783.99, 1046.5];
    notes.forEach((f, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'triangle';
      o.frequency.value = f;
      const t0 = ctx.currentTime + i * 0.13;
      g.gain.setValueAtTime(0, t0);
      g.gain.linearRampToValueAtTime(0.16, t0 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.001, t0 + (i === notes.length - 1 ? 0.9 : 0.16));
      o.connect(g).connect(ctx.destination);
      o.start(t0);
      o.stop(t0 + 1);
    });
  }
}
