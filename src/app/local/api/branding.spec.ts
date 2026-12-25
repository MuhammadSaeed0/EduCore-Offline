import { AuditItem } from '../../core/api/models';
import { describeAudit } from '../../shared/audit';
import { backendHarness } from '../testing/backend-harness';

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function upload(bytes: Uint8Array): FormData {
  const form = new FormData();
  form.append('file', new File([bytes as BlobPart], 'logo.png'));
  return form;
}

interface Settings {
  primaryColor: string | null;
  layout: number;
  loginStyle: number;
  hasLogo: boolean;
  hasLoginImage: boolean;
  logoUrl: string | null;
  effective: { logoVersion: number | null; loginImageVersion: number | null; layout: number };
}

describe('local API: the branding editor', () => {
  it('saves one section at a time and checks colours', async () => {
    const api = await backendHarness();
    await api.setUp();

    expect((await api.get('/api/branding')).body).toMatchObject({
      primaryColor: null,
      layout: 1,
      hasLogo: false,
      advancedEnabled: true,
    });
    expect(
      (await api.put('/api/branding', { colors: { primaryColor: 'blue', accentColor: '#ffff00' } }))
        .body,
    ).toMatchObject({
      errors: { primaryColor: ['invalid_color'], accentColor: ['low_contrast'] },
    });
    expect(
      (await api.put('/api/branding', { colors: { primaryHoverColor: '#1e40af' } })).body,
    ).toMatchObject({ errors: { primaryColor: ['required'] } });
    const colors = await api.put('/api/branding', {
      colors: { primaryColor: '#1D4ED8', primaryHoverColor: null, accentColor: null },
    });
    expect(colors.body).toMatchObject({ primaryColor: '#1d4ed8' });

    // Saving another section keeps the colour.
    const general = await api.put('/api/branding', {
      general: { layout: 2, loginStyle: 2, receiptFooter: ' شكرًا لزيارتكم ' },
    });
    expect(general.body).toMatchObject({
      primaryColor: '#1d4ed8',
      layout: 2,
      loginStyle: 2,
      receiptFooter: 'شكرًا لزيارتكم',
      effective: { layout: 2 },
    });
    expect(
      (await api.put('/api/branding', { general: { layout: 1, loginStyle: 3 } })).body,
    ).toMatchObject({ errors: { loginStyle: ['missing_image'] } });
    expect(
      (await api.put('/api/branding', { textColors: { textColor: '#111111' } })).body,
    ).toMatchObject({
      errors: {
        mutedTextColor: ['required'],
        pageColor: ['required'],
        cardColor: ['required'],
        borderColor: ['required'],
      },
    });
    expect(
      (await api.put('/api/branding', { fonts: { fontSize: 30 }, shape: { radius: 40 } })).body,
    ).toMatchObject({ errors: { fontSize: ['out_of_range'], radius: ['out_of_range'] } });
    expect(
      (await api.put('/api/branding', { themes: { allowed: ['tabler'], default: 'tabler' } })).body,
    ).toMatchObject({ errors: { allowedThemes: ['platform_only'] } });

    // The top navigation needs advanced branding: kept, not applied, while it is off.
    await api.put('/api/features/advanced_branding', { enabled: false });
    expect((await api.get('/api/branding')).body).toMatchObject({
      layout: 2,
      effective: { layout: 1 },
    });
    expect(
      (await api.put('/api/branding', { general: { layout: 2, loginStyle: 1 } })).body,
    ).toMatchObject({ errors: { layout: ['not_in_plan'] } });

    // Each entry holds the part that was saved, as the server records it, so the trail can say which.
    const trail = (await api.get('/api/audit?area=settings')).body as { items: AuditItem[] };
    const looks = trail.items.filter((i) => i.action === 'settings.branding_set');
    expect(looks.map((i) => JSON.parse(i.details ?? 'null'))).toEqual([
      { General: { layout: 'TopNav', loginStyle: 'Accent', receiptFooter: 'شكرًا لزيارتكم' } },
      { Colors: { primaryColor: '#1d4ed8', primaryHoverColor: null, accentColor: null } },
    ]);
    expect(looks.map(describeAudit)).toEqual([
      'التخطيط والدخول',
      'الألوان الأساسية: \u2066#1d4ed8\u2069',
    ]);
  });

  it('lets the manager pick the ready design the centre opens in', async () => {
    const api = await backendHarness();
    await api.setUp();
    const all = ['tabler', 'brightleaf', 'urbix', 'sneat', 'shams'];
    expect((await api.get('/api/branding')).body).toMatchObject({
      themes: { allowed: all, default: 'tabler' },
    });

    for (const [chosen, code] of [
      ['neon', 'out_of_range'],
      ['', 'required'],
      [5, 'out_of_range'],
    ] as const) {
      expect((await api.put('/api/branding', { themes: { default: chosen } })).body).toMatchObject({
        errors: { defaultTheme: [code] },
      });
    }

    // Saved with the centre's own colour cleared, so the design shows as it was made.
    await api.put('/api/branding', { colors: { primaryColor: '#0e7c66' } });
    const saved = await api.put('/api/branding', {
      themes: { default: 'shams' },
      colors: { primaryColor: null, primaryHoverColor: null, accentColor: null },
    });
    expect(saved.body).toMatchObject({
      primaryColor: null,
      themes: { allowed: all, default: 'shams' },
    });
    // Every page opens in it; without the switcher it is the only one offered.
    const centre = (await api.get('/api/centre')).body as {
      branding: { themes: { allowed: string[]; default: string } };
    };
    expect(centre.branding.themes).toEqual({ allowed: ['shams'], default: 'shams' });

    const trail = (await api.get('/api/audit?area=settings')).body as { items: AuditItem[] };
    expect(describeAudit(trail.items[0])).toBe(
      'الألوان الأساسية: اللون الافتراضي، الثيمات الجاهزة: شمس',
    );
  });

  it('stores the logo and the sign-in picture, and shows them on every page', async () => {
    const api = await backendHarness();
    await api.setUp();

    expect((await api.put('/api/branding/logo', new FormData())).body).toMatchObject({
      errors: { file: ['required'] },
    });
    expect(
      (await api.put('/api/branding/logo', upload(new Uint8Array([1, 2, 3])))).body,
    ).toMatchObject({ errors: { file: ['invalid_image'] } });
    expect(
      (await api.put('/api/branding/logo', upload(new Uint8Array(200 * 1024 + 1)))).body,
    ).toMatchObject({ errors: { file: ['too_large'] } });

    const logo = (await api.put('/api/branding/logo', upload(png))).body as Settings;
    expect(logo).toMatchObject({ hasLogo: true, effective: { logoVersion: 1 } });
    expect(logo.logoUrl).toMatch(/^data:image\/png;base64,/);
    expect(
      ((await api.put('/api/branding/logo', upload(png))).body as Settings).effective.logoVersion,
    ).toBe(2);

    const centre = (await api.get('/api/centre')).body as { branding: { logoUrl: string | null } };
    expect(centre.branding.logoUrl).toBe(logo.logoUrl);
    const served = await api.get('/api/centre/logo');
    expect(served.status).toBe(200);
    expect(new Uint8Array(await (served.body as Blob).arrayBuffer())).toEqual(png);

    // The sign-in picture, then its style; removing the picture drops the style.
    await api.put('/api/branding/login-image', upload(png));
    expect(
      (await api.put('/api/branding', { general: { layout: 1, loginStyle: 3 } })).body,
    ).toMatchObject({ loginStyle: 3, effective: { loginImageVersion: 1 } });
    expect((await api.del('/api/branding/login-image')).body).toMatchObject({
      hasLoginImage: false,
      loginStyle: 2,
    });
    expect((await api.get('/api/centre/login-image')).status).toBe(404);

    expect((await api.del('/api/branding/logo')).body).toMatchObject({
      hasLogo: false,
      logoUrl: null,
    });
    expect((await api.get('/api/centre/logo')).status).toBe(404);

    const actions = await api.db.all<{ action: string }>(
      "SELECT action FROM audit_entries WHERE action LIKE 'settings.%image%' OR action LIKE 'settings.logo%' ORDER BY id",
    );
    expect(actions.map((a) => a.action)).toEqual([
      'settings.logo_set',
      'settings.logo_set',
      'settings.login_image_set',
      'settings.login_image_removed',
      'settings.logo_removed',
    ]);

    // Employees cannot change the look.
    const { lastId } = await api.db.run(
      `INSERT INTO users (full_name, email, normalized_email, role, password_hash, permissions, security_stamp, created_at)
       VALUES ('موظف','e@x.test','E@X.TEST','Employee','x',1023,'s','2026-12-24')`,
    );
    api.session.write({ userId: lastId, stamp: 's' });
    expect((await api.get('/api/branding')).status).toBe(403);
  });
});
