import { createWebLocksInstance } from "./helpers";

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

  test.each([false, true])(
    "Releasing one shared lock preserves other locks (queued: %s)",
    async (queued) => {
      jest.useFakeTimers();
      try {
        const webLocks = createWebLocksInstance();
        const queueName = queued ? "queued-readers" : "immediate-readers";
        const syncName = `${queueName}-sync`;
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
        const firstReader = webLocks.request(
          queueName,
          { mode: "shared" },
          () => firstWork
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
        await jest.advanceTimersByTimeAsync(1000);
        await firstReader;
        const { held, pending } = await webLocks.query();

        releaseOthers();
        await jest.advanceTimersByTimeAsync(1000);
        await secondReader;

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
      } finally {
        jest.useRealTimers();
      }
    }
  );
});
