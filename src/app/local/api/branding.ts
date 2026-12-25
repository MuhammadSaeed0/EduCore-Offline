import {
  borderContrast,
  contrast,
  detectImage,
  isReadable,
  luminance,
  maxSurfaceLuminance,
  normalizeColor,
  palette,
  textContrast,
} from './colors';
import {
  brandingThemes,
  effectiveBranding,
  imageUrl,
  storedBranding,
  storedThemes,
  tokensOf,
  type BrandingRow,
} from './branding-view';
import type { RequestContext } from './context';
import { FeatureKeys, isFeatureEnabled } from './features';
import { ApiResponse, file, notFound } from './http';
import { bodyOf, optionalText } from './input';
import { ErrorCodes, Result, Results, ValidationErrors, fromResult } from './result';
import { Roles, Router } from './router';

/**
 * The centre's look, as the server's BrandingService: colour, layout, sign-in page, fonts, shape,
 * the logo and the sign-in picture, saved one section at a time. The top navigation and the
 * sign-in picture need the advanced branding feature; choices outside it are kept, not applied.
 */

export const BrandingLimits = {
  receiptFooter: 150,
  logoBytes: 200 * 1024,
  loginImageBytes: 1024 * 1024,
  minFontSize: 13,
  maxFontSize: 18,
  minLineHeight: 130,
  maxLineHeight: 190,
  maxRadius: 16,
};

const Layout = { sidebar: 1, topNav: 2 };
const LoginStyle = { plain: 1, accent: 2, image: 3 };
const layoutNames: Record<number, string> = { 1: 'Sidebar', 2: 'TopNav' };
const loginStyleNames: Record<number, string> = { 1: 'Plain', 2: 'Accent', 3: 'Image' };
const densityNames: Record<number, string> = { 1: 'Comfortable', 2: 'Compact' };
const fontNames: Record<number, string> = { 1: 'PlexArabic', 2: 'System' };
const shadowNames: Record<number, string> = { 1: 'None', 2: 'Soft', 3: 'Medium' };

type ImageKind = 1 | 2;
const imageKinds: Record<string, ImageKind> = { logo: 1, 'login-image': 2 };

/** What the centre chose, for the settings form, plus what applies now. */
async function settings(ctx: RequestContext) {
  const row = await storedBranding(ctx);
  const advanced = await isFeatureEnabled(ctx, FeatureKeys.advancedBranding);
  const switcher = await isFeatureEnabled(ctx, FeatureKeys.themeSwitcher);
  return {
    primaryColor: row.primary_color,
    layout: row.layout,
    density: row.density,
    loginStyle: row.login_style,
    receiptFooter: row.receipt_footer,
    hasLogo: row.logo_version !== null,
    hasLoginImage: row.login_image_version !== null,
    advancedEnabled: advanced,
    effective: effectiveBranding(row, advanced, switcher),
    tokens: tokensOf(row),
    themes: storedThemes(row),
    themeSwitcherEnabled: switcher,
    // This copy has no server to fetch pictures from: the editor shows them from these.
    logoUrl: row.logo_version !== null ? await imageUrl(ctx, 1) : null,
    loginImageUrl: row.login_image_version !== null ? await imageUrl(ctx, 2) : null,
  };
}

/** "#rrggbb" or null for empty; adds invalid_color for anything else. */
function color(value: unknown, field: string, errors: ValidationErrors): string | null {
  if (value === null || value === undefined || (typeof value === 'string' && !value.trim())) {
    return null;
  }
  const normalized = normalizeColor(value);
  if (normalized === null) {
    errors.add(field, ErrorCodes.invalidColor);
  }
  return normalized;
}

/** A whole number, null when absent; adds out_of_range for anything else. */
function wholeOrNull(value: unknown, field: string, errors: ValidationErrors): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    errors.add(field, ErrorCodes.outOfRange);
    return null;
  }
  return value;
}

