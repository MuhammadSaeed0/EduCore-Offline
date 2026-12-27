import { poolOptions } from './pool-options';

describe('poolOptions', () => {
  it('never lets a failed open delete the data', () => {
    expect(poolOptions.preserveOnInitFailure).toBe(true);
  });
});
