/**
 * Marks a promise as handled when it is started now and awaited after other work.
 * Without this, a rejection that arrives before the await stops the daemon.
 */
export function awaitLater<T>(promise: Promise<T>): Promise<T> {
  void promise.catch(() => undefined);
  return promise;
}
