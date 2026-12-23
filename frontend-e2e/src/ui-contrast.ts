import type { Locator } from '@playwright/test';

/**
 * The product of the computed opacities of an element and its ancestors up to the open
 * menu panel. A dimmed menu entry blends its text by this product.
 */
export function effectiveOpacity(target: Locator): Promise<number> {
  return target.evaluate((element) => {
    let opacity = 1;
    for (
      let node: Element | null = element;
      node && !node.matches('.mat-mdc-menu-panel');
      node = node.parentElement
    ) {
      opacity *= Number.parseFloat(getComputedStyle(node).opacity || '1');
    }
    return opacity;
  });
}

/**
 * The contrast ratio of an element's text against the open menu panel. The measured color
 * blends the computed text color with the panel background by the effective opacity of the
 * element and its ancestors.
 */
export function menuTextContrast(target: Locator): Promise<number> {
  return target.evaluate((element) => {
    const parse = (value: string) => {
      const parts = (value.match(/[\d.]+/g) ?? []).map(Number);
      return { r: parts[0], g: parts[1], b: parts[2], a: parts[3] ?? 1 };
    };
    const panel = element.closest('.mat-mdc-menu-panel') as HTMLElement | null;
    const background = parse(
      panel ? getComputedStyle(panel).backgroundColor : 'rgb(255, 255, 255)',
    );
    const foreground = parse(getComputedStyle(element).color);
    let alpha = foreground.a;
    for (
      let node: Element | null = element;
      node && node !== panel;
      node = node.parentElement
    ) {
      alpha *= Number.parseFloat(getComputedStyle(node).opacity || '1');
    }
    const blended = {
      r: foreground.r * alpha + background.r * (1 - alpha),
      g: foreground.g * alpha + background.g * (1 - alpha),
      b: foreground.b * alpha + background.b * (1 - alpha),
    };
    const luminance = (color: { r: number; g: number; b: number }) => {
      const channel = (value: number) => {
        const scaled = value / 255;
        return scaled <= 0.03928
          ? scaled / 12.92
          : ((scaled + 0.055) / 1.055) ** 2.4;
      };
      return (
        0.2126 * channel(color.r) +
        0.7152 * channel(color.g) +
        0.0722 * channel(color.b)
      );
    };
    const first = luminance(blended);
    const second = luminance(background);
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
  });
}
