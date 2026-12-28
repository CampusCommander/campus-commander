import { expect, type Locator, type Page } from '@playwright/test';

/** One focused control's focus ring, halo and label colors, measured in CSS pixels. */
export interface FocusResult {
  kind: 'button' | 'icon' | 'checkbox' | 'radio' | 'other';
  name: string;
  disabled: boolean;
  checked: boolean | null;
  ring: {
    style: string;
    width: number;
    offset: number;
    color: string;
    backdrop: string;
    contrast: number;
  };
  haloOpacity: number | null;
  label: { text: string; color: string; fill: string; contrast: number } | null;
}

interface RawFocus {
  kind: FocusResult['kind'];
  name: string;
  disabled: boolean;
  checked: boolean | null;
  ring: {
    style: string;
    width: number;
    offset: number;
    color: string;
    backdrop: string;
  };
  haloOpacity: number | null;
  label: { text: string; color: string; fill: string } | null;
}

const parse = (value: string): number[] => {
  const parts = (value.match(/[\d.]+/g) ?? []).map(Number);
  if (parts.length < 3) return [0, 0, 0, 1];
  return [parts[0]!, parts[1]!, parts[2]!, parts[3] ?? 1];
};

const luminance = (rgb: number[]): number =>
  rgb.slice(0, 3).reduce((sum, channel, index) => {
    const value = channel! / 255;
    const linear =
      value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    return sum + linear * [0.2126, 0.7152, 0.0722][index]!;
  }, 0);

/** WCAG contrast ratio of two computed CSS colors, each with an opaque base. */
export const contrast = (first: string, second: string): number => {
  const [a, b] = [luminance(parse(first)), luminance(parse(second))].sort(
    (left, right) => left - right,
  );
  return (b! + 0.05) / (a! + 0.05);
};

/**
 * Wait until the CDK focus origin class and the Material state layer or halo of the active
 * control reach their settled values before measuring (S4 F5). A keyboard focus adds the
 * focus class on a later frame, and a filled action transitions its state layer to 0.12.
 */
async function settleFocusState(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const active = document.activeElement as HTMLElement | null;
    if (!active) return;
    const read = () => {
      const host = active.closest<HTMLElement>(
        'mat-checkbox, mat-radio-button',
      );
      const nodes = [
        active,
        ...active.querySelectorAll<HTMLElement>('*'),
        ...(host ? [host, ...host.querySelectorAll<HTMLElement>('*')] : []),
      ];
      const parts: string[] = [];
      for (const node of new Set(nodes)) {
        const style = getComputedStyle(node);
        parts.push(
          node.className,
          style.outlineStyle,
          style.outlineWidth,
          style.outlineColor,
          style.opacity,
          style.backgroundColor,
          style.color,
        );
        for (const pseudo of ['::before', '::after']) {
          const layer = getComputedStyle(node, pseudo);
          parts.push(
            layer.opacity,
            layer.backgroundColor,
            layer.outlineStyle,
            layer.outlineWidth,
            layer.outlineColor,
            layer.boxShadow,
          );
        }
      }
      return parts.join('|');
    };
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    let previous = read();
    for (let step = 0; step < 40; step += 1) {
      await new Promise((resolve) => setTimeout(resolve, 35));
      const current = read();
      if (current === previous) return;
      previous = current;
    }
  });
}

