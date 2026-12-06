class OperationController {
  constructor() {
    this.cancelled = false;
    this.reason = null;
    this.abortController = new AbortController();
  }

  cancel(reason = 'cancelled') {
    if (this.cancelled) return;
    this.cancelled = true;
    this.reason = reason;
    try {
      this.abortController.abort();
    } catch (e) {
      // Ignore abort errors; cancellation is still recorded.
    }
  }

  isCancelled() {
    return this.cancelled;
  }

  getSignal() {
    return this.abortController.signal;
  }

  throwIfCancelled() {
    if (this.cancelled) {
      const reason = this.reason || 'cancelled';
      throw new Error(`Operation cancelled: ${reason}`);
    }
  }
}

function createOperationController() {
  return new OperationController();
}

function createOperationRegistry() {
  const map = new Map();

  return {
    set(key, controller) {
      map.set(key, controller);
    },
    get(key) {
      return map.get(key);
    },
    cancel(key, reason) {
      const controller = map.get(key);
      if (controller) {
        controller.cancel(reason);
      }
    },
    delete(key) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
  };
}

module.exports = {
  OperationController,
  createOperationController,
  createOperationRegistry,
};
