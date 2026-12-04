import { createWebLocksInstance, defer, generateRandomId } from "./helpers";

function makePromiseAndResolveFunc(): any[] {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return [promise, resolve];
}

describe("Web Locks API: AbortSignal integration", () => {
  test("The signal option must be an AbortSignal", async () => {
    // These cases should not work:
    for (const signal of [
      "string",
      12.34,
      false,
      {},
      Symbol(),
      () => {},
      self,
    ]) {
      const webLocks = createWebLocksInstance();
      const sourceName = generateRandomId();
      const cb = jest.fn(() => {});
      const promise = webLocks.request(
        sourceName,
        // @ts-ignore
        { signal },
        cb
      );
      await expect(promise).rejects.toBeInstanceOf(TypeError);
      await expect(promise).rejects.toHaveProperty("name", "TypeError");
      await expect(promise).rejects.toHaveProperty(
        "message",
        "Failed to execute 'request' on 'LockManager': member signal is not of type AbortSignal."
      );
      expect(cb).not.toHaveBeenCalled();
    }
  });

  test("Passing an already aborted signal aborts", async () => {
    const webLocks = createWebLocksInstance();
    const sourceName = generateRandomId();

    const controller = new AbortController();
    controller.abort();

    const cb = jest.fn(() => {});

    const promise = webLocks.request(
      sourceName,
      { signal: controller.signal },
      cb
    );
    await expect(promise).rejects.toBeInstanceOf(DOMException);
    await expect(promise).rejects.toHaveProperty("name", "AbortError");
    await expect(promise).rejects.toHaveProperty(
      "message",
      "The operation was aborted."
    );
    expect(cb).not.toHaveBeenCalled();
  });

  test("Specified reason is retained in rejected promise", async () => {
    const webLocks = createWebLocksInstance();
    const sourceName = generateRandomId();

    const controller = new AbortController();
    const reason = new Error("custom reason");
    controller.abort(reason);

    const cb = jest.fn(() => {});

    const promise = webLocks.request(
      sourceName,
      { signal: controller.signal },
      cb
    );
    await expect(promise).rejects.toBe(reason);
    expect(cb).not.toHaveBeenCalled();
  });

  test("An aborted request results in AbortError", async () => {
    const webLocks = createWebLocksInstance();
    const sourceName = generateRandomId();

    // Grab a lock and hold it until this subtest completes.
    const release = defer();
    const blocker = webLocks.request(sourceName, () => release.promise);

    const controller = new AbortController();

    const cb = jest.fn(() => {});
    const promise = webLocks.request(
      sourceName,
      { signal: controller.signal },
      cb
    );

    // Verify the request is enqueued:
    const state = await webLocks.query();
    // Number of held locks
    expect(
      state.held.filter((lock) => lock.name === sourceName).length
    ).toEqual(1);
    // Number of pending locks
    expect(
      state.pending.filter((lock) => lock.name === sourceName).length
    ).toEqual(1);

    controller.abort();

    await expect(promise).rejects.toBeInstanceOf(DOMException);
    await expect(promise).rejects.toHaveProperty("name", "AbortError");
    await expect(promise).rejects.toHaveProperty(
      "message",
      "The operation was aborted."
    );
    release.resolve();
    await blocker;
    expect(await webLocks.query()).toEqual({ held: [], pending: [] });
  });

  test("Aborting an exclusive waiter unblocks a shared waiter while the shared holder remains", async () => {
    const webLocks = createWebLocksInstance();
    const name = generateRandomId();
    const controller = new AbortController();
    // 在共享回调返回前等待第二个共享请求，以验证取消操作本身会推进队列。
    await webLocks.request(name, { mode: "shared" }, async () => {
      const callback = jest.fn();
      const writer = webLocks.request(
        name,
        { signal: controller.signal },
        callback
      );
      const reader = webLocks.request(
        name,
        { mode: "shared" },
        (lock) => lock?.name
      );
      const pending = (await webLocks.query()).pending.filter(
        (lock) => lock.name === name
      );
      expect(pending.map((lock) => lock.mode)).toEqual(["exclusive", "shared"]);
      controller.abort(null);
      await expect(writer).rejects.toBeNull();
      expect(await reader).toBe(name);
      expect(callback).not.toHaveBeenCalled();
    });
  });

  test("Abort after a timeout", async () => {
    const webLocks = createWebLocksInstance();
    const sourceName = generateRandomId();

    // Grab a lock and hold it until this subtest completes.
    const release = defer();
    const blocker = webLocks.request(sourceName, () => release.promise);

    const controller = new AbortController();

    const promise = webLocks.request(
      sourceName,
      { signal: controller.signal },
      (lock) => {}
    );

    // Verify the request is enqueued:
    const state = await webLocks.query();
    // Number of held locks
    expect(
      state.held.filter((lock) => lock.name === sourceName).length
    ).toEqual(1);
    // Number of pending locks
    expect(
      state.pending.filter((lock) => lock.name === sourceName).length
    ).toEqual(1);

    let callback_called = false;
    setTimeout(() => {
      callback_called = true;
      controller.abort();
    }, 10);

    await expect(promise).rejects.toBeInstanceOf(DOMException);
    await expect(promise).rejects.toHaveProperty("name", "AbortError");
    await expect(promise).rejects.toHaveProperty(
      "message",
      "The operation was aborted."
    );
    release.resolve();
    await blocker;
    expect(await webLocks.query()).toEqual({ held: [], pending: [] });
  });

  test("Signal that is not aborted", async () => {
    const webLocks = createWebLocksInstance();
    const sourceName = generateRandomId();

    const controller = new AbortController();

    let got_lock = false;
    await webLocks.request(
      sourceName,
      { signal: controller.signal },
      async (lock) => {
        got_lock = true;
      }
    );

    // Lock should be acquired if abort is not signaled.
    expect(got_lock).toBeTruthy();
  });

  test("Synchronously signaled abort", async () => {
    const webLocks = createWebLocksInstance();
    const sourceName = generateRandomId();

    const controller = new AbortController();

    let got_lock = false;
    const promise = webLocks.request(
      sourceName,
      { signal: controller.signal },
      (lock) => {
        got_lock = true;
      }
    );
    // Even though lock is grantable, this abort should be processed synchronously.
    controller.abort();

    // Request should abort
    await expect(promise).rejects.toBeInstanceOf(DOMException);
    await expect(promise).rejects.toHaveProperty("name", "AbortError");
    await expect(promise).rejects.toHaveProperty(
      "message",
      "The operation was aborted."
    );

    // Request should be aborted if signal is synchronous
    expect(got_lock).toBeFalsy();

    await webLocks.request(sourceName, (lock) => {
      got_lock = true;
    });
    // Subsequent request should not be blocked
    expect(got_lock).toBeTruthy();
  });

  // Abort signaled after lock granted, granted Lock will released with not reject
  test("Abort signaled after lock granted", async () => {
    const webLocks = createWebLocksInstance();
    const sourceName = generateRandomId();

    const controller = new AbortController();

    // Make a promise that resolves when the lock is acquired.
    const [acquired_promise, acquired_func] = makePromiseAndResolveFunc();

    // Request the lock.
    let release_func: any;
    const released_promise = webLocks.request(
      sourceName,
      { signal: controller.signal },
      (lock) => {
        acquired_func();

        // Hold lock until release_func is called.
        const [waiting_promise, waiting_func] = makePromiseAndResolveFunc();
        release_func = waiting_func;
        return waiting_promise;
      }
    );

    // Wait for the lock to be acquired.
    await acquired_promise;

    // Signal an abort.
    controller.abort();

    // Release the lock.
    release_func("resolved ok");

    // Lock released promise should not reject
    expect(await released_promise).toEqual("resolved ok");
  });

  test("Abort signaled after lock released", async () => {
    const webLocks = createWebLocksInstance();
    const sourceName = generateRandomId();

    const controller = new AbortController();

    // Make a promise that resolves when the lock is acquired.
    const [acquired_promise, acquired_func] = makePromiseAndResolveFunc();

    // Request the lock.
    let release_func: any;
    const released_promise = webLocks.request(
      sourceName,
      { signal: controller.signal },
      (lock) => {
        acquired_func();

        // Hold lock until release_func is called.
        const [waiting_promise, waiting_func] = makePromiseAndResolveFunc();
        release_func = waiting_func;
        return waiting_promise;
      }
    );

    // Wait for the lock to be acquired.
    await acquired_promise;

    // Release the lock.
    release_func("resolved ok");

    // Signal an abort.
    controller.abort();

    // Lock released promise should not reject
    expect(await released_promise).toEqual("resolved ok");
  });
});