/** Measure the focused control's ring and label against the painted surface under it. */
export async function focusResult(page: Page): Promise<FocusResult> {
  await settleFocusState(page);
  const raw = await page.evaluate((): RawFocus => {
    const active = document.activeElement as HTMLElement | null;
    if (!active) throw new Error('No element is focused.');
    const parseColor = (value: string) => {
      const parts = (value.match(/[\d.]+/g) ?? []).map(Number);
      if (parts.length < 3) return null;
      return { r: parts[0]!, g: parts[1]!, b: parts[2]!, a: parts[3] ?? 1 };
    };
    const composite = (
      top: { r: number; g: number; b: number; a: number },
      base: { r: number; g: number; b: number },
    ) => ({
      r: top.r * top.a + base.r * (1 - top.a),
      g: top.g * top.a + base.g * (1 - top.a),
      b: top.b * top.a + base.b * (1 - top.a),
    });
    const show = (color: { r: number; g: number; b: number }) =>
      `rgb(${Math.round(color.r)}, ${Math.round(color.g)}, ${Math.round(color.b)})`;
    const backdropOf = (start: Element | null, includeSelf: boolean) => {
      const layers: { r: number; g: number; b: number; a: number }[] = [];
      let node = includeSelf ? start : (start?.parentElement ?? null);
      while (node) {
        const color = parseColor(getComputedStyle(node).backgroundColor);
        if (color && color.a > 0) {
          layers.push(color);
          if (color.a >= 1) break;
        }
        node = node.parentElement;
      }
      let painted = { r: 255, g: 255, b: 255 };
      for (let index = layers.length - 1; index >= 0; index -= 1)
        painted = composite(layers[index]!, painted);
      return painted;
    };
    const outlineOf = (element: Element | null) => {
      if (!element)
        return { style: 'none', width: 0, offset: 0, color: 'rgb(0, 0, 0)' };
      const style = getComputedStyle(element);
      const width =
        style.outlineStyle === 'none' ? 0 : parseFloat(style.outlineWidth) || 0;
      const offset = parseFloat(style.outlineOffset) || 0;
      return {
        style: style.outlineStyle,
        width,
        offset,
        color: style.outlineColor,
      };
    };
    const labelFor = (element: Element | null) => {
      if (!element) return null;
      const text = (element.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (!text) return null;
      return {
        text,
        color: getComputedStyle(element).color,
        fill: show(backdropOf(element, true)),
      };
    };
    if (active.matches('[role="treeitem"]')) {
      const ring = outlineOf(active);
      return {
        kind: 'other',
        name: (active.textContent ?? '').replace(/\s+/g, ' ').trim(),
        disabled: active.getAttribute('aria-disabled') === 'true',
        checked: null,
        ring: { ...ring, backdrop: show(backdropOf(active, true)) },
        haloOpacity: null,
        label: labelFor(active),
      };
    }
    if (active.matches('input[type="checkbox"]')) {
      const host = active.closest<HTMLElement>('mat-checkbox');
      if (!host) throw new Error('The checkbox has no Material host.');
      const box = host.querySelector<HTMLElement>('.mdc-checkbox__background');
      const ripple = host.querySelector<HTMLElement>('.mdc-checkbox__ripple');
      const candidates = [
        host.querySelector<HTMLElement>('.mdc-label'),
        host
          .closest<HTMLElement>('.perm')
          ?.querySelector<HTMLElement>('.name') ?? null,
      ];
      const label =
        candidates.find(
          (element) => (element?.textContent ?? '').trim().length > 0,
        ) ?? null;
      const ring = outlineOf(box);
      const backdrop = backdropOf(box, false);
      const halo = ripple
        ? parseFloat(getComputedStyle(ripple).opacity || '1') *
          (parseColor(getComputedStyle(ripple).backgroundColor)?.a ?? 0)
        : 0;
      return {
        kind: 'checkbox',
        name:
          active.getAttribute('aria-label') ?? label?.textContent?.trim() ?? '',
        disabled: active.disabled,
        checked: active.checked,
        ring: { ...ring, backdrop: show(backdrop) },
        haloOpacity: halo,
        label: labelFor(label),
      };
    }
    if (active.matches('input[type="radio"]')) {
      const host = active.closest<HTMLElement>('mat-radio-button');
      if (!host) throw new Error('The radio has no Material host.');
      const indicator = host.querySelector<HTMLElement>(
        '.mdc-radio__background',
      );
      const label = host.querySelector<HTMLElement>('.mdc-label') ?? host;
      const ring = outlineOf(indicator);
      return {
        kind: 'radio',
        name: (label.textContent ?? '').replace(/\s+/g, ' ').trim(),
        disabled: active.disabled,
        checked: active.checked,
        ring: { ...ring, backdrop: show(backdropOf(indicator, false)) },
        haloOpacity: indicator
          ? parseFloat(getComputedStyle(indicator, '::before').opacity || '0')
          : null,
        label: labelFor(label),
      };
    }
    if (active.tagName === 'BUTTON') {
      const icon = active.classList.contains('mat-mdc-icon-button');
      const ring = outlineOf(active);
      let fill = backdropOf(active, true);
      const ripple = active.querySelector<HTMLElement>(
        '.mat-mdc-button-persistent-ripple',
      );
      if (ripple) {
        const rippleStyle = getComputedStyle(ripple, '::before');
        const rippleColor = parseColor(rippleStyle.backgroundColor);
        const rippleOpacity = parseFloat(rippleStyle.opacity || '1');
        if (rippleColor && rippleOpacity > 0)
          fill = composite(
            { ...rippleColor, a: rippleColor.a * rippleOpacity },
            fill,
          );
      }
      const label = icon ? null : labelFor(active);
      if (label) label.fill = show(fill);
      return {
        kind: icon ? 'icon' : 'button',
        name:
          active.getAttribute('aria-label') ??
          (active.innerText ?? '').replace(/\s+/g, ' ').trim(),
        disabled: (active as HTMLButtonElement).disabled,
        checked: null,
        ring: { ...ring, backdrop: show(backdropOf(active, false)) },
        haloOpacity: null,
        label,
      };
    }
    const ring = outlineOf(active);
    return {
      kind: 'other',
      name: active.getAttribute('aria-label') ?? active.tagName,
      disabled: false,
      checked: null,
      ring: { ...ring, backdrop: show(backdropOf(active, true)) },
      haloOpacity: null,
      label: null,
    };
  });
  return {
    ...raw,
    ring: {
      ...raw.ring,
      contrast: contrast(raw.ring.color, raw.ring.backdrop),
    },
    label: raw.label
      ? {
          ...raw.label,
          contrast: contrast(raw.label.color, raw.label.fill),
        }
      : null,
  };
}

/** Assert the focused control has an unobscured ring and a legible label. */
export async function expectFocusIndicator(page: Page): Promise<FocusResult> {
  const result = await focusResult(page);
  expect(result.ring.style, `${result.name} ring style`).toBe('solid');
  expect(result.ring.width, `${result.name} ring width`).toBeGreaterThanOrEqual(
    2,
  );
  expect(
    result.ring.contrast,
    `${result.name} ring contrast against ${result.ring.backdrop}`,
  ).toBeGreaterThanOrEqual(3);
  if (result.haloOpacity !== null)
    expect(result.haloOpacity, `${result.name} focus halo`).toBeLessThan(0.01);
  if (
    result.kind === 'button' ||
    result.kind === 'checkbox' ||
    result.kind === 'radio'
  ) {
    expect(
      result.label,
      `${result.name} measured label for ${result.kind}`,
    ).not.toBeNull();
    expect(
      result.label?.text ?? '',
      `${result.name} measured label text`,
    ).not.toBe('');
  }
  if (result.label && !result.disabled)
    expect(
      result.label.contrast,
      `${result.label.text} label contrast against ${result.label.fill}`,
    ).toBeGreaterThanOrEqual(4.5);
  return result;
}

/** One focused table link's visible rectangle, ring extent and center hit. */
export interface TableLinkReport {
  active: boolean;
  label: string;
  hasRing: boolean;
  ring: number;
  link: { left: number; top: number; right: number; bottom: number };
  visible: { width: number; height: number };
  clearance: { top: number; bottom: number; left: number; right: number };
  ringInside: boolean;
  linkInside: boolean;
  centerHit: boolean;
  scrollTop: number;
  headerBottom: number;
  wrapBottom: number;
}

export async function tableLinkReport(page: Page): Promise<TableLinkReport> {
  return page.evaluate((): TableLinkReport => {
    const active = document.activeElement as HTMLElement | null;
    const wrap = active?.closest<HTMLElement>('.report-table-wrap') ?? null;
    if (!active || !wrap || !active.matches('a.user-link')) {
      return {
        active: false,
        label: '',
        hasRing: false,
        ring: 0,
        link: { left: 0, top: 0, right: 0, bottom: 0 },
        visible: { width: 0, height: 0 },
        clearance: { top: 0, bottom: 0, left: 0, right: 0 },
        ringInside: false,
        linkInside: false,
        centerHit: false,
        scrollTop: wrap?.scrollTop ?? 0,
        headerBottom: 0,
        wrapBottom: 0,
      };
    }
    const wr = wrap.getBoundingClientRect();
    const lr = active.getBoundingClientRect();
    const style = getComputedStyle(active);
    const ring =
      style.outlineStyle === 'none'
        ? 0
        : parseFloat(style.outlineWidth) +
          Math.max(0, parseFloat(style.outlineOffset));
    const view = {
      left: wr.left + wrap.clientLeft,
      top: wr.top + wrap.clientTop,
      right: wr.left + wrap.clientLeft + wrap.clientWidth,
      bottom: wr.top + wrap.clientTop + wrap.clientHeight,
    };
    // The sticky heading is the visible `th` cells, not the scrolling `thead` box.
    const headCells = [
      ...wrap.querySelectorAll<HTMLElement>('thead th'),
    ].filter((cell) => {
      const style = getComputedStyle(cell);
      if (style.position !== 'sticky') return false;
      for (
        let node: HTMLElement | null = cell;
        node && node !== wrap;
        node = node.parentElement
      ) {
        const around = getComputedStyle(node);
        if (around.display === 'none' || around.visibility === 'hidden')
          return false;
        if ((around.clipPath ?? 'none').includes('inset(50%)')) return false;
      }
      const box = cell.getBoundingClientRect();
      return box.width > 1 && box.height > 1;
    });
    const headerBottom = headCells.length
      ? Math.max(
          view.top,
          ...headCells.map((cell) => cell.getBoundingClientRect().bottom),
        )
      : view.top;
    const visibleWidth =
      Math.min(lr.right, view.right) - Math.max(lr.left, view.left);
    const visibleHeight =
      Math.min(lr.bottom, view.bottom) - Math.max(lr.top, headerBottom);
    const ringBox = {
      left: lr.left - ring,
      top: lr.top - ring,
      right: lr.right + ring,
      bottom: lr.bottom + ring,
    };
    const hit = document.elementFromPoint(
      (lr.left + lr.right) / 2,
      (lr.top + lr.bottom) / 2,
    );
    return {
      active: true,
      label: (
        active.closest('tr')?.querySelector('.user-cell .nw')?.textContent ??
        active.textContent ??
        ''
      ).trim(),
      hasRing: style.outlineStyle !== 'none' && ring >= 3,
      ring,
      link: { left: lr.left, top: lr.top, right: lr.right, bottom: lr.bottom },
      visible: { width: visibleWidth, height: visibleHeight },
      clearance: {
        top: ringBox.top - headerBottom,
        bottom: view.bottom - ringBox.bottom,
        left: ringBox.left - view.left,
        right: view.right - ringBox.right,
      },
      ringInside:
        ringBox.top >= headerBottom - 0.05 &&
        ringBox.bottom <= view.bottom + 0.05 &&
        ringBox.left >= view.left - 0.05 &&
        ringBox.right <= view.right + 0.05,
      linkInside:
        lr.top >= headerBottom - 0.05 &&
        lr.bottom <= view.bottom + 0.05 &&
        lr.left >= view.left - 0.05 &&
        lr.right <= view.right + 0.05,
      centerHit: !!hit && (hit === active || active.contains(hit)),
      scrollTop: wrap.scrollTop,
      headerBottom,
      wrapBottom: view.bottom,
    };
  });
}

/** Wait until the table stops scrolling and its focus reveal has run. */
export async function waitForTableIdle(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const wrap = document.querySelector<HTMLElement>(
        '[role="dialog"] .report-table-wrap',
      );
      if (!wrap) return false;
      const seen = window as unknown as {
        __idleScroll?: number;
        __idleActive?: Element | null;
        __idleSince?: number;
      };
      const now = performance.now();
      if (
        seen.__idleScroll !== wrap.scrollTop ||
        seen.__idleActive !== document.activeElement
      ) {
        seen.__idleScroll = wrap.scrollTop;
        seen.__idleActive = document.activeElement;
        seen.__idleSince = now;
        return false;
      }
      return now - (seen.__idleSince ?? now) >= 90;
    },
    undefined,
    { polling: 25, timeout: 8_000 },
  );
  await page.waitForTimeout(60);
}

