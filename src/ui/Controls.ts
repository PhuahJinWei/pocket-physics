// The controls panel: what is in the tank. It opens from the button in the corner, and the tank
// keeps running while it is open, so new things can be watched dropping in. (The markup and
// styles are in index.html.)

const byId = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

export interface CharacterChoice {
  name: string;
  inTank: boolean;
}

export interface ControlsOptions {
  characters: readonly CharacterChoice[];
  /** How many rocks are in the tank now, and the most there can be. */
  rocks: number;
  maxRocks: number;
  /** Put a character into the tank (true) or take it out. */
  onCharacter: (index: number, inTank: boolean) => void;
  /** One more rock (+1) or one fewer (-1). */
  onRocks: (change: 1 | -1) => void;
  onRestart: () => void;
}

export class Controls {
  private readonly corner = byId('corner');
  private readonly panel = byId('panel');
  private readonly openButton = byId<HTMLButtonElement>('menu-button');
  private readonly rocksShown = byId('rocks-count');
  private readonly fewer = byId<HTMLButtonElement>('rocks-fewer');
  private readonly more = byId<HTMLButtonElement>('rocks-more');
  private rocks: number;

  constructor(private readonly options: ControlsOptions) {
    const chips = byId('character-chips');
    options.characters.forEach((character, index) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip';
      chip.textContent = character.name;
      chip.setAttribute('aria-pressed', String(character.inTank));
      chip.addEventListener('click', () => {
        const inTank = chip.getAttribute('aria-pressed') !== 'true';
        chip.setAttribute('aria-pressed', String(inTank));
        options.onCharacter(index, inTank);
      });
      chips.append(chip);
    });
    byId('characters-group').hidden = options.characters.length === 0;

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
