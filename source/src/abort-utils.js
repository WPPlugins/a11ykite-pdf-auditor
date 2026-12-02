/**
 * Small AbortSignal helpers shared by the page scanner and PDF auditor.
 * Every abort we trigger ourselves carries an Error subclass as `signal.reason`,
 * so callers can map it to a precise error code (TIMEOUT vs ABORTED).
 */

/**
 * @param {AbortSignal | undefined | null} signal
 * @param {() => Error} [fallbackFactory]
 * @returns {Error}
 */
export function abortReason(signal, fallbackFactory) {
  const reason = signal ? signal.reason : undefined;
  if (reason instanceof Error) return reason;
  if (reason && typeof reason === 'object' && typeof reason.message === 'string') return reason;
  return typeof fallbackFactory === 'function'
    ? fallbackFactory()
    : new Error('The operation was aborted.');
}

/**
 * @param {AbortSignal | undefined | null} signal
 * @param {() => Error} [fallbackFactory]
 */
export function throwIfAborted(signal, fallbackFactory) {
  if (signal && signal.aborted) {
    throw abortReason(signal, fallbackFactory);
  }
}

/**
 * Resolves/rejects with `promise`, or rejects as soon as `signal` aborts.
 * @template T
 * @param {Promise<T> | T} promise
 * @param {AbortSignal | undefined | null} signal
 * @param {() => Error} [fallbackFactory]
 * @returns {Promise<T>}
 */
export function raceWithSignal(promise, signal, fallbackFactory) {
  const wrapped = Promise.resolve(promise);
  if (!signal) return wrapped;
  if (signal.aborted) {
    wrapped.catch(() => {});
    return Promise.reject(abortReason(signal, fallbackFactory));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal, fallbackFactory));
    signal.addEventListener('abort', onAbort, { once: true });
    wrapped.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

/**
 * Abortable delay.
 * @param {number} ms
 * @param {AbortSignal | undefined | null} signal
 * @param {() => Error} [fallbackFactory]
 * @returns {Promise<void>}
 */
export function delay(ms, signal, fallbackFactory) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(abortReason(signal, fallbackFactory));
      return;
    }
    let timer = null;
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal, fallbackFactory));
    };
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Creates an AbortController that aborts on an overall timeout or when an
 * external (e.g. "Stop" button) signal aborts.
 * @param {{
 *   timeoutMs?: number,
 *   signal?: AbortSignal | null,
 *   makeTimeoutError?: () => Error,
 *   makeAbortError?: () => Error
 * }} [options]
 */
export function createLinkedAbortController(options = {}) {
  const { timeoutMs, signal, makeTimeoutError, makeAbortError } = options;
  const controller = new AbortController();
  let timer = null;

  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      if (!controller.signal.aborted) {
        controller.abort(makeTimeoutError ? makeTimeoutError() : new Error('Timed out.'));
      }
    }, timeoutMs);
  }

  let onExternalAbort = null;
  if (signal) {
    onExternalAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(makeAbortError ? makeAbortError() : new Error('Aborted.'));
      }
    };
    if (signal.aborted) {
      onExternalAbort();
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    controller,
    signal: controller.signal,
    cleanup() {
      if (timer) clearTimeout(timer);
      if (signal && onExternalAbort) signal.removeEventListener('abort', onExternalAbort);
    },
  };
}