/** Assert the focused link and its 3 px ring are fully visible and hit at the center. */
export async function expectTableLinkVisible(
  page: Page,
  context: string,
): Promise<TableLinkReport> {
  const report = await tableLinkReport(page);
  expect(report.active, `${context} focused link`).toBe(true);
  expect(report.hasRing, `${context} ${report.label} ring`).toBe(true);
  expect(
    report.linkInside,
    `${context} ${report.label} visible link: top ${report.link.top}, bottom ${report.link.bottom}, heading ${report.headerBottom}, wrap ${report.wrapBottom}, ring ${JSON.stringify(report.clearance)}`,
  ).toBe(true);
  expect(
    report.visible.width,
    `${context} ${report.label} visible width`,
  ).toBeGreaterThanOrEqual(23.95);
  expect(
    report.visible.height,
    `${context} ${report.label} visible height`,
  ).toBeGreaterThanOrEqual(23.95);
  expect(report.ringInside, `${context} ${report.label} ring inside`).toBe(
    true,
  );
  expect(report.centerHit, `${context} ${report.label} center hit`).toBe(true);
  return report;
}

/** Press Tab until the active element is the given target. */
export async function tabUntil(page: Page, selector: string): Promise<void> {
  for (let press = 0; press < 40; press += 1) {
    const reached = await page.evaluate(
      (query) => document.activeElement?.matches(query) ?? false,
      selector,
    );
    if (reached) return;
    await page.keyboard.press('Tab');
  }
  throw new Error(`Tab does not reach ${selector}`);
}

