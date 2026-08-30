import { createAction, nanoid } from '@reduxjs/toolkit';

export const startTabHydration = createAction(
  'tabs/startTabHydration',
  ({ collectionUid, token = nanoid() } = {}) => ({
    payload: { collectionUid, token }
  })
);

export const cancelTabHydration = createAction('tabs/cancelTabHydration');
