import { BrandingPalette, palette } from './colors';
import type { RequestContext } from './context';
import { FeatureKeys, isFeatureEnabled } from './features';

export const brandingThemes = ['tabler', 'brightleaf', 'urbix', 'sneat', 'shams'] as const;
export const defaultTheme = 'tabler';

/** The stored branding row (one per centre). */
export interface BrandingRow {
  primary_color: string | null;
  layout: number;
  density: number;
  login_style: number;
  receipt_footer: string | null;
  logo_version: number | null;
  login_image_version: number | null;
  primary_hover_color: string | null;
  accent_color: string | null;
  text_color: string | null;
  muted_text_color: string | null;
  page_color: string | null;
  card_color: string | null;
  border_color: string | null;
  font: number | null;
  font_size: number | null;
  line_height: number | null;
  radius: number | null;
  shadow: number | null;
  allowed_themes: string | null;
  default_theme: string | null;
}

export interface BrandingTokens {
  primaryHoverColor: string | null;
  accentColor: string | null;
  textColor: string | null;
  mutedTextColor: string | null;
  pageColor: string | null;
  cardColor: string | null;
  borderColor: string | null;
  font: number | null;
  fontSize: number | null;
  lineHeight: number | null;
  radius: number | null;
  shadow: number | null;
}

export interface ThemeChoice {
  allowed: string[];
  default: string;
}

export interface BrandingView {
  palette: BrandingPalette | null;
  layout: number;
  density: number;
  loginStyle: number;
  logoVersion: number | null;
  loginImageVersion: number | null;
  receiptFooter: string | null;
  tokens: BrandingTokens;
  themes: ThemeChoice;
}

const blank: BrandingRow = {
  primary_color: null,
  layout: 1,
  density: 1,
  login_style: 1,
  receipt_footer: null,
  logo_version: null,
  login_image_version: null,
  primary_hover_color: null,
  accent_color: null,
  text_color: null,
  muted_text_color: null,
  page_color: null,
  card_color: null,
  border_color: null,
  font: null,
  font_size: null,
  line_height: null,
  radius: null,
  shadow: null,
  allowed_themes: null,
  default_theme: null,
};

export async function storedBranding(ctx: RequestContext): Promise<BrandingRow> {
  return (await ctx.db.get<BrandingRow>('SELECT * FROM branding WHERE id = 1')) ?? blank;
}

export function tokensOf(row: BrandingRow): BrandingTokens {
  return {
    primaryHoverColor: row.primary_hover_color,
    accentColor: row.accent_color,
    textColor: row.text_color,
    mutedTextColor: row.muted_text_color,
    pageColor: row.page_color,
    cardColor: row.card_color,
    borderColor: row.border_color,
    font: row.font,
    fontSize: row.font_size,
    lineHeight: row.line_height,
    radius: row.radius,
    shadow: row.shadow,
  };
}

/**
 * The designs offered. There is no platform here to narrow them: every design is offered, and the
 * one the manager picked (until then the first design) opens.
 */
export function storedThemes(row: BrandingRow): ThemeChoice {
  const fallback = row.default_theme ?? defaultTheme;
  const allowed = (row.allowed_themes ?? '').split(',').filter((t) => t.length > 0);
  return { allowed: allowed.length === 0 ? [...brandingThemes] : allowed, default: fallback };
}

/** What applies now: choices that need advanced branding are left out while it is off. */
export function effectiveBranding(
  row: BrandingRow,
  advanced: boolean,
  switcher: boolean,
): BrandingView {
  let loginStyle = row.login_style;
  if (loginStyle === 3 && (!advanced || row.login_image_version === null)) {
    loginStyle = 2;
  }
  const stored = storedThemes(row);
  return {
    palette: row.primary_color ? palette(row.primary_color) : null,
    layout: advanced ? row.layout : 1,
    density: row.density,
    loginStyle,
    logoVersion: row.logo_version,
    loginImageVersion: loginStyle === 3 ? row.login_image_version : null,
    receiptFooter: row.receipt_footer,
    tokens: tokensOf(row),
    themes: switcher ? stored : { allowed: [stored.default], default: stored.default },
  };
}

export async function brandingView(ctx: RequestContext): Promise<BrandingView> {
  return effectiveBranding(
    await storedBranding(ctx),
    await isFeatureEnabled(ctx, FeatureKeys.advancedBranding),
    await isFeatureEnabled(ctx, FeatureKeys.themeSwitcher),
  );
}

/** A stored picture as a `data:` URL, which a page shows with no server to ask. */
export async function imageUrl(ctx: RequestContext, kind: 1 | 2): Promise<string | null> {
  const image = await ctx.db.get<{ content_type: string; data: Uint8Array }>(
    'SELECT content_type, data FROM branding_images WHERE kind = ?',
    [kind],
  );
  if (!image) {
    return null;
  }
  let text = '';
  for (let i = 0; i < image.data.length; i += 0x8000) {
    text += String.fromCharCode(...image.data.subarray(i, i + 0x8000));
  }
  return `data:${image.content_type};base64,${btoa(text)}`;
}

/** The look as the pages apply it (the server's CentreBrandingResponse). */
export async function brandingResponse(ctx: RequestContext, view?: BrandingView) {
  const look = view ?? (await brandingView(ctx));
  return {
    primaryColor: look.palette?.primary ?? null,
    primaryText: look.palette?.primaryText ?? null,
    primaryDark: look.palette?.primaryDark ?? null,
    primaryDarkText: look.palette?.primaryDarkText ?? null,
    layout: look.layout,
    density: look.density,
    loginStyle: look.loginStyle,
    logoUrl: look.logoVersion !== null ? await imageUrl(ctx, 1) : null,
    loginImageUrl: look.loginImageVersion !== null ? await imageUrl(ctx, 2) : null,
    receiptFooter: look.receiptFooter,
    tokens: look.tokens,
    themes: look.themes,
  };
}