/**
 * Check stacked (narrow) table rows: the 18 px eye sits within 1 px of the first name line
 * in a 24 px target with a 7 px glyph gap (S4 F4).
 */
interface StackedRowMetric {
  name: string;
  annotated: boolean;
  glyphWidth: number;
  glyphHeight: number;
  targetWidth: number;
  targetHeight: number;
  deltaCenterY: number;
  gap: number;
}

export async function stackedRowMetrics(
  dialog: Locator,
): Promise<StackedRowMetric[]> {
  return dialog.evaluate((root) =>
    [...root.querySelectorAll<HTMLElement>('tbody tr')]
      .filter((row) => row.querySelector('.user-cell .user-link'))
      .map((row) => {
        const link = row.querySelector<HTMLElement>('.user-link')!;
        const glyph = link.querySelector<HTMLElement>(
          '.material-symbols-outlined',
        )!;
        const name = row.querySelector<HTMLElement>('.user-cell .nw')!;
        const text = [...name.childNodes].find(
          (node) =>
            node.nodeType === Node.TEXT_NODE &&
            (node.textContent ?? '').trim().length > 0,
        );
        const range = document.createRange();
        range.selectNodeContents(text ?? name);
        const rects = [...range.getClientRects()].filter(
          (rect) => rect.width > 0 && rect.height > 0,
        );
        const firstLine = rects[0] ?? name.getBoundingClientRect();
        const glyphBox = glyph.getBoundingClientRect();
        const linkBox = link.getBoundingClientRect();
        return {
          name: name.textContent?.trim() ?? '',
          annotated: !!row.querySelector('.row-warning, .row-excluded'),
          glyphWidth: glyphBox.width,
          glyphHeight: glyphBox.height,
          targetWidth: linkBox.width,
          targetHeight: linkBox.height,
          deltaCenterY:
            (glyphBox.top + glyphBox.bottom) / 2 -
            (firstLine.top + firstLine.bottom) / 2,
          gap: firstLine.left - glyphBox.right,
        };
      }),
  );
}

