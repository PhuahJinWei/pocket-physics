// What shows around the tank apart from the controls panel: the loading screen (until the tank
// has filled and settled, when it goes by itself) and short messages near the bottom of the
// screen. The markup and styles are in index.html.

import { versionLabel } from './Updates';
import { onLanguageChange, t, type MessageKey } from './i18n';

const byId = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

/** How long a short message stays up, in seconds. */
const TOAST_SECONDS = 5;

export class Screens {
  private readonly loading = byId('loading');
  private readonly toastEl = byId('toast');
  private toastTimer = 0;
  private toastKey: MessageKey | null = null;

  /** @param touch A touch screen (phone or tablet), as opposed to a mouse: picks the wording everywhere. */
  constructor(touch: boolean) {
    document.body.classList.add(touch ? 'touch' : 'mouse');
    // Which build this is, on the loading screen and at the foot of the panel.
    const showVersion = (): void => {
      for (const el of document.querySelectorAll('.version')) el.textContent = versionLabel();
    };
    showVersion();
    onLanguageChange(showVersion);
    // (A message still up follows a change of language too: the one asking for a tap stays up
    // until the tap.)
    onLanguageChange(() => {
      if (!this.toastEl.hidden && this.toastKey) this.toastEl.textContent = t(this.toastKey);
    });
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
  toast(message: MessageKey, seconds = TOAST_SECONDS): void {
    this.toastKey = message;
    this.toastEl.textContent = t(message);
    this.toastEl.hidden = false;
    clearTimeout(this.toastTimer);
    if (seconds > 0) this.toastTimer = window.setTimeout(() => this.hideToast(), seconds * 1000);
  }

  hideToast(): void {
    clearTimeout(this.toastTimer);
    this.toastEl.hidden = true;
  }
}
