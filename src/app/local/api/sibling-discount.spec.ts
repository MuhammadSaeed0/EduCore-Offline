import { backendHarness } from '../testing/backend-harness';
import { addGroup, addStudent, enrollIn } from '../testing/fixtures';

const rule = '/api/charges/sibling-discount';
const none = {
  kind: null,
  percentBasisPoints: null,
  amountPiasters: null,
  allSiblings: false,
};
const percent = (basisPoints: number, allSiblings = false) => ({
  ...none,
  kind: 'Percentage',
  percentBasisPoints: basisPoints,
  allSiblings,
});
const fixed = (piasters: number, allSiblings = false) => ({
  ...none,
  kind: 'Fixed',
  amountPiasters: piasters,
  allSiblings,
});

describe('local API: siblings discount', () => {
  /** Three siblings and a student alone, in a group of 333.33; the clock is at 24 December. */
  async function family(fee = 33_333) {
    const api = await backendHarness();
    await api.setUp();
    const group = await addGroup(api, { fee });
    const ids: number[] = [];
    for (const name of ['سارة', 'علي', 'منى']) {
      ids.push(await addStudent(api, name, { guardianPhone: '01222222222' }));
    }
    const alone = await addStudent(api, 'كريم', { guardianPhone: '01233333333' });
    const generate = (month = '2026-12') => api.post(`/api/charges/generate?month=${month}`);
    const charge = async (student: number, month = '2026-12') =>
      (
        (await api.get(`/api/charges?studentId=${student}&month=${month}`)).body as {
          items: { id: number; discountPiasters: number; discountReason: string | null }[];
        }
      ).items[0];
    const notice = async (student: number) =>
      (
        (await api.get(`/api/students/${student}/balance`)).body as {
          siblingDiscount: { applies: boolean; excluded: boolean; matched: unknown[] } | null;
        }
      ).siblingDiscount;
    return { api, group, ids, alone, generate, charge, notice };
  }

  it('takes the percentage off from the second sibling on, rounded down', async () => {
    const { api, group, ids, alone, generate, charge } = await family();
    for (const id of [...ids, alone]) {
      await enrollIn(api, group, id, '2026-12-01');
    }
    expect((await api.put(rule, percent(1000))).body).toEqual(percent(1000));
    await generate();
    expect(await charge(ids[0])).toMatchObject({ discountPiasters: 0, discountReason: null });
    expect(await charge(ids[1])).toMatchObject({
      discountPiasters: 3333,
      discountReason: 'خصم إخوة',
    });
    expect((await charge(ids[2])).discountPiasters).toBe(3333);
    expect((await charge(alone)).discountPiasters).toBe(0);
  });

  it('gives all siblings a fixed amount, never more than the fee', async () => {
    const { api, group, ids, generate, charge } = await family(4000);
    await enrollIn(api, group, ids[0], '2026-12-01');
    await enrollIn(api, group, ids[1], '2026-12-01');
    await api.put(rule, fixed(5000, true));
    await generate();
    expect((await charge(ids[0])).discountPiasters).toBe(4000);
    expect((await charge(ids[1])).discountPiasters).toBe(4000);
  });

  it('ranks the whole family when a month is made again, and leaves typed discounts alone', async () => {
    const { api, group, ids, generate, charge } = await family(20_000);
    await enrollIn(api, group, ids[0], '2026-12-01');
    await enrollIn(api, group, ids[1], '2026-12-01');
    await api.put(rule, percent(1000));
    await generate();
    const typed = await charge(ids[1]);
    await api.put(`/api/charges/${typed.id}/discount`, { discountPiasters: 7000, reason: 'منحة' });
    await enrollIn(api, group, ids[2], '2026-12-02');
    await generate();
    expect((await charge(ids[0])).discountPiasters).toBe(0);
    expect(await charge(ids[1])).toMatchObject({ discountPiasters: 7000, discountReason: 'منحة' });
    expect((await charge(ids[2])).discountPiasters).toBe(2000);
  });

  it('counts only active students in active groups', async () => {
    const { api, group, ids, generate, charge } = await family(20_000);
    const closed = await addGroup(api, { name: 'مغلقة', fee: 20_000 });
    await enrollIn(api, group, ids[0], '2026-12-01');
    await enrollIn(api, closed, ids[1], '2026-12-01');
    await enrollIn(api, group, ids[2], '2026-12-01');
    expect((await api.post(`/api/students/${ids[0]}/archive`)).status).toBe(200);
    expect((await api.post(`/api/groups/${closed}/archive`)).status).toBe(200);
    await api.put(rule, percent(5000, true));
    await generate();
    expect((await charge(ids[2])).discountPiasters).toBe(0);
  });

  it('shows the match on the student page, and a manager takes a student out', async () => {
    const { api, group, ids, notice } = await family();
    for (const id of ids) {
      await enrollIn(api, group, id, '2026-12-01');
    }
    expect(await notice(ids[1])).toBeNull();
    await api.put(rule, percent(1000));
    expect(await notice(ids[1])).toEqual({
      rule: percent(1000),
      applies: true,
      excluded: false,
      matched: [
        { studentId: ids[0], fullName: 'سارة' },
        { studentId: ids[2], fullName: 'منى' },
      ],
    });
    expect(await notice(ids[0])).toMatchObject({ applies: false });

    const out = await api.put(`/api/students/${ids[0]}/sibling-discount`, { excluded: true });
    expect(out).toMatchObject({ status: 200, body: { excluded: true } });
    expect(await notice(ids[0])).toMatchObject({ applies: false, excluded: true, matched: [] });
    expect(await notice(ids[1])).toMatchObject({ applies: false });
    expect(await notice(ids[2])).toMatchObject({ applies: true });
    expect((await api.put('/api/students/999/sibling-discount', { excluded: true })).status).toBe(
      404,
    );
    const entries = await api.db.all<{ details: string }>(
      "SELECT details FROM audit_entries WHERE action = 'charges.sibling_discount_student_set'",
    );
    expect(entries.map((e) => JSON.parse(e.details))).toEqual([{ name: 'سارة', excluded: true }]);
  });

  it('checks the rule, and records it only when it changes', async () => {
    const { api } = await family();
    expect((await api.get(rule)).body).toEqual(none);
    for (const bad of [
      percent(0),
      percent(10_001),
      fixed(0),
      fixed(2_000_000_000),
      { kind: 'Percentage' },
      { kind: 'Other' },
    ]) {
      expect((await api.put(rule, bad)).status).toBe(400);
    }
    await api.put(rule, fixed(2500, true));
    await api.put(rule, fixed(2500, true));
    expect((await api.get(rule)).body).toEqual(fixed(2500, true));
    expect((await api.put(rule, { kind: null, allSiblings: true })).body).toEqual(none);
    const entries = await api.db.all(
      "SELECT id FROM audit_entries WHERE action = 'charges.sibling_discount_set'",
    );
    expect(entries.length).toBe(2);
  });
});
