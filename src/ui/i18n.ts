// The words on the page, in English and Japanese.
//
// The language is the one picked in the panel (kept for next time), or else the first of the
// browser's languages that is one of these, or else English. `?lang=ja` / `?lang=en` in the
// address picks one for a visit without keeping it.
//
// Text in index.html is marked with `data-t="key"` (its text), `data-t-label="key"` (its
// aria-label and title) and is put in the chosen language when this module loads and whenever
// the language changes. Text made in code asks `t(key)`, and marks the element too if it should
// follow a change of language while it is showing.

export type Language = 'en' | 'ja';
export const LANGUAGES: readonly Language[] = ['en', 'ja'];

const en = {
  title: 'Pocket Tank',
  loading: 'Filling the tank',
  menu: "What's in the tank",
  inTank: 'In the tank',
  close: 'Close',
  scene: 'Scene',
  sceneNote: 'Changing the scene fills the tank again.',
  sceneMixed: 'Water and sand',
  sceneSand: 'Sand only',
  sceneWater: 'Water only',
  characters: 'Characters',
  chiikawa: 'Chiikawa',
  hachiware: 'Hachiware',
  usagi: 'Usagi',
  rocks: 'Rocks',
  rocksFewer: 'One rock fewer',
  rocksMore: 'One more rock',
  howTo: 'How to play',
  tiltTouch: 'Tilt your phone to pour',
  tiltMouse: 'Drag the dial, or use the arrow keys, to tilt',
  pokeTouch: "Touch the glass to poke what's inside",
  pokeMouse: "Click the glass to poke what's inside",
  carryTouch: 'Hold a character or a rock to carry it, and flick to throw',
  carryMouse: 'Drag a character or a rock to carry it, and let go mid-swing to throw',
  keys: 'Arrows / WASD tilt · Q E turn · R straighten up',
  startOver: 'Start over',
  language: 'Language',
  version: 'v{version} · updated {date}, {time}',
  tapWater: 'Tap the screen to let the water follow your phone.',
  tapSand: 'Tap the screen to let the sand follow your phone.',
  sensorsOff: 'Motion sensors are off, so use the dial to tilt the tank.',
  needWebGPU: 'This needs WebGPU. On iPhone that means iOS 26 or later (26.4+ recommended); on desktop use a current Chrome, Edge or Safari.',
  noWebGPU: 'WebGPU could not start on this device, so the simulation cannot run.',
  staleCopy: 'Version {version} is out, but this browser keeps showing an older copy. Close the tab and open the tank again.',
};

export type MessageKey = keyof typeof en;

const ja: Record<MessageKey, string> = {
  title: 'ポケット水槽',
  loading: '水槽を準備しています',
  menu: '水槽の中身',
  inTank: '水槽の中身',
  close: '閉じる',
  scene: 'シーン',
  sceneNote: 'シーンを変えると、水槽の中身が入れ直されます。',
  sceneMixed: '水と砂',
  sceneSand: '砂だけ',
  sceneWater: '水だけ',
  characters: 'キャラクター',
  chiikawa: 'ちいかわ',
  hachiware: 'ハチワレ',
  usagi: 'うさぎ',
  rocks: '石',
  rocksFewer: '石を1つ減らす',
  rocksMore: '石を1つ増やす',
  howTo: '遊び方',
  tiltTouch: 'スマホを傾けて、中身を流そう',
  tiltMouse: 'ダイヤルをドラッグするか、矢印キーで傾けよう',
  pokeTouch: 'ガラスに触れて、中をつつこう',
  pokeMouse: 'ガラスをクリックして、中をつつこう',
  carryTouch: 'キャラクターや石を長押しで運んで、はじくと投げられるよ',
  carryMouse: 'キャラクターや石をドラッグで運んで、振りながら離すと投げられるよ',
  keys: '矢印キー / WASD：傾ける · Q E：回す · R：まっすぐに戻す',
  startOver: '最初からやり直す',
  language: '言語',
  version: 'v{version} · 更新 {date} {time}',
  tapWater: '画面をタップすると、水がスマホの傾きに合わせて動きます。',
  tapSand: '画面をタップすると、砂がスマホの傾きに合わせて動きます。',
  sensorsOff: 'モーションセンサーがオフのため、ダイヤルで水槽を傾けてください。',
  needWebGPU: 'WebGPU が必要です。iPhone では iOS 26 以降（26.4 以降を推奨）、パソコンでは最新の Chrome・Edge・Safari をお使いください。',
  noWebGPU: 'この端末では WebGPU を起動できないため、シミュレーションを動かせません。',
  staleCopy: 'バージョン {version} が公開されていますが、このブラウザでは古い版が表示されたままです。タブを閉じて、もう一度開いてください。',
};

const MESSAGES: Record<Language, Record<MessageKey, string>> = { en, ja };
/** For dates and times, and the page's `lang`. */
const LOCALES: Record<Language, string> = { en: 'en', ja: 'ja-JP' };
/** Where the language picked in the panel is kept. */
const KEPT = 'pocket-tank-language';

const isLanguage = (value: unknown): value is Language => LANGUAGES.includes(value as Language);

function firstLanguage(): Language {
  const asked = new URLSearchParams(location.search).get('lang');
  if (isLanguage(asked)) return asked;
  try {
    const kept = localStorage.getItem(KEPT);
    if (isLanguage(kept)) return kept;
  } catch {
    // (Storage turned off: go by the browser.)
  }
  for (const tag of navigator.languages ?? [navigator.language]) {
    const base = tag.toLowerCase().split('-')[0];
    if (isLanguage(base)) return base;
  }
  return 'en';
}

let current: Language = firstLanguage();
const listeners: (() => void)[] = [];

/** The language the page is in now. */
export function language(): Language {
  return current;
}

/** The locale for dates and times in the language the page is in. */
export function locale(): string {
  return LOCALES[current];
}

/** The text for `key` in the language the page is in, with `{name}` filled in from `values`. */
export function t(key: MessageKey, values: Record<string, string> = {}): string {
  return MESSAGES[current][key].replace(/\{(\w+)\}/g, (all, name: string) => values[name] ?? all);
}

/** Calls `listener` whenever the language changes (for text made in code). */
export function onLanguageChange(listener: () => void): void {
  listeners.push(listener);
}

/** Puts the page in `next`, at once, and keeps the choice for next time. */
export function setLanguage(next: Language): void {
  try {
    localStorage.setItem(KEPT, next);
  } catch {
    // (Not kept: it still applies to this visit.)
  }
  if (next === current) return;
  current = next;
  translatePage();
  for (const listener of listeners) listener();
}

/** Puts every marked element of the page in the current language. */
function translatePage(): void {
  document.documentElement.lang = LOCALES[current];
  document.title = t('title');
  for (const el of document.querySelectorAll<HTMLElement>('[data-t]')) el.textContent = t(el.dataset.t as MessageKey);
  for (const el of document.querySelectorAll<HTMLElement>('[data-t-label]')) {
    const text = t(el.dataset.tLabel as MessageKey);
    el.setAttribute('aria-label', text);
    if (el.hasAttribute('title')) el.title = text;
  }
}

translatePage();
