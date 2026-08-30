class WatcherGeneration {
  constructor({
    watcher,
    watchPath,
    metadata = {},
    handlerErrorLabel = 'watcher-generation',
    closeFailureMessage = `Failed to close watcher generation for ${watchPath}`
  }) {
    this.watcher = watcher;
    this.watchPath = watchPath;
    this.metadata = metadata;
    this.handlerErrorLabel = handlerErrorLabel;
    this.closeFailureMessage = closeFailureMessage;
    this.accepting = true;
    this.pendingHandlers = new Set();
    this.closePromise = null;
    this.closed = false;
  }

  isActive() {
    return this.accepting && !this.closed;
  }

  stopAccepting() {
    this.accepting = false;
  }

  track(handler) {
    if (!this.isActive()) return Promise.resolve();
    const pending = Promise.resolve().then(() => {
      if (!this.isActive()) return;
      return handler();
    });
    this.pendingHandlers.add(pending);
    pending.then(
      () => this.pendingHandlers.delete(pending),
      (error) => {
        this.pendingHandlers.delete(pending);
        console.error(`[${this.handlerErrorLabel}] handler failed for ${this.watchPath}:`, error);
      }
    );
    return pending;
  }

  handler(handler) {
    return (...args) => this.track(() => handler(...args));
  }

  async drain() {
    while (this.pendingHandlers.size > 0) {
      await Promise.allSettled([...this.pendingHandlers]);
    }
  }

  close() {
    this.stopAccepting();
    if (this.closed) return Promise.resolve();
    if (this.closePromise) return this.closePromise;

    let closeResult;
    try {
      closeResult = this.watcher?.close();
    } catch (error) {
      closeResult = Promise.reject(error);
    }
    const attempt = (async () => {
      const [close, drain] = await Promise.allSettled([
        Promise.resolve(closeResult),
        this.drain()
      ]);
      const errors = [close, drain]
        .filter((result) => result.status === 'rejected')
        .map((result) => result.reason);
      if (errors.length > 0) {
        throw new AggregateError(errors, this.closeFailureMessage);
      }
      this.closed = true;
    })();
    this.closePromise = attempt;
    attempt.catch(() => {
      if (this.closePromise === attempt) this.closePromise = null;
    });
    return attempt;
  }
}

module.exports = { WatcherGeneration };