export async function expectStackedDetailsRows(
  dialog: Locator,
  context: string,
  annotations: 'both' | 'some' = 'both',
): Promise<void> {
  const rows = await stackedRowMetrics(dialog);
  expect(rows.length, `${context} rows`).toBeGreaterThanOrEqual(2);
  if (annotations === 'both') {
    expect(
      rows.some((row) => row.annotated),
      `${context} annotated row`,
    ).toBe(true);
    expect(
      rows.some((row) => !row.annotated),
      `${context} ordinary row`,
    ).toBe(true);
  }
  for (const row of rows) {
    expect(row.glyphWidth, `${context} ${row.name} eye width`).toBeCloseTo(
      18,
      1,
    );
    expect(row.glyphHeight, `${context} ${row.name} eye height`).toBeCloseTo(
      18,
      1,
    );
    expect(row.targetWidth, `${context} ${row.name} target width`).toBeCloseTo(
      24,
      1,
    );
    expect(
      row.targetHeight,
      `${context} ${row.name} target height`,
    ).toBeCloseTo(24, 1);
    expect(
      Math.abs(row.deltaCenterY),
      `${context} ${row.name} eye center against first name line`,
    ).toBeLessThanOrEqual(1);
    expect(row.gap, `${context} ${row.name} glyph gap`).toBeCloseTo(7, 1);
  }
}

/**
 * Check stacked rows with keyboard focus: each focused details link keeps the 18 px eye on
 * the first name line, its 24 px target and 7 px gap, a visible ring, and clearance between
 * the ring and the stacked User label (S4 F4, UI-09).
 */
interface StackedFocusReport {
  name: string;
  annotated: boolean;
  ring: { top: number; right: number; bottom: number; left: number };
  label: {
    top: number;
    bottom: number;
    left: number;
    right: number;
    glyphTop: number;
    glyphBottom: number;
  };
  link: { left: number; top: number; right: number; bottom: number };
  target: { width: number; height: number };
  glyph: { width: number; height: number; gap: number; centerDelta: number };
  centerHit: boolean;
}

