const fs = require('node:fs');
const { syncDirectory, syncDirectorySync } = require('./directory-sync');

const errorWithCode = (code) => Object.assign(new Error(code), { code });

describe('directory sync', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each(['EBADF', 'EISDIR', 'EINVAL', 'ENOSYS', 'ENOTSUP'])(
    'ignores unsupported async directory fsync error %s',
    async (code) => {
      jest.spyOn(fs.promises, 'open').mockRejectedValue(errorWithCode(code));

      await expect(syncDirectory('/directory')).resolves.toBeUndefined();
    }
  );

  it('ignores Windows directory access errors but reports them on other platforms', async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    const open = jest.spyOn(fs.promises, 'open').mockRejectedValue(errorWithCode('EACCES'));
    try {
      Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'win32' });
      await expect(syncDirectory('C:\\directory')).resolves.toBeUndefined();

      Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'darwin' });
      await expect(syncDirectory('/directory')).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      Object.defineProperty(process, 'platform', platformDescriptor);
    }

    expect(open).toHaveBeenCalledTimes(2);
  });

  it('closes the async handle and preserves a real fsync failure', async () => {
    const syncError = errorWithCode('EIO');
    const handle = {
      sync: jest.fn().mockRejectedValue(syncError),
      close: jest.fn().mockRejectedValue(errorWithCode('ECLOSE'))
    };
    jest.spyOn(fs.promises, 'open').mockResolvedValue(handle);

    await expect(syncDirectory('/directory')).rejects.toBe(syncError);
    expect(handle.close).toHaveBeenCalledTimes(1);
  });

  it('applies the same unsupported policy to synchronous directory fsync', () => {
    jest.spyOn(fs, 'openSync').mockReturnValue(42);
    jest.spyOn(fs, 'fsyncSync').mockImplementation(() => {
      throw errorWithCode('ENOSYS');
    });
    const close = jest.spyOn(fs, 'closeSync').mockImplementation(() => {});

    expect(() => syncDirectorySync('/directory')).not.toThrow();
    expect(close).toHaveBeenCalledWith(42);
  });
});
