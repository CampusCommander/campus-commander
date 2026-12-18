import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { timeZoneOptions, type TimeZoneOption } from './schedule-text';

let nextId = 0;

@Component({
  selector: 'app-time-zone-field',
  templateUrl: './time-zone-field.html',
  styleUrl: './time-zone-field.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatFormFieldModule, MatInputModule],
})
export class TimeZoneField {
  readonly label = input('Time zone');
  readonly value = input('');
  readonly hint = input('');
  readonly disabled = input(false);
  /** Keeps the open list in the card flow, so content below it moves down instead of hiding. */
  readonly inline = input(false);
  readonly at = input<Date | null>(null);
  readonly valueChange = output<string>();

  private readonly identifier = `time-zone-${++nextId}`;
  private readonly openedAt = new Date();
  protected readonly listId = `${this.identifier}-list`;
  protected readonly hintId = `${this.identifier}-hint`;
  protected readonly open = signal(false);
  protected readonly query = signal('');
  protected readonly active = signal(0);

  protected readonly options = computed<TimeZoneOption[]>(() =>
    timeZoneOptions(this.at() ?? this.openedAt),
  );

  protected readonly matches = computed<TimeZoneOption[]>(() => {
    const query = this.query().trim().toLowerCase();
    if (!query) return this.options();
    const tokens = query.split(/\s+/);
    return this.options().filter((option) =>
      tokens.every((token) => option.search.includes(token)),
    );
  });

  protected readonly selected = computed(
    () => this.options().find((option) => option.id === this.value()) ?? null,
  );
  protected readonly inputText = computed(() =>
    this.open() ? this.query() : (this.selected()?.name ?? this.value()),
  );
  protected readonly activeId = computed(() => {
    if (!this.open()) return null;
    const count = this.matches().length;
    if (count === 0) return null;
    return this.optionId(Math.min(this.active(), count - 1));
  });

  constructor() {
    effect(() => {
      const id = this.activeId();
      untracked(() => {
        if (!id || typeof document === 'undefined') return;
        document.getElementById(id)?.scrollIntoView?.({ block: 'nearest' });
      });
    });
  }

  protected optionId(index: number): string {
    return `${this.identifier}-option-${index}`;
  }

  protected openList(): void {
    if (this.disabled() || this.open()) return;
    this.query.set('');
    this.active.set(0);
    this.open.set(true);
  }

  protected typed(event: Event): void {
    if (this.disabled()) return;
    this.open.set(true);
    this.query.set((event.target as HTMLInputElement).value);
    this.active.set(0);
  }

  protected keydown(event: KeyboardEvent): void {
    if (this.disabled()) return;
    const count = this.matches().length;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!this.open()) {
        this.openList();
        return;
      }
      if (count === 0) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      this.active.set((this.active() + step + count) % count);
    } else if (event.key === 'Enter') {
      if (!this.open()) return;
      event.preventDefault();
      const option = this.matches()[this.active()];
      if (option) this.choose(option);
    } else if (event.key === 'Escape') {
      if (!this.open()) return;
      event.preventDefault();
      this.closeList();
    } else if (event.key === 'Tab') {
      this.closeList();
    }
  }

  protected choose(option: TimeZoneOption): void {
    this.valueChange.emit(option.id);
    this.closeList();
  }

  protected closeList(): void {
    this.open.set(false);
    this.query.set('');
    this.active.set(0);
  }

  protected setActive(index: number): void {
    this.active.set(index);
  }

  protected highlight(text: string): { text: string; match: boolean }[] {
    const query = this.query().trim();
    if (!query) return [{ text, match: false }];
    const lower = text.toLowerCase();
    const needle = query.toLowerCase();
    const parts: { text: string; match: boolean }[] = [];
    let cursor = 0;
    while (cursor < text.length) {
      const found = lower.indexOf(needle, cursor);
      if (found === -1) {
        parts.push({ text: text.slice(cursor), match: false });
        break;
      }
      if (found > cursor)
        parts.push({ text: text.slice(cursor, found), match: false });
      parts.push({
        text: text.slice(found, found + needle.length),
        match: true,
      });
      cursor = found + needle.length;
    }
    return parts.length > 0 ? parts : [{ text, match: false }];
  }
}