async function stackedRowFocusReport(
  dialog: Locator,
): Promise<StackedFocusReport | null> {
  return dialog.evaluate((root): StackedFocusReport | null => {
    const active = document.activeElement as HTMLElement | null;
    if (
      !active ||
      !root.contains(active) ||
      !active.matches('.user-cell .user-link')
    )
      return null;
    const row = active.closest('tr')!;
    const cell = active.closest('td')!;
    const name = row.querySelector<HTMLElement>('.user-cell .nw')!;
    const glyph = active.querySelector<HTMLElement>(
      '.material-symbols-outlined',
    )!;
    const text = [...name.childNodes].find(
      (node) =>
        node.nodeType === Node.TEXT_NODE &&
        (node.textContent ?? '').trim().length > 0,
    );
    const range = document.createRange();
    range.selectNodeContents(text ?? name);
    const rects = [...range.getClientRects()].filter(
      (rect) => rect.width > 0 && rect.height > 0,
    );
    const firstLine = rects[0] ?? name.getBoundingClientRect();
    const linkBox = active.getBoundingClientRect();
    const style = getComputedStyle(active);
    const ring =
      style.outlineStyle === 'none'
        ? 0
        : (parseFloat(style.outlineWidth) || 0) +
          Math.max(0, parseFloat(style.outlineOffset) || 0);
    const cellStyle = getComputedStyle(cell);
    const cellBox = cell.getBoundingClientRect();
    const before = getComputedStyle(cell, '::before');
    const paddingLeft = parseFloat(cellStyle.paddingLeft) || 0;
    const paddingRight = parseFloat(cellStyle.paddingRight) || 0;
    const paddingTop = parseFloat(cellStyle.paddingTop) || 0;
    const labelLeft = cellBox.left + paddingLeft;
    const labelTop = cellBox.top + paddingTop;
    const labelWidth = Math.max(0, cellBox.width - paddingLeft - paddingRight);
    const labelHeight =
      parseFloat(before.lineHeight) || parseFloat(before.fontSize) || 0;
    // A fixed reference with the label's font and width measures the label glyphs, not the
    // whole annotation block.
    const probe = document.createElement('span');
    probe.textContent = cell.getAttribute('data-label') ?? '';
    probe.style.cssText = [
      'position:fixed',
      'margin:0',
      'padding:0',
      'border:0',
      'visibility:hidden',
      'white-space:pre',
      'display:block',
      `left:${labelLeft}px`,
      `top:${labelTop}px`,
      `width:${labelWidth}px`,
      `font-family:${before.fontFamily}`,
      `font-size:${before.fontSize}`,
      `font-weight:${before.fontWeight}`,
      `font-style:${before.fontStyle}`,
      `letter-spacing:${before.letterSpacing}`,
      `line-height:${before.lineHeight}`,
    ].join(';');
    document.body.appendChild(probe);
    const probeRange = document.createRange();
    probeRange.selectNodeContents(probe);
    const labelGlyph = probeRange.getBoundingClientRect();
    probe.remove();
    const glyphBox = glyph.getBoundingClientRect();
    const centerX = (linkBox.left + linkBox.right) / 2;
    const centerY = (linkBox.top + linkBox.bottom) / 2;
    const hit = document.elementFromPoint(centerX, centerY);
    return {
      name: name.textContent?.trim() ?? '',
      annotated: !!row.querySelector(
        '.row-warning, .row-excluded, .row-attribute',
      ),
      ring: {
        top: linkBox.top - ring,
        right: linkBox.right + ring,
        bottom: linkBox.bottom + ring,
        left: linkBox.left - ring,
      },
      label: {
        top: labelTop,
        bottom: labelTop + labelHeight,
        left: labelLeft,
        right: labelLeft + labelWidth,
        glyphTop: labelGlyph.top,
        glyphBottom: labelGlyph.bottom,
      },
      link: {
        left: linkBox.left,
        top: linkBox.top,
        right: linkBox.right,
        bottom: linkBox.bottom,
      },
      target: { width: linkBox.width, height: linkBox.height },
      glyph: {
        width: glyphBox.width,
        height: glyphBox.height,
        gap: firstLine.left - glyphBox.right,
        centerDelta:
          (glyphBox.top + glyphBox.bottom) / 2 -
          (firstLine.top + firstLine.bottom) / 2,
      },
      centerHit: !!hit && (hit === active || active.contains(hit)),
    };
  });
}

