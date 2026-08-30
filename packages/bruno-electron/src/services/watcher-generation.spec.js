const { WatcherGeneration } = require('./watcher-generation');

describe('WatcherGeneration', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('stops queued handlers and drains an in-flight handler before closing', async () => {
    let releaseHandler;
    let signalHandlerStarted;
    const handlerStarted = new Promise((resolve) => {
      signalHandlerStarted = resolve;
    });
    const handlerGate = new Promise((resolve) => {
      releaseHandler = resolve;
    });
    const watcher = { close: jest.fn().mockResolvedValue(undefined) };
    const generation = new WatcherGeneration({ watcher, watchPath: '/collection' });
    const inFlight = generation.track(async () => {
      signalHandlerStarted();
      await handlerGate;
    });
    await handlerStarted;

    const queuedHandler = jest.fn();
    const queued = generation.track(queuedHandler);
    const close = generation.close();
    let closeSettled = false;
    close.finally(() => {
      closeSettled = true;
    });
    await Promise.resolve();

    expect(generation.isActive()).toBe(false);
    expect(watcher.close).toHaveBeenCalledTimes(1);
    expect(queuedHandler).not.toHaveBeenCalled();
    expect(closeSettled).toBe(false);

    releaseHandler();
    await Promise.all([inFlight, queued, close]);
  });

  it('drains on a failed close, retains the handle, and retries the close', async () => {
    let releaseHandler;
    let signalHandlerStarted;
    const handlerStarted = new Promise((resolve) => {
      signalHandlerStarted = resolve;
    });
    const watcher = {
      close: jest.fn()
        .mockRejectedValueOnce(new Error('close failed'))
        .mockResolvedValue(undefined)
    };
    const generation = new WatcherGeneration({ watcher, watchPath: '/collection' });
    generation.track(async () => {
      signalHandlerStarted();
      await new Promise((resolve) => {
        releaseHandler = resolve;
      });
    });
    await handlerStarted;

    const firstClose = generation.close();
    let closeSettled = false;
    firstClose.catch(() => {
      closeSettled = true;
    });
    await Promise.resolve();
    expect(closeSettled).toBe(false);

    releaseHandler();
    await expect(firstClose).rejects.toThrow('Failed to close watcher generation for /collection');
    await expect(generation.close()).resolves.toBeUndefined();

    expect(watcher.close).toHaveBeenCalledTimes(2);
  });
});
