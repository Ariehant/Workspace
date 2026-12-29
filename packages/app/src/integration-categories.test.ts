import { INTEGRATION_CATALOG } from '@workspace/core';
import { describe, expect, it } from 'vitest';
import { CATEGORIES, categoryOf } from './integration-categories';

describe('integration categories', () => {
  it('gives every directory app one of the categories', () => {
    for (const app of INTEGRATION_CATALOG) {
      expect(CATEGORIES, app.key).toContain(categoryOf(app.key));
    }
  });

  it('knows nothing of an app outside the catalog', () => {
    expect(categoryOf('my-own-server')).toBeUndefined();
  });
});
