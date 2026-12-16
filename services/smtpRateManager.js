const accountStates = new Map();

function createSemaphore() {
  let active = 0;
  const waiters = [];

  return {
    async acquire(limit, control) {
      const max = Math.max(1, Math.min(30, Number(limit) || 1));
      for (;;) {
        await waitForControl(control);
        if (active < max) {
          active += 1;
          return () => {
            active = Math.max(0, active - 1);
            const next = waiters.shift();
            if (next) next();
          };
        }
        control?.throwIfCancelled?.();
        await new Promise((resolve) => {
          let unregisterCancellation = () => {};
          const wake = () => {
            const waiterIndex = waiters.indexOf(wake);
            if (waiterIndex !== -1) waiters.splice(waiterIndex, 1);
            unregisterCancellation();
            resolve();
          };
          waiters.push(wake);
          unregisterCancellation = control?.onCancel?.(wake) || unregisterCancellation;
        });
      }
    },
    get active() {
      return active;
    },
  };
}

function getAccountState(accountKey) {
  let state = accountStates.get(accountKey);
  if (!state) {
    state = {
      semaphore: createSemaphore(),
      lastSubmissionAt: null,
      initialized: false,
      threadSubmissions: new Map(),
      globalTails: new Map(),
      threadTails: new Map(),
    };
    accountStates.set(accountKey, state);
  }
  return state;
}

async function waitForControl(control) {
  while (control?.isPaused?.()) {
    control.throwIfCancelled?.();
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  control?.throwIfCancelled?.();
  await control?.onRunnable?.();
}

async function waitForDelay(delayMs, control) {
  let remainingMs = Math.max(0, delayMs);
  while (remainingMs > 0) {
    await waitForControl(control);
    const startedAt = Date.now();
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, remainingMs)));
    if (!control?.isPaused?.()) {
      remainingMs = Math.max(0, remainingMs - (Date.now() - startedAt));
    }
  }
  await waitForControl(control);
}

async function serializeWith(tails, key, fn) {
  const previous = tails.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  tails.set(key, current);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (tails.get(key) === current) tails.delete(key);
  }
}

async function initializeSubmissionState(state, readLastSubmission) {
  if (!state.initialized) {
    const persisted = await readLastSubmission();
    state.lastSubmissionAt = persisted ? new Date(persisted).getTime() : 0;
    state.initialized = true;
  }
}

async function reserveGlobalSubmission(state, delayMs, readLastSubmission, persistLastSubmission, control) {
  await initializeSubmissionState(state, readLastSubmission);

  for (;;) {
    await waitForControl(control);
    const now = Date.now();
    const waitMs = Math.max(0, state.lastSubmissionAt + delayMs - now);
    if (waitMs > 0) await waitForDelay(waitMs, control);

    const expected = state.lastSubmissionAt;
    const submittedAt = Math.max(Date.now(), (expected || 0) + 1);
    const persisted = await persistLastSubmission(expected || null, new Date(submittedAt));
    if (persisted) {
      state.lastSubmissionAt = submittedAt;
      return submittedAt;
    }

    const latest = await readLastSubmission();
    state.lastSubmissionAt = latest ? new Date(latest).getTime() : 0;
  }
}

async function reserveThreadSubmission(state, workerId, delayMs, minimumGlobalDelayMs, readLastSubmission, persistLastSubmission, control) {
  await initializeSubmissionState(state, readLastSubmission);
  const key = String(workerId || 'worker-1');
  if (!state.threadSubmissions.has(key)) {
    state.threadSubmissions.set(key, state.lastSubmissionAt);
  }
  let threadLast = state.threadSubmissions.get(key);

  for (;;) {
    await waitForControl(control);
    const waitMs = Math.max(
      0,
      threadLast + delayMs - Date.now(),
      state.lastSubmissionAt + minimumGlobalDelayMs - Date.now(),
    );
    if (waitMs > 0) await waitForDelay(waitMs, control);

    const expected = state.lastSubmissionAt;
    const submittedAt = Math.max(Date.now(), (expected || 0) + 1);
    const persisted = await persistLastSubmission(expected || null, new Date(submittedAt));
    if (persisted) {
      state.lastSubmissionAt = submittedAt;
      state.threadSubmissions.set(key, submittedAt);
      return submittedAt;
    }

    const latest = await readLastSubmission();
    state.lastSubmissionAt = latest ? new Date(latest).getTime() : 0;
  }
}

async function runSubmission(send, onSubmissionStarted, onSubmissionFinished, accountKey, submittedAt) {
  onSubmissionStarted?.(new Date(submittedAt), String(accountKey));
  try {
    return await send();
  } finally {
    try {
      onSubmissionFinished?.(new Date(), String(accountKey));
    } catch (error) {
      console.error('[SMTP Rate Manager] Failed to report submission completion:', error.message);
    }
  }
}

async function withSmtpRatePermit(options, send) {
  const {
    accountKey,
    workerId,
    maxConnections,
    delayScope = 'global',
    delayMs = 0,
    minimumGlobalDelayMs = 0,
    readLastSubmission = async () => null,
    persistLastSubmission = async () => true,
    control,
    onConnectionChange,
    onSubmissionReserved,
    onSubmissionStarted,
    onSubmissionFinished,
  } = options;
  const state = getAccountState(String(accountKey));
  const releaseConnection = await state.semaphore.acquire(maxConnections, control);

  try {
    try {
      onConnectionChange?.(state.semaphore.active, String(accountKey));
    } catch (error) {
      console.error('[SMTP Rate Manager] Failed to report connection count:', error.message);
    }
    if (delayMs <= 0 && minimumGlobalDelayMs <= 0) {
      const submittedAt = Date.now();
      state.lastSubmissionAt = submittedAt;
      try {
        onSubmissionReserved?.(new Date(submittedAt), String(accountKey));
      } catch (error) {
        console.error('[SMTP Rate Manager] Failed to report submission time:', error.message);
      }
      return await runSubmission(send, onSubmissionStarted, onSubmissionFinished, accountKey, submittedAt);
    }
    const reserve = async () => {
      if (delayScope === 'per-thread') {
        return reserveThreadSubmission(state, workerId, delayMs, minimumGlobalDelayMs, readLastSubmission, persistLastSubmission, control);
      }
      return reserveGlobalSubmission(state, Math.max(delayMs, minimumGlobalDelayMs), readLastSubmission, persistLastSubmission, control);
    };
    let submittedAt;
    if (delayScope === 'per-thread') {
      submittedAt = await serializeWith(state.threadTails, String(workerId || 'worker-1'), reserve);
    } else {
      submittedAt = await serializeWith(state.globalTails, 'account', reserve);
    }
    try {
      onSubmissionReserved?.(new Date(submittedAt), String(accountKey));
    } catch (error) {
      console.error('[SMTP Rate Manager] Failed to report submission time:', error.message);
    }
    return await runSubmission(send, onSubmissionStarted, onSubmissionFinished, accountKey, submittedAt);
  } finally {
    releaseConnection();
    try {
      onConnectionChange?.(state.semaphore.active, String(accountKey));
    } catch (error) {
      console.error('[SMTP Rate Manager] Failed to report connection count:', error.message);
    }
  }
}

function clearSmtpRateManagerState() {
  accountStates.clear();
}

module.exports = {
  withSmtpRatePermit,
  clearSmtpRateManagerState,
};
