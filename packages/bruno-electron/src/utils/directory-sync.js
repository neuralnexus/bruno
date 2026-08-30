const fs = require('node:fs');

const UNSUPPORTED_DIRECTORY_SYNC_CODES = new Set(['EBADF', 'EISDIR', 'EINVAL', 'ENOSYS', 'ENOTSUP']);

const isDirectorySyncUnsupported = (error) => {
  if (UNSUPPORTED_DIRECTORY_SYNC_CODES.has(error.code)) return true;
  return process.platform === 'win32' && ['EACCES', 'EPERM'].includes(error.code);
};

const syncDirectory = async (directoryPath) => {
  let handle;
  let failure;
  try {
    handle = await fs.promises.open(directoryPath, 'r');
    await handle.sync();
  } catch (error) {
    if (!isDirectorySyncUnsupported(error)) failure = error;
  }

  if (handle) {
    try {
      await handle.close();
    } catch (error) {
      failure = failure || error;
    }
  }

  if (failure) throw failure;
};

const syncDirectorySync = (directoryPath) => {
  let descriptor;
  try {
    descriptor = fs.openSync(directoryPath, 'r');
    fs.fsyncSync(descriptor);
  } catch (error) {
    if (!isDirectorySyncUnsupported(error)) throw error;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
};

module.exports = {
  syncDirectory,
  syncDirectorySync
};
