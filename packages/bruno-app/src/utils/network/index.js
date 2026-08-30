import {
  areFileSystemPathsEqual,
  getCollectionTaskScope
} from 'providers/ReduxStore/middlewares/tasks/utils';
import { getWorkspaceSwitchGeneration } from 'providers/ReduxStore/workspace-switch-generation';
import { getFileSystemPathKey } from 'utils/common/path';

export const getActiveWorkspaceContext = (state) => {
  const workspaceUid = state?.workspaces?.activeWorkspaceUid;
  if (typeof workspaceUid !== 'string' || !workspaceUid) {
    throw new Error('Active workspace context is required to execute a request');
  }

  const activeWorkspace = state.workspaces?.workspaces?.find((workspace) => workspace.uid === workspaceUid);
  return {
    workspaceUid,
    ...(typeof activeWorkspace?.pathname === 'string' && activeWorkspace.pathname
      ? { workspacePathname: activeWorkspace.pathname }
      : {})
  };
};

const requireWorkspaceContext = (workspaceContext) => {
  if (typeof workspaceContext?.workspaceUid !== 'string' || !workspaceContext.workspaceUid) {
    throw new Error('Active workspace context is required to execute a request');
  }
  if (workspaceContext.workspacePathname !== undefined
    && (typeof workspaceContext.workspacePathname !== 'string' || !workspaceContext.workspacePathname)) {
    throw new Error('Active workspace context is invalid');
  }

  return workspaceContext;
};

export const getActiveWsConnectionContext = (state, collection) => {
  const workspaceContext = getActiveWorkspaceContext(state);
  const collectionScope = getCollectionTaskScope(state, collection);

  return {
    ...workspaceContext,
    switchGeneration: getWorkspaceSwitchGeneration(),
    collectionUid: collection.uid,
    collectionPathname: collectionScope.collectionPathname,
    mountGeneration: collectionScope.mountGeneration
  };
};

const wsConnectionOwners = new Map();
const wsConnectionLocks = new Map();

const createStaleWsContextError = () => new Error('WebSocket connection context became stale');

const requireWsConnectionContext = (item, collection, workspaceContext) => {
  const context = requireWorkspaceContext(workspaceContext);
  const hasValidMountGeneration = typeof context.mountGeneration === 'string'
    ? Boolean(context.mountGeneration)
    : Number.isSafeInteger(context.mountGeneration);
  if (!Number.isSafeInteger(context.switchGeneration)
    || context.collectionUid !== collection?.uid
    || !areFileSystemPathsEqual(context.collectionPathname, collection?.pathname)
    || !hasValidMountGeneration
    || !item?.uid) {
    throw new Error('WebSocket connection requires a verified workspace and collection session');
  }

  return {
    context,
    scopeKey: JSON.stringify([
      item.uid,
      context.workspaceUid,
      getFileSystemPathKey(context.workspacePathname) || context.workspacePathname || null,
      context.switchGeneration,
      context.collectionUid,
      getFileSystemPathKey(context.collectionPathname),
      typeof context.mountGeneration === 'string'
        ? getFileSystemPathKey(context.mountGeneration) || context.mountGeneration
        : context.mountGeneration
    ])
  };
};

const isWsConnectionContextCurrent = (scope) => (
  scope.context.switchGeneration === getWorkspaceSwitchGeneration()
);

const withWsConnectionLock = (requestId, operation) => {
  const previous = wsConnectionLocks.get(requestId) || Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  wsConnectionLocks.set(requestId, current);
  return current.finally(() => {
    if (wsConnectionLocks.get(requestId) === current) {
      wsConnectionLocks.delete(requestId);
    }
  });
};

const invokeCloseWsConnection = async (requestId) => {
  const result = await window.ipcRenderer.invoke('renderer:ws:close-connection', requestId);
  if (result?.success === false) {
    throw new Error(result.error || 'Failed to close WebSocket connection');
  }
  wsConnectionOwners.delete(requestId);
  return result;
};

const rejectStaleWsConnectionContext = async (requestId, scope) => {
  const owner = wsConnectionOwners.get(requestId);
  if (!owner || owner.scopeKey === scope.scopeKey) {
    await invokeCloseWsConnection(requestId).catch(() => {});
  }
  throw createStaleWsContextError();
};

