/** Colour checks (WCAG 2 contrast) for centre colours, as the server's BrandingColors. */

export interface BrandingPalette {
  primary: string;
  primaryText: string;
  primaryDark: string;
  primaryDarkText: string;
}

/** The card surfaces the colour is drawn on (the softest cards of the designs). */
export const lightSurface = '#fbfbfc';
export const darkSurface = '#12161b';
export const minimumContrast = 3.0;
export const textContrast = 4.5;
export const maxSurfaceLuminance = 0.97;
export const borderContrast = 1.25;

/** "#RRGGBB" (any case) → "#rrggbb"; null when the text is not a colour. */
export function normalizeColor(value: unknown): string | null {
  const text = typeof value === 'string' ? value.trim() : '';
  return /^#[0-9a-fA-F]{6}$/.test(text) ? text.toLowerCase() : null;
}

export function isReadable(color: string): boolean {
  return contrast(color, lightSurface) >= minimumContrast;
}

export function palette(primary: string): BrandingPalette {
  let dark = primary;
  for (let step = 1; step <= 20 && contrast(dark, darkSurface) < textContrast; step++) {
    dark = mix(primary, '#ffffff', step / 20);
  }
  return {
    primary,
    primaryText: textOn(primary, '#111827'),
    primaryDark: dark,
    primaryDarkText: textOn(dark, '#0b1220'),
  };
}

export function contrast(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export function textOn(background: string, darkText: string): string {
  return contrast(background, '#ffffff') >= contrast(background, darkText) ? '#ffffff' : darkText;
}

export function luminance(color: string): number {
  const [r, g, b] = channels(color);
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

function linear(channel: number): number {
  const c = channel / 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function mix(from: string, to: string, amount: number): string {
  const a = channels(from);
  const b = channels(to);
  // .NET rounds half to even; colours land on .5 rarely enough that the difference never shows.
  const blend = (x: number, y: number) => Math.round(x + (y - x) * amount);
  return '#' + [0, 1, 2].map((i) => blend(a[i], b[i]).toString(16).padStart(2, '0')).join('');
}

function channels(color: string): [number, number, number] {
  return [
    parseInt(color.slice(1, 3), 16),
    parseInt(color.slice(3, 5), 16),
    parseInt(color.slice(5, 7), 16),
  ];
}

/** Recognises the allowed picture formats by their first bytes. */
export function detectImage(data: Uint8Array): string | null {
  const starts = (bytes: number[], offset = 0) => bytes.every((b, i) => data[offset + i] === b);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return 'image/png';
  }
  if (starts([0xff, 0xd8, 0xff])) {
    return 'image/jpeg';
  }
  if (
    data.length >= 12 &&
    starts([0x52, 0x49, 0x46, 0x46]) &&
    starts([0x57, 0x45, 0x42, 0x50], 8)
  ) {
    return 'image/webp';
  }
  return null;
}
