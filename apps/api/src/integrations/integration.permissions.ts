import type { WorkspaceRole } from '../workspaces/workspace-membership.entity.js';

export type IntegrationPermission =
  | 'integration.read'
  | 'integration.create'
  | 'integration.disable'
  | 'integration.rotate'
  | 'integration.test'
  | 'integration.deliveries.read';

const integrationPermissions: Record<
  WorkspaceRole,
  readonly IntegrationPermission[]
> = {
  viewer: ['integration.read', 'integration.deliveries.read'],

  editor: [
    'integration.read',
    'integration.create',
    'integration.disable',
    'integration.rotate',
    'integration.test',
    'integration.deliveries.read',
  ],
};

export function hasIntegrationPermission(
  role: WorkspaceRole,
  permission: IntegrationPermission,
): boolean {
  return integrationPermissions[role]?.includes(permission) ?? false;
}