export async function expectStackedDetailsFocus(
  page: Page,
  dialog: Locator,
  context: string,
  annotations: 'both' | 'some' = 'both',
): Promise<void> {
  const wrap = dialog.locator('.report-table-wrap');
  await wrap.focus();
  const seen: string[] = [];
  let ordinary = false;
  let annotated = false;
  for (let press = 0; press < 40; press += 1) {
    await page.keyboard.press('Tab');
    const focused = await page.evaluate(
      () => document.activeElement?.matches('a.user-link') ?? false,
    );
    if (!focused) break;
    await waitForTableIdle(page);
    const report = await stackedRowFocusReport(dialog);
    if (!report) break;
    await expectTableLinkVisible(page, `${context} ${report.name}`);
    expect(
      report.target.width,
      `${context} ${report.name} target width`,
    ).toBeCloseTo(24, 1);
    expect(
      report.target.height,
      `${context} ${report.name} target height`,
    ).toBeCloseTo(24, 1);
    expect(
      report.glyph.width,
      `${context} ${report.name} eye width`,
    ).toBeCloseTo(18, 1);
    expect(
      report.glyph.height,
      `${context} ${report.name} eye height`,
    ).toBeCloseTo(18, 1);
    expect(
      Math.abs(report.glyph.centerDelta),
      `${context} ${report.name} eye center against first name line`,
    ).toBeLessThanOrEqual(1);
    expect(report.glyph.gap, `${context} ${report.name} glyph gap`).toBeCloseTo(
      7,
      1,
    );
    expect(
      report.ring.top,
      `${context} ${report.name} ring clears label box (label ${report.label.top}-${report.label.bottom}, ring ${report.ring.top})`,
    ).toBeGreaterThanOrEqual(report.label.bottom - 0.05);
    expect(
      report.ring.top,
      `${context} ${report.name} ring clears label glyphs (glyphs ${report.label.glyphTop}-${report.label.glyphBottom}, ring ${report.ring.top})`,
    ).toBeGreaterThanOrEqual(report.label.glyphBottom - 0.05);
    expect(report.centerHit, `${context} ${report.name} center hit`).toBe(true);
    if (report.annotated) annotated = true;
    else ordinary = true;
    seen.push(report.name);
  }
  expect(seen.length, `${context} focused links`).toBeGreaterThanOrEqual(2);
  if (annotations === 'both') {
    expect(ordinary, `${context} ordinary focused row`).toBe(true);
    expect(annotated, `${context} annotated focused row`).toBe(true);
  }
}

/**
 * Scroll the focused link so its ring sits 2 px behind the sticky heading cells or the
 * scroll area top edge. Used as the F1 control for a clipped ring.
 */
async function clipFocusedRing(page: Page): Promise<void> {
  await page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    const wrap = active?.closest<HTMLElement>('.report-table-wrap');
    if (!active || !wrap || !active.matches('a.user-link'))
      throw new Error('The clipped-ring control needs a focused user link.');
    const wr = wrap.getBoundingClientRect();
    const viewTop = wr.top + wrap.clientTop;
    const headCells = [
      ...wrap.querySelectorAll<HTMLElement>('thead th'),
    ].filter((cell) => {
      if (getComputedStyle(cell).position !== 'sticky') return false;
      for (
        let node: HTMLElement | null = cell;
        node && node !== wrap;
        node = node.parentElement
      ) {
        const around = getComputedStyle(node);
        if (around.display === 'none' || around.visibility === 'hidden')
          return false;
        if ((around.clipPath ?? 'none').includes('inset(50%)')) return false;
      }
      const box = cell.getBoundingClientRect();
      return box.width > 1 && box.height > 1;
    });
    const edge = headCells.length
      ? Math.max(
          viewTop,
          ...headCells.map((cell) => cell.getBoundingClientRect().bottom),
        )
      : viewTop;
    const style = getComputedStyle(active);
    const ring =
      style.outlineStyle === 'none'
        ? 0
        : (parseFloat(style.outlineWidth) || 0) +
          Math.max(0, parseFloat(style.outlineOffset) || 0);
    const link = active.getBoundingClientRect();
    const delta = link.top - ring - (edge - 2);
    const maxScroll = wrap.scrollHeight - wrap.clientHeight;
    wrap.scrollTop = Math.max(0, Math.min(maxScroll, wrap.scrollTop + delta));
  });
}

