import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { DatePipe, NgTemplateOutlet } from '@angular/common';
import {
  ScrollingModule,
  CdkVirtualScrollViewport,
} from '@angular/cdk/scrolling';
import { MatButtonModule } from '@angular/material/button';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { MatTooltipModule } from '@angular/material/tooltip';
import type { AccessOrgUnitRow } from './access.store';
import {
  GOOGLE_ORG_UNITS_LABEL,
  REFRESH_FAILED_TEXT,
  REFRESH_ORG_UNITS_LABEL,
  REFRESH_PROGRESS_LABEL,
  ROOT_ORG_UNIT_LABEL,
} from './access-messages';

/** One draft entry of the editor. The tree reads it and reports a change. */
export interface CollectionEntryDraft {
  readonly orgUnitId: string;
  readonly includeDescendants: boolean;
}

/** One drawn row of the tree. */
interface TreeRow {
  readonly unit: AccessOrgUnitRow;
  readonly level: number;
  readonly position: number;
  readonly size: number;
  readonly indent: number;
  readonly hasChildren: boolean;
  readonly expanded: boolean;
  readonly label: string;
  readonly checkName: string;
  readonly checked: boolean;
  /** A covered unit shows a checked, disabled box (B12). */
  readonly disabled: boolean;
  readonly covered: boolean;
}

/**
 * The OrgUnit tree of states 04 and 09, and the refresh head of states 13 to 15 (S1-F2 Scope
 * items 5 and 7). It follows the rows, the sort, and the keys of `ou-reference-picker.ts`, and
 * copies no help line from it. A check appends an entry with Include descendants off. A unit
 * below an entry with Include descendants on shows checked, disabled, and `Included`.
 */