/** A value of a numbered choice; null when absent. */
function choice(
  value: unknown,
  names: Record<number, string>,
  field: string,
  errors: ValidationErrors,
): number | null {
  const n = wholeOrNull(value, field, errors);
  if (n !== null && !(n in names)) {
    errors.add(field, ErrorCodes.outOfRange);
  }
  return n;
}

interface Sections {
  general?: { layout: number; loginStyle: number; footer: string | null };
  colors?: { primary: string | null; hover: string | null; accent: string | null };
  textColorsGiven: boolean;
  textColors: {
    text: string;
    muted: string;
    page: string;
    card: string;
    border: string;
  } | null;
  fonts?: { font: number | null; fontSize: number | null; lineHeight: number | null };
  shape?: { radius: number | null; density: number; shadow: number | null };
  /** The design the centre opens in. */
  theme?: string;
}

/** The manager's pick of a ready design; the list itself is not the manager's to change. */
function readTheme(input: Record<string, unknown>, errors: ValidationErrors): string {
  if (input['allowed'] !== undefined && input['allowed'] !== null) {
    errors.add('allowedThemes', ErrorCodes.platformOnly);
  }
  const value = input['default'];
  const chosen = typeof value === 'string' ? value.trim() : value == null ? '' : null;
  if (chosen === '') {
    errors.add('defaultTheme', ErrorCodes.required);
  } else if (chosen === null || !(brandingThemes as readonly string[]).includes(chosen)) {
    errors.add('defaultTheme', ErrorCodes.outOfRange);
  }
  return chosen ?? '';
}

function readColors(input: Record<string, unknown>, errors: ValidationErrors) {
  const primary = color(input['primaryColor'], 'primaryColor', errors);
  const hover = color(input['primaryHoverColor'], 'primaryHoverColor', errors);
  const accent = color(input['accentColor'], 'accentColor', errors);
  if (primary !== null && !isReadable(primary)) {
    errors.add('primaryColor', ErrorCodes.lowContrast);
  }
  if (hover !== null) {
    if (primary === null) {
      // The hover shade goes with the centre's own colour; the design's colour has its own.
      const given = input['primaryColor'];
      if (given === null || given === undefined || (typeof given === 'string' && !given.trim())) {
        errors.add('primaryColor', ErrorCodes.required);
      }
    } else if (contrast(palette(primary).primaryText, hover) < textContrast) {
      // The button text stays the same under the pointer, so it must read on the hover shade too.
      errors.add('primaryHoverColor', ErrorCodes.lowContrast);
    }
  }
  if (accent !== null && !isReadable(accent)) {
    errors.add('accentColor', ErrorCodes.lowContrast);
  }
  return { primary, hover, accent };
}

function readTextColors(input: Record<string, unknown>, errors: ValidationErrors) {
  const own = new ValidationErrors();
  const text = color(input['textColor'], 'textColor', own);
  const muted = color(input['mutedTextColor'], 'mutedTextColor', own);
  const page = color(input['pageColor'], 'pageColor', own);
  const card = color(input['cardColor'], 'cardColor', own);
  const border = color(input['borderColor'], 'borderColor', own);
  const all: [string, string | null][] = [
    ['textColor', text],
    ['mutedTextColor', muted],
    ['pageColor', page],
    ['cardColor', card],
    ['borderColor', border],
  ];
  const done = (result: Sections['textColors']) => {
    for (const [field, codes] of Object.entries(own.toRecord())) {
      codes.forEach((code) => errors.add(field, code));
    }
    return result;
  };
  if (all.every(([, v]) => v === null) || own.any) {
    return done(null);
  }
  // A partial set would mix with whichever design is in use and could not be checked.
  for (const [field] of all.filter(([, v]) => v === null)) {
    own.add(field, ErrorCodes.required);
  }
  if (own.any) {
    return done(null);
  }
  for (const [field, surface] of [
    ['pageColor', page!],
    ['cardColor', card!],
  ]) {
    if (luminance(surface) > maxSurfaceLuminance) {
      own.add(field, ErrorCodes.tooBright);
    }
  }
  for (const [field, ink] of [
    ['textColor', text!],
    ['mutedTextColor', muted!],
  ]) {
    if (contrast(ink, card!) < textContrast || contrast(ink, page!) < textContrast) {
      own.add(field, ErrorCodes.lowContrast);
    }
  }
  if (contrast(border!, card!) < borderContrast || luminance(border!) >= luminance(page!)) {
    own.add('borderColor', ErrorCodes.lowContrast);
  }
  return done(
    own.any ? null : { text: text!, muted: muted!, page: page!, card: card!, border: border! },
  );
}

