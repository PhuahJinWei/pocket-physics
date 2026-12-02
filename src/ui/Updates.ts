// Which build this is, and keeping an open copy of the tank on the newest one.
//
// Phones hold on to pages: Safari can show the copy it already has, and GitHub Pages lets
// browsers keep files for ten minutes. So each time the page is opened (and when it comes back
// after being put away) it fetches version.json, past every cache, and compares it with the
// build it is running. If the site has a newer build, the page loads again from a fresh
// address, which no cache has seen. It does that once per new build: if the fresh load still
// brings up the old copy, it says so instead of loading again and again.
//
// version.json is written by vite.config.ts at build time, from the same values stamped in here.

/** This build. */
export const BUILD = { version: __APP_VERSION__, built: __APP_BUILT__, commit: __APP_COMMIT__ };

/** The address parameter a reload for a new build adds (and the page then removes again). */
const FRESH_PARAM = 'fresh';
/** Remembers, for this tab, which new build a reload was already tried for. */
const TRIED_KEY = 'pocket-tank:reloaded-for';
/** Put away for longer than this, the page checks again when it comes back. */
const RECHECK_AFTER_MS = 60_000;

/** The build this page was reloaded for, if it was (read from the address before it is cleaned). */
let arrivedFor: string | null = null;

/** "v0.2.0 · updated 2 Dec 2026, 14:05", in the reader's own date format and time zone. */
export function versionLabel(): string {
  const built = new Date(BUILD.built);
  const date = built.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const time = built.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return `v${BUILD.version} · updated ${date}, ${time}`;
}

/**
 * Checks for a newer build now, and again whenever the page comes back after a while away.
 * Only in the built site: the dev server always serves the newest code anyway.
 */
export function watchForUpdates(): void {
  dropFreshParam();
  if (import.meta.env.DEV) return;

  void check();
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) hiddenAt = Date.now();
    else if (hiddenAt && Date.now() - hiddenAt > RECHECK_AFTER_MS) void check();
  });
}

interface BuildInfo {
  version: string;
  built: string;
  commit: string;
}

async function check(): Promise<void> {
  let latest: BuildInfo;
  try {
    // (The unique address gets past the CDN; no-store gets past the browser.)
    const response = await fetch(`./version.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!response.ok) return;
    latest = (await response.json()) as BuildInfo;
  } catch {
    return; // offline, or the file is missing: carry on with what is here
  }
  if (typeof latest.built !== 'string') return;

  if (latest.built === BUILD.built) {
    remember(null);
    return;
  }
  // Only ever forward: a lagging server copy of version.json must not send a newer page back.
  if (!(Date.parse(latest.built) > Date.parse(BUILD.built))) return;

  const id = `${latest.version}-${latest.commit}`;
  if (remembered() === latest.built || arrivedFor === id) {
    note(`Version ${latest.version} is out, but this browser keeps showing an older copy. Close the tab and open the tank again.`);
    return;
  }
  remember(latest.built);
  const url = new URL(location.href);
  url.searchParams.set(FRESH_PARAM, id);
  location.replace(url.href);
}

/** Takes the reload's parameter back out of the address, so a bookmark or share stays clean. */
function dropFreshParam(): void {
  const url = new URL(location.href);
  arrivedFor = url.searchParams.get(FRESH_PARAM);
  if (arrivedFor === null) return;
  url.searchParams.delete(FRESH_PARAM);
  history.replaceState(history.state, '', url.href);
}

function remembered(): string | null {
  try {
    return sessionStorage.getItem(TRIED_KEY);
  } catch {
    return null;
  }
}

function remember(built: string | null): void {
  try {
    if (built === null) sessionStorage.removeItem(TRIED_KEY);
    else sessionStorage.setItem(TRIED_KEY, built);
  } catch {
    // (Storage turned off: the address parameter alone then stops a second reload.)
  }
}

/** A message in the short-message spot, kept up until the next one. */
function note(message: string): void {
  const toast = document.getElementById('toast');
  if (!toast) return;
  toast.textContent = message;
  toast.hidden = false;
}
