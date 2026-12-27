import { patiently } from './patiently';

describe('patiently', () => {
  const busy = new Error('busy');

  it('tries again until the page before this one has let go of the file', async () => {
    let calls = 0;
    const opened = await patiently(
      async () => {
        if (++calls < 3) {
          throw busy;
        }
        return 'open';
      },
      () => true,
      { tries: 5, waitMs: 1 },
    );
    expect(opened).toBe('open');
    expect(calls).toBe(3);
  });

  it('gives up with the last error when another window really holds it', async () => {
    let calls = 0;
    const opening = patiently(
      async () => {
        calls++;
        throw busy;
      },
      () => true,
      { tries: 4, waitMs: 1 },
    );
    await expect(opening).rejects.toBe(busy);
    expect(calls).toBe(4);
  });

  it('does not repeat any other error', async () => {
    let calls = 0;
    const opening = patiently(
      async () => {
        calls++;
        throw new Error('no storage');
      },
      (error) => error === busy,
      { tries: 4, waitMs: 1 },
    );
    await expect(opening).rejects.toThrow('no storage');
    expect(calls).toBe(1);
  });
});
