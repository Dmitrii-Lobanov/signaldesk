import { describe, expect, it } from 'vitest';

import {
  hasIntegrationPermission,
  type IntegrationPermission,
} from './integration.permissions.js';

describe('Integration permissions', () => {
  const managementPermissions: IntegrationPermission[] = [
    'integration.create',
    'integration.disable',
    'integration.rotate',
    'integration.test',
  ];

  const readPermissions: IntegrationPermission[] = [
    'integration.read',
    'integration.deliveries.read',
  ];

  it.each(readPermissions)('allows viewers to perform %s', (permission) => {
    expect(hasIntegrationPermission('viewer', permission)).toBe(true);
  });

  it.each(managementPermissions)(
    'denies viewers permission to perform %s',
    (permission) => {
      expect(hasIntegrationPermission('viewer', permission)).toBe(false);
    },
  );

  it.each([...readPermissions, ...managementPermissions])(
    'allows editors to perform %s',
    (permission) => {
      expect(hasIntegrationPermission('editor', permission)).toBe(true);
    },
  );
});
