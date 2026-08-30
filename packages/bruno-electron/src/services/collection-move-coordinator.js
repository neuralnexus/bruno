const activeDestinations = new Set();
const activeOperations = new Set();
const lockCapabilities = new Map();

const acquireDestination = (key) => {
  if (activeDestinations.has(key)) return false;
  activeDestinations.add(key);
  return true;
};

const releaseDestination = (key) => activeDestinations.delete(key);

const addOperation = (operationId) => activeOperations.add(operationId);
const removeOperation = (operationId) => activeOperations.delete(operationId);
const hasOperation = (operationId) => activeOperations.has(operationId);

const setLockCapability = (key, capability) => lockCapabilities.set(key, capability);
const getLockCapability = (key) => lockCapabilities.get(key);
const removeLockCapability = (key) => lockCapabilities.delete(key);

module.exports = {
  acquireDestination,
  releaseDestination,
  addOperation,
  removeOperation,
  hasOperation,
  setLockCapability,
  getLockCapability,
  removeLockCapability
};
