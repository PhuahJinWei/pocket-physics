// What shows around the tank apart from the controls panel: the loading screen (until the tank
// has filled and settled, when it goes by itself) and short messages near the bottom of the
// screen. The markup and styles are in index.html.

import { versionLabel } from './Updates';

const byId = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

/** How long a short message stays up, in seconds. */
const TOAST_SECONDS = 5;

export class Screens {
  private readonly loading = byId('loading');
  private readonly toastEl = byId('toast');
  private toastTimer = 0;

  /** @param touch A touch screen (phone or tablet), as opposed to a mouse: picks the wording everywhere. */
  constructor(touch: boolean) {
    document.body.classList.add(touch ? 'touch' : 'mouse');
    // Which build this is, on the loading screen and at the foot of the panel.
    for (const el of document.querySelectorAll('.version')) el.textContent = versionLabel();
  }

  /** True until the tank has loaded and settled. */
  get loadingShown(): boolean {
    return !this.loading.classList.contains('gone');
  }

  /** The tank is ready: fade the loading screen out. */
  hideLoading(): void {
    this.loading.classList.add('gone');
    setTimeout(() => {
      this.loading.hidden = true;
    }, 600);
  }

  /**
   * A short message near the bottom of the screen.
   * @param seconds How long it stays up; 0 keeps it until hideToast or the next message.
   */
  toast(message: string, seconds = TOAST_SECONDS): void {
    this.toastEl.textContent = message;
    this.toastEl.hidden = false;
    clearTimeout(this.toastTimer);
    if (seconds > 0) this.toastTimer = window.setTimeout(() => this.hideToast(), seconds * 1000);
  }

  hideToast(): void {
    clearTimeout(this.toastTimer);
    this.toastEl.hidden = true;
  }
}
