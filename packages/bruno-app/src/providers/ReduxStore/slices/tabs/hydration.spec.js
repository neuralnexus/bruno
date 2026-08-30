import { cancelTabHydration, startTabHydration } from './hydration';

describe('tab hydration lifecycle actions', () => {
  it('creates provider-owned unique tokens when callers do not supply one', () => {
    const first = startTabHydration({ collectionUid: 'collection' });
    const second = startTabHydration({ collectionUid: 'collection' });

    expect(first.payload.token).toEqual(expect.any(String));
    expect(second.payload.token).toEqual(expect.any(String));
    expect(second.payload.token).not.toBe(first.payload.token);
  });

  it('preserves an explicit lifecycle token for cancellation', () => {
    const start = startTabHydration({ collectionUid: 'collection', token: 'migration-1' });
    const cancel = cancelTabHydration(start.payload);

    expect(cancel.payload).toEqual({ collectionUid: 'collection', token: 'migration-1' });
  });
});