export const sendNetworkRequest = async (item, collection, environment, runtimeVariables, workspaceContext) => {
  return new Promise((resolve, reject) => {
    if (['http-request', 'graphql-request'].includes(item.type)) {
      sendHttpRequest(item, collection, environment, runtimeVariables, workspaceContext)
        .then((response) => {
          // if there is an error, we return the response object as is
          if (response?.error) {
            resolve(response);
          }

          resolve({
            state: 'success',
            data: response.data,
            // Note that the Buffer is encoded as a base64 string, because Buffers / TypedArrays are not allowed in the redux store
            dataBuffer: response.dataBuffer,
            headers: response.headers,
            size: response.size,
            status: response.status,
            statusText: response.statusText,
            duration: response.duration,
            timeline: response.timeline,
            stream: response.stream,
            requestSent: response.requestSent
          });
        })
        .catch((err) => reject(err));
    }
  });
};

export const sendGrpcRequest = async (item, collection, environment, runtimeVariables, workspaceContext) => {
  return new Promise((resolve, reject) => {
    startGrpcRequest(item, collection, environment, runtimeVariables, workspaceContext)
      .then((initialState) => {
        // Return an initial state object to update the UI
        // The real response data will be handled by event listeners
        resolve({
          ...initialState,
          timeline: []
        });
      })
      .catch((err) => reject(err));
  });
};

const sendHttpRequest = async (item, collection, environment, runtimeVariables, workspaceContext) => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;
    const context = requireWorkspaceContext(workspaceContext);

    ipcRenderer
      .invoke('send-http-request', item, collection, environment, runtimeVariables, context)
      .then(resolve)
      .catch(reject);
  });
};

export const sendCollectionOauth2Request = async (collection, environment, runtimeVariables) => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;
    resolve({});
  });
};

export const fetchGqlSchema = async (endpoint, environment, request, collection, workspaceContext) => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;
    const context = requireWorkspaceContext(workspaceContext);

    ipcRenderer.invoke('fetch-gql-schema', endpoint, environment, request, collection, context).then(resolve).catch(reject);
  });
};

export const cancelNetworkRequest = async (cancelTokenUid) => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;

    ipcRenderer.invoke('cancel-http-request', cancelTokenUid).then(resolve).catch(reject);
  });
};

export const startGrpcRequest = async (item, collection, environment, runtimeVariables, workspaceContext) => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;
    const request = item.draft ? item.draft : item;
    const context = requireWorkspaceContext(workspaceContext);

    ipcRenderer.invoke('grpc:start-connection', {
      request,
      collection,
      environment,
      runtimeVariables,
      workspaceContext: context
    })
      .then(() => {
        resolve();
      })
      .catch((err) => {
        reject(err);
      });
  });
};

/**
 * Sends a message to an existing gRPC stream
 * @param {string} requestId - The request ID to send a message to
 * @param {Object} message - The message to send
 * @returns {Promise<Object>} - The result of the send operation
 */
export const sendGrpcMessage = async (item, collectionUid, message) => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;
    ipcRenderer.invoke('grpc:send-message', item.uid, collectionUid, message)
      .then(resolve)
      .catch(reject);
  });
};

/**
 * Cancels a running gRPC request
 * @param {string} requestId - The request ID to cancel
 * @returns {Promise<Object>} - The result of the cancel operation
 */
export const cancelGrpcRequest = async (requestId) => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;
    ipcRenderer.invoke('grpc:cancel', requestId)
      .then(resolve)
      .catch(reject);
  });
};

/**
 * Ends a gRPC streaming request (client-streaming or bidirectional)
 * @param {string} requestId - The request ID to end
 * @returns {Promise<Object>} - The result of the end operation
 */
export const endGrpcStream = async (requestId) => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;
    ipcRenderer.invoke('grpc:end', requestId)
      .then(resolve)
      .catch(reject);
  });
};

export const loadGrpcMethodsFromProtoFile = async (filePath, collection = null) => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;

    ipcRenderer.invoke('grpc:load-methods-proto', { filePath, collection }).then(resolve).catch(reject);
  });
};

export const cancelGrpcConnection = async (connectionId) => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;
    ipcRenderer.invoke('grpc:cancel-request', { requestId: connectionId }).then(resolve).catch(reject);
  });
};

