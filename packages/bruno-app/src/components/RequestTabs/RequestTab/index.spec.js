import { runSaveShortcut } from './index';

describe('runSaveShortcut', () => {
  it('settles a rejected save without leaking an unhandled rejection', async () => {
    await expect(runSaveShortcut(() => Promise.reject(new Error('save failed'))))
      .resolves.toBeUndefined();
  });

  it('settles a synchronous save failure', async () => {
    await expect(runSaveShortcut(() => {
      throw new Error('save failed');
    })).resolves.toBeUndefined();
  });
});