@Component({
  selector: 'app-collection-tree',
  host: { '[class.tree-virtual]': 'virtual()' },
  imports: [
    DatePipe,
    NgTemplateOutlet,
    ScrollingModule,
    MatButtonModule,
    MatCheckboxModule,
    MatIconModule,
    MatProgressBarModule,
    MatTooltipModule,
  ],
  templateUrl: './collection-tree.html',
  styleUrl: './collection-tree.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CollectionTree {
  readonly units = input.required<readonly AccessOrgUnitRow[]>();
  readonly entries = input.required<readonly CollectionEntryDraft[]>();
  /** `hierarchy.refreshedAt`. A null value draws no read time (U15). */
  readonly refreshedAt = input<string | null>(null);
  readonly refreshing = input(false);
  /** The failure band under the pane head (Scope item 7). */
  readonly failed = input(false);
  readonly toggled = output<{ orgUnitId: string; checked: boolean }>();
  readonly refresh = output<void>();

  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef);
  /** The virtual window of a large hierarchy, so an offscreen key target can scroll in (R5). */
  private readonly viewport = viewChild(CdkVirtualScrollViewport);
  /** Every branch starts expanded, so this holds the branches the person closed. */
  private readonly collapsed = signal<ReadonlySet<string>>(new Set());
  /**
   * A hierarchy above 200 rows draws in a virtual viewport of 40 px rows, so an editor open of
   * 10,000 units keeps its p95 under 1,000 ms (Scope item 14). A smaller hierarchy keeps the
   * plain list of the approved frames.
   */
  protected readonly virtual = computed(() => this.units().length > 200);

  protected readonly GOOGLE_ORG_UNITS_LABEL = GOOGLE_ORG_UNITS_LABEL;
  protected readonly REFRESH_ORG_UNITS_LABEL = REFRESH_ORG_UNITS_LABEL;
  protected readonly REFRESH_PROGRESS_LABEL = REFRESH_PROGRESS_LABEL;
  protected readonly REFRESH_FAILED_TEXT = REFRESH_FAILED_TEXT;
  protected readonly ROOT_ORG_UNIT_LABEL = ROOT_ORG_UNIT_LABEL;

  private readonly byId = computed(
    () => new Map(this.units().map((unit) => [unit.orgUnitId, unit] as const)),
  );

  private readonly children = computed(() => {
    const children = new Map<string | null, AccessOrgUnitRow[]>();
    for (const unit of this.units()) {
      const siblings = children.get(unit.parentOrgUnitId) ?? [];
      siblings.push(unit);
      children.set(unit.parentOrgUnitId, siblings);
    }
    for (const siblings of children.values())
      siblings.sort(
        (a, b) =>
          a.name.localeCompare(b.name) ||
          a.orgUnitId.localeCompare(b.orgUnitId),
      );
    return children;
  });

  /** The units covered by a proper ancestor entry with Include descendants on (B12). */
  private readonly covered = computed<ReadonlySet<string>>(() => {
    const byId = this.byId();
    const included = new Set(
      this.entries()
        .filter((entry) => entry.includeDescendants)
        .map((entry) => entry.orgUnitId),
    );
    const covered = new Set<string>();
    if (!included.size) return covered;
    for (const unit of this.units()) {
      // The walk follows `parentOrgUnitId` only. It never tests a path prefix (U5).
      const seen = new Set<string>([unit.orgUnitId]);
      let parent = unit.parentOrgUnitId;
      while (parent && !seen.has(parent)) {
        seen.add(parent);
        if (included.has(parent)) {
          covered.add(unit.orgUnitId);
          break;
        }
        parent = byId.get(parent)?.parentOrgUnitId ?? null;
      }
    }
    return covered;
  });

  protected readonly rows = computed<readonly TreeRow[]>(() => {
    const children = this.children();
    const covered = this.covered();
    const chosen = new Set(this.entries().map((entry) => entry.orgUnitId));
    const collapsed = this.collapsed();
    const rows: TreeRow[] = [];
    const seen = new Set<string>();
    const visit = (parentId: string | null, level: number): void => {
      if (level > 36) return;
      const siblings = children.get(parentId) ?? [];
      siblings.forEach((unit, index) => {
        if (seen.has(unit.orgUnitId)) return;
        seen.add(unit.orgUnitId);
        const root = unit.parentOrgUnitId === null;
        const own = chosen.has(unit.orgUnitId);
        const isCovered = covered.has(unit.orgUnitId);
        const hasChildren = children.has(unit.orgUnitId);
        rows.push({
          unit,
          level,
          position: index + 1,
          size: siblings.length,
          indent: 8 + (level - 1) * 24,
          hasChildren,
          expanded: hasChildren && !collapsed.has(unit.orgUnitId),
          label: root ? ROOT_ORG_UNIT_LABEL : unit.name,
          checkName: root ? ROOT_ORG_UNIT_LABEL : unit.orgUnitPath,
          // A covered unit is checked, disabled, and marked Included, also when it is
          // an explicit entry of the draft (U5). Its table row stays removable.
          checked: own || isCovered,
          disabled: isCovered,
          covered: isCovered,
        });
        if (hasChildren && !collapsed.has(unit.orgUnitId))
          visit(unit.orgUnitId, level + 1);
      });
    };
    visit(null, 1);
    return rows;
  });

  /** One refresh per click, even while the button keeps its focus (U10). */
  protected requestRefresh(): void {
    if (this.refreshing()) return;
    this.refresh.emit();
  }

  protected trackRow = (_index: number, row: TreeRow): string =>
    row.unit.orgUnitId;

  protected toggle(row: TreeRow, checked: boolean): void {
    if (row.disabled) return;
    this.toggled.emit({ orgUnitId: row.unit.orgUnitId, checked });
  }

  protected toggleRow(row: TreeRow): void {
    const collapsed = new Set(this.collapsed());
    if (collapsed.has(row.unit.orgUnitId)) collapsed.delete(row.unit.orgUnitId);
    else collapsed.add(row.unit.orgUnitId);
    this.collapsed.set(collapsed);
  }

  /**
   * The keys of `ou-reference-picker.ts`. Space stays with the real checkbox of the row, so the
   * control keeps its native toggle (B4).
   */
  protected navigate(event: KeyboardEvent): void {
    const rows = this.rows();
    if (!rows.length) return;
    const target = event.target as HTMLElement | null;
    const item = target?.closest('[role="treeitem"]');
    if (!item) return;
    const id = item.getAttribute('data-ou-id');
    const index = rows.findIndex((row) => row.unit.orgUnitId === id);
    if (index < 0) return;
    const row = rows[index];
    let next: number | undefined;
    switch (event.key) {
      case 'ArrowDown':
        if (index + 1 < rows.length) next = index + 1;
        break;
      case 'ArrowUp':
        if (index > 0) next = index - 1;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = rows.length - 1;
        break;
      case 'ArrowRight':
        if (row.hasChildren) {
          if (row.expanded && index + 1 < rows.length) next = index + 1;
          else if (!row.expanded) this.toggleRow(row);
        }
        break;
      case 'ArrowLeft':
        if (row.hasChildren && row.expanded) this.toggleRow(row);
        else
          next = rows.findIndex(
            (candidate) =>
              candidate.unit.orgUnitId === row.unit.parentOrgUnitId,
          );
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (next !== undefined && next >= 0) this.moveFocus(rows[next], next);
  }

  /**
   * Focus the target row. A normal row focuses its checkbox. A covered row focuses the
   * treeitem itself, because a disabled checkbox cannot take focus (R5). A virtual window
   * scrolls the row into its rendered range before the focus runs.
   */
  private moveFocus(row: TreeRow, index: number): void {
    const viewport = this.viewport();
    const focus = (): boolean => {
      const item = Array.from(
        this.element.nativeElement.querySelectorAll<HTMLElement>(
          '[role="treeitem"]',
        ),
      ).find(
        (candidate) =>
          candidate.getAttribute('data-ou-id') === row.unit.orgUnitId,
      );
      if (!item) return false;
      const box = item.querySelector<HTMLInputElement>(
        'input[type="checkbox"]',
      );
      if (box && !box.disabled) box.focus();
      else item.focus();
      return true;
    };
    if (!viewport) {
      queueMicrotask(focus);
      return;
    }
    viewport.scrollToIndex(index, 'auto');
    // The viewport renders the new range after its scroll event, so retry for a few frames.
    const attempt = (remaining: number): void => {
      if (focus() || remaining <= 0) return;
      requestAnimationFrame(() => attempt(remaining - 1));
    };
    requestAnimationFrame(() => attempt(10));
  }
}
