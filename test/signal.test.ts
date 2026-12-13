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
    // Wait for the second shared request inside the first callback to verify that
    // aborting the exclusive waiter advances the queue on its own.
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

  test("A synthetic abort event leaves the waiter pending until the controller aborts", async () => {
    const manager = createWebLocksInstance();
    const release = defer();
    const blocker = manager.request("x", () => release.promise);
    const controller = new AbortController();
    const callback = jest.fn();
    const waiter = manager.request(
      "x",
      { signal: controller.signal },
      callback
    );
    const result = Promise.allSettled([waiter]);
    try {
      const before = await manager.query();
      expect(before.pending).toHaveLength(1);
      controller.signal.dispatchEvent(new Event("abort"));
      expect((await manager.query()).pending).toEqual(before.pending);
      controller.abort("canceled");
      expect(await result).toEqual([
        { status: "rejected", reason: "canceled" },
      ]);
      expect(callback).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await Promise.all([blocker, result]);
    }
  });

  test("Stopping abort event propagation still cancels a pending request before release", async () => {
    jest.useFakeTimers();
    const manager = createWebLocksInstance();
    const release = defer();
    const blocker = manager.request("x", () => release.promise);
    const controller = new AbortController();
    controller.signal.addEventListener("abort", (event) =>
      event.stopImmediatePropagation()
    );
    const callback = jest.fn();
    const waiter = manager.request(
      "x",
      { signal: controller.signal },
      callback
    );
    const result = Promise.allSettled([waiter]);
    try {
      expect((await manager.query()).pending).toHaveLength(1);
      controller.abort("canceled");
      // 持有者继续工作，等待方必须能在拿到锁之前通过心跳观察到取消。
      // The holder keeps the lock, so the waiter must detect the abort on a heartbeat
      // before it can acquire the lock.
      await jest.advanceTimersByTimeAsync(2000);
      expect(await result).toEqual([
        { status: "rejected", reason: "canceled" },
      ]);
      expect((await manager.query()).pending).toHaveLength(0);
      expect(callback).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await Promise.all([blocker, result]);
    }
  });

  test("Microtasks between queued shared callbacks can cancel the next grant", async () => {
    const manager = createWebLocksInstance();
    const release = defer();
    const blocker = manager.request("x", () => release.promise);
    const controller = new AbortController();
    const starts: number[] = [];
    // 两层微任务都应在下一个回调前运行，后面的共享请求仍应按入队顺序启动。
    // Both nested microtasks must run before the next callback. The remaining shared
    // requests must still start in queue order.
    const first = manager.request("x", { mode: "shared" }, () => {
      starts.push(1);
      queueMicrotask(() => queueMicrotask(() => controller.abort("canceled")));
    });
    const second = manager.request(
      "x",
      { mode: "shared", signal: controller.signal },
      () => starts.push(2)
    );
    const third = manager.request("x", { mode: "shared" }, () =>
      starts.push(3)
    );
    const fourth = manager.request("x", { mode: "shared" }, () =>
      starts.push(4)
    );
    const results = Promise.allSettled([blocker, first, second, third, fourth]);
    try {
      expect((await manager.query()).pending).toHaveLength(4);
    } finally {
      release.resolve();
    }
    const outcomes = await results;
    expect(outcomes[2]).toEqual({ status: "rejected", reason: "canceled" });
    expect(starts).toEqual([1, 3, 4]);
    expect(await manager.query()).toEqual({ held: [], pending: [] });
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