export const endGrpcConnection = async (connectionId) => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;
    ipcRenderer.invoke('grpc:end-request', { requestId: connectionId }).then(resolve).catch(reject);
  });
};

/**
 * Check if a gRPC connection is active
 * @param {string} connectionId - The connection ID to check
 * @returns {Promise<boolean>} - Whether the connection is active
 */
export const isGrpcConnectionActive = async (connectionId) => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;
    ipcRenderer.invoke('grpc:is-connection-active', connectionId)
      .then((response) => {
        if (response.success) {
          resolve(response.isActive);
        } else {
          // If there was an error, assume the connection is not active
          console.error('Error checking connection status:', response.error);
          resolve(false);
        }
      })
      .catch((err) => {
        console.error('Failed to check connection status:', err);
        // On error, assume the connection is not active
        resolve(false);
      });
  });
};

/**
 * Generates a sample gRPC message for a method
 * @param {string} methodPath - The full gRPC method path
 * @param {string|null} existingMessage - Optional existing message JSON string to use as a template
 * @param {Object} options - Additional options for message generation
 * @returns {Promise<Object>} The generated sample message or error
 */
export const generateGrpcSampleMessage = async (methodPath, existingMessage = null, options = {}) => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;

    ipcRenderer.invoke('grpc:generate-sample-message', {
      methodPath,
      existingMessage,
      options
    })
      .then(resolve)
      .catch(reject);
  });
};

const connectWsWithoutLock = async (item, collection, environment, runtimeVariables, options, workspaceContext) => {
  const initialState = await startWsConnectionWithoutLock(
    item,
    collection,
    environment,
    runtimeVariables,
    options,
    workspaceContext
  );
  return {
    ...initialState,
    timeline: []
  };
};

export const connectWS = async (item, collection, environment, runtimeVariables, options, workspaceContext) => (
  withWsConnectionLock(item.uid, () => connectWsWithoutLock(
    item,
    collection,
    environment,
    runtimeVariables,
    options,
    workspaceContext
  ))
);

/**
 * Connect only when there is no live or in-flight socket.
 * While CONNECTING, callers should just queueMessage — open flushes the queue.
 * While DISCONNECTING, wait for close to finish then open a fresh connection.
 */
export const ensureWsConnection = async (item, collection, environment, runtimeVariables, workspaceContext) => {
  const scope = requireWsConnectionContext(item, collection, workspaceContext);
  return withWsConnectionLock(item.uid, async () => {
    if (!isWsConnectionContextCurrent(scope)) {
      return rejectStaleWsConnectionContext(item.uid, scope);
    }

    let { status } = await getWsConnectionStatus(item.uid);
    if (!isWsConnectionContextCurrent(scope)) {
      return rejectStaleWsConnectionContext(item.uid, scope);
    }

    const owner = wsConnectionOwners.get(item.uid);
    const hasLiveConnection = status === 'connected' || status === 'connecting';
    if (hasLiveConnection && owner?.scopeKey === scope.scopeKey) {
      return;
    }

    if (status === 'disconnecting' || hasLiveConnection) {
      await invokeCloseWsConnection(item.uid);
      if (!isWsConnectionContextCurrent(scope)) {
        return rejectStaleWsConnectionContext(item.uid, scope);
      }
      ({ status } = await getWsConnectionStatus(item.uid));
      if (!isWsConnectionContextCurrent(scope)) {
        return rejectStaleWsConnectionContext(item.uid, scope);
      }
      if (status === 'connected' || status === 'connecting' || status === 'disconnecting') {
        throw new Error('Previous WebSocket connection did not close');
      }
    } else {
      wsConnectionOwners.delete(item.uid);
    }

    await connectWsWithoutLock(
      item,
      collection,
      environment,
      runtimeVariables,
      { connectOnly: true },
      workspaceContext
    );
  });
};

export const sendWsRequest = async (item, collection, environment, runtimeVariables, selectedMessageIndex = 0, workspaceContext) => {
  await ensureWsConnection(item, collection, environment, runtimeVariables, workspaceContext);

  // Send only the selected message by index
  const result = await queueWsMessage(item, collection, environment, runtimeVariables, selectedMessageIndex, workspaceContext);

  if (result.success) {
    return {};
  } else {
    throw new Error(result.error || 'Failed to queue messages');
  }
};

