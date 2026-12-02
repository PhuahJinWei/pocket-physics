// The controls panel: what is in the tank. It opens from the button in the corner, and the tank
// keeps running while it is open, so new things can be watched dropping in. (The markup and
// styles are in index.html.)

import { LANGUAGES, language, setLanguage, t, type Language, type MessageKey } from './i18n';

const byId = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

export interface CharacterChoice {
  name: MessageKey;
  inTank: boolean;
}

export interface SceneChoice<Id extends string> {
  id: Id;
  name: MessageKey;
}

export interface ControlsOptions<SceneId extends string = string> {
  characters: readonly CharacterChoice[];
  /** How many rocks are in the tank now, and the most there can be. */
  rocks: number;
  maxRocks: number;
  /** Put a character into the tank (true) or take it out. */
  onCharacter: (index: number, inTank: boolean) => void;
  /** One more rock (+1) or one fewer (-1). */
  onRocks: (change: 1 | -1) => void;
  onRestart: () => void;
  /** The scenes there are, and the one in the tank now. */
  scenes: readonly SceneChoice<SceneId>[];
  scene: SceneId;
  /** Start again with another scene (the page reloads). */
  onScene: (id: SceneId) => void;
}

export class Controls<SceneId extends string = string> {
  private readonly corner = byId('corner');
  private readonly panel = byId('panel');
  private readonly openButton = byId<HTMLButtonElement>('menu-button');
  private readonly rocksShown = byId('rocks-count');
  private readonly fewer = byId<HTMLButtonElement>('rocks-fewer');
  private readonly more = byId<HTMLButtonElement>('rocks-more');
  private rocks: number;

  constructor(private readonly options: ControlsOptions<SceneId>) {
    // The scene: one of a few, like radio buttons. Picking another starts the tank again.
    const sceneChoices = byId('scene-choices');
    for (const scene of options.scenes) {
      const choice = document.createElement('button');
      choice.type = 'button';
      choice.className = 'chip pick';
      choice.dataset.t = scene.name;
      choice.textContent = t(scene.name);
      choice.setAttribute('role', 'radio');
      choice.setAttribute('aria-checked', String(scene.id === options.scene));
      choice.addEventListener('click', () => {
        if (scene.id === options.scene) return;
        for (const other of sceneChoices.children) other.setAttribute('aria-checked', String(other === choice));
        options.onScene(scene.id);
      });
      sceneChoices.append(choice);
    }

    const chips = byId('character-chips');
    options.characters.forEach((character, index) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip';
      chip.dataset.t = character.name;
      chip.textContent = t(character.name);
      chip.setAttribute('aria-pressed', String(character.inTank));
      chip.addEventListener('click', () => {
        const inTank = chip.getAttribute('aria-pressed') !== 'true';
        chip.setAttribute('aria-pressed', String(inTank));
        options.onCharacter(index, inTank);
      });
      chips.append(chip);
    });
    byId('characters-group').hidden = options.characters.length === 0;

    // The language: the page changes at once, the tank carries on.
    const languageChoices = byId('language-choices');
    const markLanguage = (): void => {
      for (const choice of languageChoices.querySelectorAll<HTMLElement>('[data-language]')) {
        choice.setAttribute('aria-checked', String(choice.dataset.language === language()));
      }
    };
    for (const choice of languageChoices.querySelectorAll<HTMLElement>('[data-language]')) {
      choice.addEventListener('click', () => {
        const picked = choice.dataset.language as Language;
        if (LANGUAGES.includes(picked)) setLanguage(picked);
        markLanguage();
      });
    }
    markLanguage();

    this.rocks = options.rocks;
    this.showRocks();
    this.fewer.addEventListener('click', () => this.changeRocks(-1));
    this.more.addEventListener('click', () => this.changeRocks(1));

    this.openButton.addEventListener('click', () => this.setOpen(this.panel.hidden === true));
    byId('panel-close').addEventListener('click', () => this.setOpen(false));
    byId('restart-button').addEventListener('click', () => options.onRestart());
    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') this.setOpen(false);
    });
  }

  /** Show the button in the corner (once the tank is ready). */
  show(): void {
    this.corner.hidden = false;
  }

  private setOpen(open: boolean): void {
    this.panel.hidden = !open;
    this.openButton.setAttribute('aria-expanded', String(open));
  }

  private changeRocks(change: 1 | -1): void {
    const next = Math.min(this.options.maxRocks, Math.max(0, this.rocks + change));
    if (next === this.rocks) return;
    this.rocks = next;
    this.options.onRocks(change);
    this.showRocks();
  }

  private showRocks(): void {
    this.rocksShown.textContent = String(this.rocks);
    this.fewer.disabled = this.rocks <= 0;
    this.more.disabled = this.rocks >= this.options.maxRocks;
  }
}
