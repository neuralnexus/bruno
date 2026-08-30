const {
  getCollectionWorkspaces,
  resolveCollectionWorkspaceCapability,
  resolveProcessEnvVars
} = require('../../store/process-env');
const { normalizePathForUid } = require('../../utils/common');

const CAPABILITY_ONLY_FIELDS = [
  'canonicalPath',
  'dev',
  'ino',
  'isDefault',
  'type',
  'workspaceCapability'
];

const normalizeWorkspaceReference = (workspaceContext) => {
  if (typeof workspaceContext === 'string') {
    return workspaceContext === 'default'
      ? { workspaceUid: 'default' }
      : { workspacePath: workspaceContext };
  }

  if (!workspaceContext || typeof workspaceContext !== 'object' || Array.isArray(workspaceContext)) {
    throw new Error('Workspace context must be a path or UID reference');
  }
  if (CAPABILITY_ONLY_FIELDS.some((field) => Object.hasOwn(workspaceContext, field))) {
    throw new Error('Renderer-provided workspace capabilities are not accepted');
  }

  const { workspacePath, workspacePathname, workspaceUid } = workspaceContext;
  if (workspacePath !== undefined && workspacePathname !== undefined) {
    if (typeof workspacePath !== 'string'
      || typeof workspacePathname !== 'string'
      || normalizePathForUid(workspacePath) !== normalizePathForUid(workspacePathname)) {
      throw new Error('Workspace path references do not match');
    }
  }

  const resolvedWorkspacePath = workspacePath ?? workspacePathname;
  if (resolvedWorkspacePath === undefined && workspaceUid === undefined) {
    throw new Error('Workspace context must include a workspace path or UID');
  }

  return {
    ...(resolvedWorkspacePath !== undefined ? { workspacePath: resolvedWorkspacePath } : {}),
    ...(workspaceUid !== undefined ? { workspaceUid } : {})
  };
};

const getOnlyRegisteredWorkspaceReference = (collectionUid) => {
  const capabilities = getCollectionWorkspaces(collectionUid);
  if (capabilities.length === 0) {
    throw new Error('Collection has no registered workspace context');
  }
  if (capabilities.length > 1) {
    throw new Error('Workspace context is required for a collection registered to multiple workspaces');
  }

  const [capability] = capabilities;
  return capability.workspacePath
    ? {
        workspacePath: capability.workspacePath,
        ...(capability.workspaceUid ? { workspaceUid: capability.workspaceUid } : {})
      }
    : { workspaceUid: capability.workspaceUid };
};

const resolveRequestProcessEnv = (collectionUid, workspaceContext) => {
  const workspaceReference = workspaceContext === undefined || workspaceContext === null
    ? getOnlyRegisteredWorkspaceReference(collectionUid)
    : normalizeWorkspaceReference(workspaceContext);
  const workspaceCapability = resolveCollectionWorkspaceCapability(collectionUid, workspaceReference);

  return {
    workspaceCapability,
    processEnvVars: resolveProcessEnvVars(collectionUid, workspaceCapability)
  };
};

module.exports = {
  normalizeWorkspaceReference,
  resolveRequestProcessEnv
};