/**
 * Queues a message to an existing WebSocket connection with variable interpolation
 * @param {Object} item - The request item
 * @param {Object} collection - The collection object
 * @param {Object} environment - The environment variables
 * @param {Object} runtimeVariables - The runtime variables
 * @param {number} selectedMessageIndex - Index of the message to queue
 * @returns {Promise<Object>} - The result of the queue operation
 */
export const queueWsMessage = async (item, collection, environment, runtimeVariables, selectedMessageIndex, workspaceContext) => {
  const scope = requireWsConnectionContext(item, collection, workspaceContext);
  return withWsConnectionLock(item.uid, async () => {
    if (!isWsConnectionContextCurrent(scope)) {
      return rejectStaleWsConnectionContext(item.uid, scope);
    }
    if (wsConnectionOwners.get(item.uid)?.scopeKey !== scope.scopeKey) {
      throw new Error('WebSocket connection belongs to another workspace or collection session');
    }

    const result = await window.ipcRenderer.invoke('renderer:ws:queue-message', {
      item,
      collection,
      environment,
      runtimeVariables,
      selectedMessageIndex,
      workspaceContext: scope.context
    });
    if (!isWsConnectionContextCurrent(scope)) {
      return rejectStaleWsConnectionContext(item.uid, scope);
    }
    return result;
  });
};

const startWsConnectionWithoutLock = async (
  item,
  collection,
  environment,
  runtimeVariables,
  options,
  workspaceContext
) => {
  const scope = requireWsConnectionContext(item, collection, workspaceContext);
  if (!isWsConnectionContextCurrent(scope)) {
    return rejectStaleWsConnectionContext(item.uid, scope);
  }

  const owner = { scopeKey: scope.scopeKey };
  wsConnectionOwners.set(item.uid, owner);
  try {
    const request = item.draft ? item.draft : item;
    const settings = item.draft ? item.draft.settings : item.settings;
    await window.ipcRenderer.invoke('renderer:ws:start-connection', {
      request,
      collection,
      environment,
      runtimeVariables,
      settings,
      options,
      workspaceContext: scope.context
    });
  } catch (error) {
    if (!isWsConnectionContextCurrent(scope)) {
      return rejectStaleWsConnectionContext(item.uid, scope);
    }
    if (wsConnectionOwners.get(item.uid) === owner) {
      wsConnectionOwners.delete(item.uid);
    }
    throw error;
  }

  if (!isWsConnectionContextCurrent(scope) || wsConnectionOwners.get(item.uid) !== owner) {
    return rejectStaleWsConnectionContext(item.uid, scope);
  }
};

export const startWsConnection = async (item, collection, environment, runtimeVariables, options, workspaceContext) => (
  withWsConnectionLock(item.uid, () => startWsConnectionWithoutLock(
    item,
    collection,
    environment,
    runtimeVariables,
    options,
    workspaceContext
  ))
);

/**
 * Sends a message to an existing WebSocket connection
 * @param {string} requestId - The request ID to send a message to
 * @param {Object} message - The message to send
 * @returns {Promise<Object>} - The result of the send operation
 */
export const sendWsMessage = async (item, collectionUid, message) => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;
    ipcRenderer.invoke('renderer:ws:send-message', item.uid, collectionUid, message).then(resolve).catch(reject);
  });
};

/**
 * Closes a WebSocket connection
 * @param {string} requestId - The request ID to close
 * @returns {Promise<Object>} - The result of the close operation
 */
export const closeWsConnection = async (requestId) => {
  return withWsConnectionLock(requestId, () => invokeCloseWsConnection(requestId));
};

/**
 * Checks if a WebSocket connection is active
 * @param {string} requestId - The request ID to check
 * @returns {Promise<boolean>} - Whether the connection is active
 */
export const isWsConnectionActive = async (requestId) => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;
    ipcRenderer.invoke('renderer:ws:is-connection-active', requestId).then(resolve).catch(reject);
  });
};

/**
 * Get the connection status of a WebSocket connection
 * @param {string} requestId - The request ID to get the connection status of
 * @returns {Promise<Object>} - The result of the get operation
 */
export const getWsConnectionStatus = async (requestId) => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;
    ipcRenderer.invoke('renderer:ws:connection-status', requestId).then(resolve).catch(reject);
  });
};