function readSections(body: unknown, advanced: boolean, errors: ValidationErrors): Sections {
  const input = bodyOf(body);
  const section = (key: string) => {
    const value = input[key];
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  };
  const sections: Sections = { textColorsGiven: false, textColors: null };

  const general = section('general');
  if (general) {
    const layout = choice(general['layout'], layoutNames, 'layout', errors) ?? Layout.sidebar;
    const loginStyle =
      choice(general['loginStyle'], loginStyleNames, 'loginStyle', errors) ?? LoginStyle.plain;
    const footer = optionalText(
      general['receiptFooter'],
      BrandingLimits.receiptFooter,
      'receiptFooter',
      errors,
    );
    if (!advanced && layout === Layout.topNav) {
      errors.add('layout', ErrorCodes.notInPlan);
    }
    if (!advanced && loginStyle === LoginStyle.image) {
      errors.add('loginStyle', ErrorCodes.notInPlan);
    }
    sections.general = { layout, loginStyle, footer };
  }
  const colors = section('colors');
  if (colors) {
    sections.colors = readColors(colors, errors);
  }
  const textColors = section('textColors');
  if (textColors) {
    sections.textColorsGiven = true;
    sections.textColors = readTextColors(textColors, errors);
  }
  const fonts = section('fonts');
  if (fonts) {
    const font = choice(fonts['font'], fontNames, 'font', errors);
    const fontSize = wholeOrNull(fonts['fontSize'], 'fontSize', errors);
    if (
      fontSize !== null &&
      (fontSize < BrandingLimits.minFontSize || fontSize > BrandingLimits.maxFontSize)
    ) {
      errors.add('fontSize', ErrorCodes.outOfRange);
    }
    const lineHeight = wholeOrNull(fonts['lineHeight'], 'lineHeight', errors);
    if (
      lineHeight !== null &&
      (lineHeight < BrandingLimits.minLineHeight || lineHeight > BrandingLimits.maxLineHeight)
    ) {
      errors.add('lineHeight', ErrorCodes.outOfRange);
    }
    sections.fonts = { font, fontSize, lineHeight };
  }
  const shape = section('shape');
  if (shape) {
    const radius = wholeOrNull(shape['radius'], 'radius', errors);
    if (radius !== null && (radius < 0 || radius > BrandingLimits.maxRadius)) {
      errors.add('radius', ErrorCodes.outOfRange);
    }
    const density = choice(shape['density'], densityNames, 'density', errors) ?? 1;
    const shadow = choice(shape['shadow'], shadowNames, 'shadow', errors);
    sections.shape = { radius, density, shadow };
  }
  const themes = section('themes');
  if (themes) {
    sections.theme = readTheme(themes, errors);
  }
  return sections;
}

/** The branding row, made on the first save. */
async function ensureRow(ctx: RequestContext): Promise<BrandingRow> {
  await ctx.db.run(
    'INSERT INTO branding (id, created_at) VALUES (1, ?) ON CONFLICT (id) DO NOTHING',
    [ctx.clock.now()],
  );
  return storedBranding(ctx);
}