/**
 * Check F1 at one review or results state: ArrowDown then Tab from the table origin, a Tab
 * after a 36 px partial scroll, and forward and back from the first pager button through
 * every link of the page.
 */
export async function checkTableFocus(
  page: Page,
  dialog: Locator,
  context: string,
  pagerName: RegExp,
): Promise<{ back: string[]; forward: string[] }> {
  await tabUntil(page, '.report-table-wrap');
  const atOrigin = await dialog.evaluate((root) => {
    const wrap = root.querySelector<HTMLElement>('.report-table-wrap');
    return wrap ? wrap.scrollTop : -1;
  });
  expect(atOrigin, `${context} table origin`).toBe(0);
  // ArrowDown starts a smooth scroll; Tab immediately moves focus to the first link.
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Tab');
  await waitForTableIdle(page);
  await expectTableLinkVisible(page, `${context} ArrowDown then Tab`);
  await page.keyboard.press('Shift+Tab');
  expect(
    await page.evaluate(() =>
      document.activeElement?.matches('.report-table-wrap'),
    ),
    `${context} table region focus`,
  ).toBe(true);
  // Start after a 36 px partial scroll, then Tab into the first link.
  await dialog.evaluate((root) => {
    const wrap = root.querySelector<HTMLElement>('.report-table-wrap');
    if (wrap) wrap.scrollTop = 36;
  });
  await page.keyboard.press('Tab');
  await waitForTableIdle(page);
  await expectTableLinkVisible(page, `${context} 36 px partial scroll`);

  const rows = await dialog
    .locator('tbody .user-cell .nw')
    .allTextContents()
    .then((all) => all.map((name) => name.trim()));
  const firstRow = rows[0]!;
  const lastRow = rows[rows.length - 1]!;

  await dialog.getByRole('button', { name: pagerName }).focus();
  const back: string[] = [];
  for (let press = 0; press < 30; press += 1) {
    await page.keyboard.press('Shift+Tab');
    await waitForTableIdle(page);
    const report = await tableLinkReport(page);
    if (!report.active) break;
    await expectTableLinkVisible(page, `${context} back ${report.label}`);
    back.push(report.label);
  }
  expect(back.length, `${context} reverse links`).toBeGreaterThanOrEqual(2);
  expect(back[0], `${context} last row`).toBe(lastRow);
  expect(back[back.length - 1], `${context} first row`).toBe(firstRow);

  const forward: string[] = [];
  for (let press = 0; press < 30; press += 1) {
    await page.keyboard.press('Tab');
    await waitForTableIdle(page);
    const report = await tableLinkReport(page);
    if (!report.active) break;
    await expectTableLinkVisible(page, `${context} forward ${report.label}`);
    forward.push(report.label);
  }
  expect(forward, `${context} forward order`).toEqual([...back].reverse());

  // Control: a ring clipped 2 px behind the sticky cells or the scroll edge must fail the
  // same check, while the link stays inside and its center hits.
  await dialog.evaluate((root) => {
    const wrap = root.querySelector<HTMLElement>('.report-table-wrap');
    if (wrap) wrap.scrollTop = 0;
  });
  await dialog.locator('tbody a.user-link').first().focus();
  await waitForTableIdle(page);
  await clipFocusedRing(page);
  const clipped = await tableLinkReport(page);
  expect(clipped.active, `${context} clipped-ring control link`).toBe(true);
  expect(
    clipped.linkInside,
    `${context} clipped-ring control link inside`,
  ).toBe(true);
  expect(clipped.centerHit, `${context} clipped-ring control center hit`).toBe(
    true,
  );
  expect(
    clipped.clearance.top,
    `${context} clipped-ring control clearance`,
  ).toBeLessThan(-1);
  expect(
    clipped.clearance.top,
    `${context} clipped-ring control clearance`,
  ).toBeGreaterThan(-3);
  expect(
    clipped.ringInside,
    `${context} clipped-ring control ring clipped`,
  ).toBe(false);
  let clippedRejected = '';
  try {
    await expectTableLinkVisible(page, `${context} clipped-ring control`);
  } catch (error) {
    clippedRejected = error instanceof Error ? error.message : String(error);
  }
  expect(
    clippedRejected,
    `${context} clipped-ring control rejected for its ring`,
  ).toContain('ring inside');
  return { back, forward };
}
