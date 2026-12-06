import { describe, it, expect } from 'vitest';
import { createOperationController, createOperationRegistry } from '../utils/operationController.js';

describe('operation controller', () => {
  it('marks an operation as cancelled and throws when checked', () => {
    const op = createOperationController();

    op.cancel('user stopped');

    expect(op.isCancelled()).toBe(true);
    expect(() => op.throwIfCancelled()).toThrow(/user stopped/i);
  });

  it('supports registry-based cancellation by key', () => {
    const registry = createOperationRegistry();
    const op = createOperationController();

    registry.set('user-1', op);
    registry.cancel('user-1', 'stop requested');

    expect(op.isCancelled()).toBe(true);
    expect(registry.get('user-1')).toBe(op);
  });

  it('exposes an abort signal that is triggered when cancelled', () => {
    const op = createOperationController();
    const signal = op.getSignal();

    expect(signal.aborted).toBe(false);

    op.cancel('user stopped');

    expect(signal.aborted).toBe(true);
    expect(() => op.throwIfCancelled()).toThrow(/user stopped/i);
  });
});