async function update(ctx: RequestContext, body: unknown): Promise<Result<unknown>> {
  const errors = new ValidationErrors();
  const advanced = await isFeatureEnabled(ctx, FeatureKeys.advancedBranding);
  const s = readSections(body, advanced, errors);
  if (errors.any) {
    return Results.invalidMany(errors);
  }
  const row = await ensureRow(ctx);
  if (s.general?.loginStyle === LoginStyle.image && row.login_image_version === null) {
    return Results.invalid('loginStyle', ErrorCodes.missingImage);
  }
  const themes = storedThemes(row);
  if (s.theme !== undefined && !themes.allowed.includes(s.theme)) {
    return Results.invalid('defaultTheme', ErrorCodes.notAllowed);
  }

  const sets: string[] = [];
  const args: (string | number | null)[] = [];
  const set = (column: string, value: string | number | null) => {
    sets.push(`${column} = ?`);
    args.push(value);
  };
  const changed: Record<string, unknown> = {};
  if (s.general) {
    set('layout', s.general.layout);
    set('login_style', s.general.loginStyle);
    set('receipt_footer', s.general.footer);
    changed['General'] = {
      layout: layoutNames[s.general.layout],
      loginStyle: loginStyleNames[s.general.loginStyle],
      receiptFooter: s.general.footer,
    };
  }
  if (s.colors) {
    set('primary_color', s.colors.primary);
    set('primary_hover_color', s.colors.hover);
    set('accent_color', s.colors.accent);
    changed['Colors'] = {
      primaryColor: s.colors.primary,
      primaryHoverColor: s.colors.hover,
      accentColor: s.colors.accent,
    };
  }
  if (s.textColorsGiven) {
    const t = s.textColors;
    set('text_color', t?.text ?? null);
    set('muted_text_color', t?.muted ?? null);
    set('page_color', t?.page ?? null);
    set('card_color', t?.card ?? null);
    set('border_color', t?.border ?? null);
    changed['TextColors'] = t
      ? {
          textColor: t.text,
          mutedTextColor: t.muted,
          pageColor: t.page,
          cardColor: t.card,
          borderColor: t.border,
        }
      : null;
  }
  if (s.fonts) {
    set('font', s.fonts.font);
    set('font_size', s.fonts.fontSize);
    set('line_height', s.fonts.lineHeight);
    changed['Fonts'] = {
      font: s.fonts.font === null ? null : fontNames[s.fonts.font],
      fontSize: s.fonts.fontSize,
      lineHeight: s.fonts.lineHeight,
    };
  }
  if (s.shape) {
    set('radius', s.shape.radius);
    set('density', s.shape.density);
    set('shadow', s.shape.shadow);
    changed['Shape'] = {
      radius: s.shape.radius,
      density: densityNames[s.shape.density],
      shadow: s.shape.shadow === null ? null : shadowNames[s.shape.shadow],
    };
  }
  if (s.theme !== undefined) {
    set('default_theme', s.theme);
    changed['Themes'] = { allowed: themes.allowed, default: s.theme };
  }
  if (sets.length > 0) {
    set('updated_at', ctx.clock.now());
    await ctx.db.run(`UPDATE branding SET ${sets.join(', ')} WHERE id = 1`, args);
    await ctx.audit('settings.branding_set', 'branding', null, changed);
  }
  return Results.ok(await settings(ctx));
}

async function bytesOf(body: unknown): Promise<Uint8Array | null> {
  let part: unknown = body;
  if (body instanceof FormData) {
    part = body.get('file');
  }
  if (part instanceof Blob) {
    return new Uint8Array(await part.arrayBuffer());
  }
  return part instanceof Uint8Array ? part : null;
}

