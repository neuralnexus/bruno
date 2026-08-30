import type { Item as BrunoItem } from '@usebruno/schema-types/collection/item';
import { uuid } from '../../../utils';

export interface AppFile {
  info: {
    name?: string;
    description?: string | { content?: string } | null;
    type: 'app';
    seq?: number;
    tags?: string[];
  };
  code?: string;
}

const parseApp = (ocApp: AppFile): BrunoItem => {
  const info = ocApp.info || ({} as AppFile['info']);

  const brunoItem: BrunoItem = {
    uid: uuid(),
    type: 'app',
    seq: typeof info.seq === 'number' ? info.seq : 1,
    name: info.name || 'App',
    tags: Array.isArray(info.tags) ? info.tags : [],
    request: null,
    settings: null,
    app: { code: ocApp.code || '' },
    fileContent: null,
    root: null,
    items: [],
    examples: [],
    filename: null,
    pathname: null
  };

  // Read-only compatibility shim. stringifyApp rejects this field until older
  // Bruno App readers can retain it during a structured re-save.
  const description = typeof info.description === 'string' ? info.description : info.description?.content;
  if (description?.trim().length) {
    brunoItem.description = description;
  }

  return brunoItem;
};

export default parseApp;
