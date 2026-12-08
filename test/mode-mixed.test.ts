import { createWebLocksInstance, LockManager } from "./helpers";

describe("Web Locks API: Mixed Modes", () => {
  test("Lock requests are granted in order", async () => {
    const webLocks = createWebLocksInstance();

    let unblock: any;
    const blocked = new Promise((r) => {
      unblock = r;
    });

    const granted: string[] = [];

    // These should be granted immediately, and held until unblocked.
    webLocks.request("a", { mode: "shared" }, async (lock) => {
      granted.push("a-shared-1");
      await blocked;
    });
    webLocks.request("a", { mode: "shared" }, async (lock) => {
      granted.push("a-shared-2");
      await blocked;
    });
    webLocks.request("a", { mode: "shared" }, async (lock) => {
      granted.push("a-shared-3");
      await blocked;
    });

    // This should be blocked.
    let exclusive_lock: any;
    const exclusive_request = webLocks.request("a", async (lock) => {
      granted.push("a-exclusive");
      exclusive_lock = lock;
    });

    // This should be granted immediately (different name).
    await webLocks.request("b", { mode: "exclusive" }, (lock) => {
      granted.push("b-exclusive");
    });

    expect(granted).toEqual([
      "a-shared-1",
      "a-shared-2",
      "a-shared-3",
      "b-exclusive",
    ]);

    // Release the shared locks granted above.
    unblock();

    // Now the blocked request can be granted.
    await exclusive_request;
    expect(exclusive_lock.mode).toEqual("exclusive");

    expect(granted).toEqual([
      "a-shared-1",
      "a-shared-2",
      "a-shared-3",
      "b-exclusive",
      "a-exclusive",
    ]);

    await webLocks.request("resource", (lock) => {
      expect(lock?.name).toEqual("resource");
      expect(lock?.mode).toEqual("exclusive");
    });
  });

  test.each([
    { queued: false, fails: false },
    { queued: true, fails: false },
    { queued: true, fails: true },
  ])(
    "Releasing one shared lock preserves other locks (queued: $queued, fails: $fails)",
    async ({ queued, fails }) => {
      jest.useFakeTimers();
      try {
        const webLocks = createWebLocksInstance();
        const queueName = queued ? "queued-readers" : "immediate-readers";
        const syncName = `${queueName}-sync`;
        const callbackError = new Error("Reader failed");
        let releaseFirst!: () => void;
        let releaseOthers!: () => void;
        const firstWork = new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        const otherWork = new Promise<void>((resolve) => {
          releaseOthers = resolve;
        });

        if (queued) {
          // Both readers will be granted from the queue when this lock ends.
          void webLocks.request(queueName, () => {});
        }
        const firstReader = webLocks
          .request(queueName, { mode: "shared" }, async () => {
            await firstWork;
            if (fails) throw callbackError;
            return "read";
          })
          .then(
            (value) => ({ value }),
            (error) => ({ error })
          );
        const secondReader = webLocks.request(
          queueName,
          { mode: "shared" },
          () => otherWork
        );
        const independentLock = webLocks
          .request(syncName, () => otherWork)
          .catch((error) => error);
        const writer = webLocks.request(queueName, (lock) => lock?.mode);
        await jest.advanceTimersByTimeAsync(0);

        releaseFirst();
        const firstResult = await firstReader;
        const { held, pending } = await webLocks.query();

        releaseOthers();
        await secondReader;

        expect(firstResult).toEqual(
          fails ? { error: callbackError } : { value: "read" }
        );
        expect(held.filter(({ name }) => name === queueName)).toMatchObject([
          { mode: "shared" },
        ]);
        expect(held).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: syncName, mode: "exclusive" }),
          ])
        );
        expect(pending).toMatchObject([{ name: queueName, mode: "exclusive" }]);
        await expect(independentLock).resolves.toBeUndefined();
        await expect(writer).resolves.toBe("exclusive");
        await expect(webLocks.query()).resolves.toEqual({
          held: [],
          pending: [],
        });
      } finally {
        jest.useRealTimers();
      }
    }
  );

  test("A queued shared request releases its lock before delivering a callback error", async () => {
    const webLocks = createWebLocksInstance();
    let release!: () => void;
    const work = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blocker = webLocks.request("queued-reader-error", () => work);
    const failure = new Error("Reader failed");
    const reader = webLocks.request(
      "queued-reader-error",
      { mode: "shared" },
      () => {
        throw failure;
      }
    );

    release();
    await expect(reader).rejects.toBe(failure);
    await expect(webLocks.query()).resolves.toEqual({ held: [], pending: [] });
    await blocker;
  });

  test("A heartbeat check preserves a newly registered client's lock", async () => {
    jest.useFakeTimers();
    try {
      const observer = createWebLocksInstance();
      await jest.advanceTimersByTimeAsync(1500);

      const owner = new LockManager();
      let release!: () => void;
      const work = new Promise<void>((resolve) => {
        release = resolve;
      });
      const held = owner.request("startup", () => work).catch((error) => error);
      await jest.advanceTimersByTimeAsync(500);

      const contender = observer.request(
        "startup",
        { ifAvailable: true },
        Boolean
      );
      await jest.advanceTimersByTimeAsync(0);
      await expect(contender).resolves.toBe(false);

      release();
      await expect(held).resolves.toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });
});
