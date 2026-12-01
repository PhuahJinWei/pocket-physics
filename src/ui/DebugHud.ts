// On-screen diagnostics. iPhone Safari's developer tools need a Mac, so anything we
// would normally read from the console has to be visible on the page itself.

export class DebugHud {
  private readonly statsEl: HTMLPreElement;
  private readonly errorEl: HTMLPreElement;
  private readonly lines = new Map<string, string>();
  private readonly errors: string[] = [];

  private frames = 0;
  private windowStart = performance.now();
  private worstFrame = 0;

  constructor(parent: HTMLElement) {
    this.statsEl = document.createElement('pre');
    this.statsEl.className = 'hud';
    // The readout is for development and for diagnosing a phone: add `?dev=1` to the address
    // (or `?hud=1` for the readout alone).
    const query = new URLSearchParams(location.search);
    this.statsEl.hidden = query.get('hud') !== '1' && query.get('dev') !== '1';
    this.errorEl = document.createElement('pre');
    this.errorEl.className = 'hud hud-error';
    this.errorEl.hidden = true;
    parent.append(this.statsEl, this.errorEl);

    window.addEventListener('error', (event) => this.error(event.message || String(event.error)));
    window.addEventListener('unhandledrejection', (event) => this.error(describe(event.reason)));
  }

  /** Set or replace one labelled line. */
  set(label: string, value: string): void {
    this.lines.set(label, value);
  }

  /** Show an error permanently (the last few are kept). */
  error(message: string): void {
    if (this.errors[this.errors.length - 1] === message) return;
    this.errors.push(message);
    if (this.errors.length > 4) this.errors.shift();
    this.errorEl.hidden = false;
    this.errorEl.textContent = this.errors.join('\n\n');
  }

  /** Show a message that is not a fault (it goes away after a few seconds). */
  notice(message: string): void {
    this.errorEl.hidden = false;
    this.errorEl.textContent = message;
    setTimeout(() => {
      if (this.errorEl.textContent === message) this.errorEl.hidden = this.errors.length === 0;
      if (this.errors.length > 0) this.errorEl.textContent = this.errors.join('\n\n');
    }, 5000);
  }

  /** Call once per rendered frame. */
  frame(frameSeconds: number): void {
    this.frames++;
    this.worstFrame = Math.max(this.worstFrame, frameSeconds);

    const now = performance.now();
    const elapsed = now - this.windowStart;
    if (elapsed < 500) return;

    const fps = (this.frames * 1000) / elapsed;
    this.set('fps', `${fps.toFixed(0)}  (worst frame ${(this.worstFrame * 1000).toFixed(0)} ms)`);
    this.frames = 0;
    this.worstFrame = 0;
    this.windowStart = now;
    this.draw();
  }

  private draw(): void {
    let text = '';
    for (const [label, value] of this.lines) text += `${label.padEnd(9)}${value}\n`;
    this.statsEl.textContent = text;
  }
}

function describe(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  return String(reason);
}