/** Stores a new logo or sign-in picture. The format is read from the bytes themselves. */
async function setImage(
  ctx: RequestContext,
  kind: ImageKind,
  body: unknown,
): Promise<Result<unknown>> {
  const data = await bytesOf(body);
  if (!data || data.length === 0) {
    return Results.invalid('file', ErrorCodes.required);
  }
  if (data.length > (kind === 1 ? BrandingLimits.logoBytes : BrandingLimits.loginImageBytes)) {
    return Results.invalid('file', ErrorCodes.tooLarge);
  }
  const contentType = detectImage(data);
  if (contentType === null) {
    return Results.invalid('file', ErrorCodes.invalidImage);
  }
  if (kind === 2 && !(await isFeatureEnabled(ctx, FeatureKeys.advancedBranding))) {
    return Results.invalid('file', ErrorCodes.notInPlan);
  }
  await ensureRow(ctx);
  await ctx.db.run(
    `INSERT INTO branding_images (kind, content_type, data) VALUES (?, ?, ?)
     ON CONFLICT (kind) DO UPDATE SET content_type = excluded.content_type, data = excluded.data`,
    [kind, contentType, data],
  );
  const column = kind === 1 ? 'logo_version' : 'login_image_version';
  await ctx.db.run(
    `UPDATE branding SET ${column} = COALESCE(${column}, 0) + 1, updated_at = ? WHERE id = 1`,
    [ctx.clock.now()],
  );
  await ctx.audit(kind === 1 ? 'settings.logo_set' : 'settings.login_image_set', 'image', null, {
    contentType,
    bytes: data.length,
  });
  return Results.ok(await settings(ctx));
}

/** Removes the logo or sign-in picture; removing the sign-in picture also drops its style. */
async function removeImage(ctx: RequestContext, kind: ImageKind): Promise<Result<unknown>> {
  const removed = await ctx.db.run('DELETE FROM branding_images WHERE kind = ?', [kind]);
  if (removed.changes > 0) {
    await ensureRow(ctx);
    await ctx.db.run(
      kind === 1
        ? 'UPDATE branding SET logo_version = NULL, updated_at = ? WHERE id = 1'
        : `UPDATE branding SET login_image_version = NULL,
             login_style = CASE WHEN login_style = 3 THEN 2 ELSE login_style END,
             updated_at = ? WHERE id = 1`,
      [ctx.clock.now()],
    );
    await ctx.audit(
      kind === 1 ? 'settings.logo_removed' : 'settings.login_image_removed',
      'image',
      null,
    );
  }
  return Results.ok(await settings(ctx));
}

/** The stored picture as a file, while it applies (the sign-in picture only in its style). */
async function servedImage(ctx: RequestContext, kind: ImageKind): Promise<ApiResponse> {
  const view = effectiveBranding(
    await storedBranding(ctx),
    await isFeatureEnabled(ctx, FeatureKeys.advancedBranding),
    false,
  );
  const version = kind === 1 ? view.logoVersion : view.loginImageVersion;
  const image =
    version === null
      ? undefined
      : await ctx.db.get<{ content_type: string; data: Uint8Array }>(
          'SELECT content_type, data FROM branding_images WHERE kind = ?',
          [kind],
        );
  if (!image) {
    return notFound();
  }
  const response = file(
    new Blob([image.data as BlobPart], { type: image.content_type }),
    kind === 1 ? 'logo' : 'login-image',
  );
  return { ...response, headers: { 'Content-Type': image.content_type } };
}

export function brandingRoutes(router: Router): void {
  const manager = { roles: Roles.manager };
  router.get('/api/branding', manager, async (ctx) => ({ status: 200, body: await settings(ctx) }));
  router.put('/api/branding', manager, async (ctx, _p, req) =>
    fromResult(await update(ctx, req.body)),
  );
  for (const [path, kind] of Object.entries(imageKinds)) {
    router.put(`/api/branding/${path}`, manager, async (ctx, _p, req) =>
      fromResult(await setImage(ctx, kind, req.body)),
    );
    router.delete(`/api/branding/${path}`, manager, async (ctx) =>
      fromResult(await removeImage(ctx, kind)),
    );
    router.get(`/api/centre/${path}`, { anonymous: true }, (ctx) => servedImage(ctx, kind));
  }
}
