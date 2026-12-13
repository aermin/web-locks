import {
  createWebLocksInstance,
  defer,
  generateRandomId,
  LockManager,
  trackClientConnections,
} from "./helpers";
import { HeartBeat } from "../src/heartBeat";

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

  test("An exclusive request waits for the last shared holder to release", async () => {
    const webLocks = createWebLocksInstance();
    const name = generateRandomId();
    const first = defer();
    const second = defer();
    const secondGranted = defer();
    const log: string[] = [];

    const a = webLocks.request(name, { mode: "shared" }, async () => {
      log.push("+A");
      await first.promise;
      log.push("-A");
    });
    const b = webLocks.request(name, { mode: "shared" }, async () => {
      log.push("+B");
      secondGranted.resolve();
      await second.promise;
      log.push("-B");
    });
    await secondGranted.promise;
    const c = webLocks.request(name, () => {
      log.push("+C");
    });

    first.resolve();
    try {
      await a;
      const { held, pending } = await webLocks.query();
      expect(
        held.filter((lock) => lock.name === name).map((lock) => lock.mode)
      ).toEqual(["shared"]);
      expect(pending).toContainEqual(
        expect.objectContaining({ name, mode: "exclusive" })
      );
    } finally {
      second.resolve();
      await Promise.all([a, b, c]);
    }

    expect(log).toEqual(["+A", "+B", "-A", "-B", "+C"]);
  });

  test("Releasing a queued shared lock preserves holders of other resources", async () => {
    const webLocks = createWebLocksInstance();
    const name = generateRandomId();
    const otherName = generateRandomId();
    const blocker = defer();
    const first = defer();
    const second = defer();
    const other = defer();

    const initial = webLocks.request(name, () => blocker.promise);
    const a = webLocks.request(name, { mode: "shared" }, () => first.promise);
    const b = webLocks.request(name, { mode: "shared" }, () => second.promise);
    const exclusive = jest.fn();
    const c = webLocks.request(name, exclusive);
    const d = webLocks.request(otherName, () => other.promise);
    const stateAfterA = a.then(() => webLocks.query());
    const requests = Promise.all([initial, a, b, c, d]);

    blocker.resolve();
    first.resolve();
    try {
      const { held } = await stateAfterA;
      expect(
        held.filter((lock) => lock.name === name).map((lock) => lock.mode)
      ).toEqual(["shared"]);
      expect(held).toContainEqual(expect.objectContaining({ name: otherName }));
      expect(exclusive).not.toHaveBeenCalled();
    } finally {
      second.resolve();
      other.resolve();
      await requests;
    }
    expect(exclusive).toHaveBeenCalledTimes(1);
  });

  test("Cleaning a stale client preserves the exclusive request while another client holds a shared lock", async () => {
    jest.useFakeTimers();
    const disconnect = trackClientConnections();
    jest.spyOn(HeartBeat.prototype, "start").mockImplementationOnce(() => {});
    jest.spyOn(HeartBeat.prototype, "detect").mockImplementationOnce(() => {});
    const staleClient = createWebLocksInstance();
    const activeClient = new LockManager();
    const name = generateRandomId();
    const stale = defer();
    const active = defer();
    const exclusive = jest.fn();

    const staleRequest = staleClient.request(
      name,
      { mode: "shared" },
      () => stale.promise
    );
    const {
      held: [staleLock],
    } = await staleClient.query();
    const activeRequest = activeClient.request(
      name,
      { mode: "shared" },
      () => active.promise
    );
    const exclusiveRequest = activeClient.request(name, exclusive);
    const requests = Promise.allSettled([
      staleRequest,
      activeRequest,
      exclusiveRequest,
    ]);

    try {
      const before = await activeClient.query();
      expect(before.held).toHaveLength(2);
      expect(before.pending).toHaveLength(1);
      disconnect(staleLock.clientId);
      await jest.advanceTimersByTimeAsync(4000);
      await expect(staleRequest).rejects.toMatchObject({ name: "AbortError" });
      const { held, pending } = await activeClient.query();
      expect(held).toEqual(
        before.held.filter((lock) => lock.clientId !== staleLock.clientId)
      );
      expect(pending).toEqual(before.pending);
      expect(exclusive).not.toHaveBeenCalled();
    } finally {
      stale.resolve();
      active.resolve();
      await requests;
    }
    expect(exclusive).toHaveBeenCalledTimes(1);
  });

  test.each([
    { queued: false, fails: false },
    { queued: true, fails: false },
    { queued: true, fails: true },
  ])(
    "Releasing one shared lock preserves other locks (queued: $queued, fails: $fails)",
    async ({ queued, fails }) => {
      const webLocks = createWebLocksInstance();
      const queueName = queued ? "queued-readers" : "immediate-readers";
      const syncName = `${queueName}-sync`;
      const callbackError = new Error("Reader failed");
      const blocker = defer();
      const first = defer();
      const others = defer();
      const initial = queued
        ? webLocks.request(queueName, () => blocker.promise)
        : Promise.resolve();
      const firstReader = webLocks
        .request(queueName, { mode: "shared" }, async () => {
          await first.promise;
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
        () => others.promise
      );
      const independentLock = webLocks.request(syncName, () => others.promise);
      const writer = webLocks.request(queueName, (lock) => lock?.mode);

      try {
        const before = await webLocks.query();
        expect(before.pending.map((lock) => lock.mode)).toEqual(
          queued ? ["shared", "shared", "exclusive"] : ["exclusive"]
        );
        blocker.resolve();
        await initial;
        first.resolve();
        const firstResult = await firstReader;
        const { held, pending } = await webLocks.query();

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
      } finally {
        blocker.resolve();
        first.resolve();
        others.resolve();
        await Promise.allSettled([
          initial,
          firstReader,
          secondReader,
          independentLock,
          writer,
        ]);
      }
      await expect(secondReader).resolves.toBeUndefined();
      await expect(independentLock).resolves.toBeUndefined();
      await expect(writer).resolves.toBe("exclusive");
      await expect(webLocks.query()).resolves.toEqual({
        held: [],
        pending: [],
      });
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

    expect((await webLocks.query()).pending).toMatchObject([
      { name: "queued-reader-error", mode: "shared" },
    ]);
    release();
    await expect(reader).rejects.toBe(failure);
    await expect(webLocks.query()).resolves.toEqual({ held: [], pending: [] });
    await blocker;
  });

  test("A heartbeat check preserves a newly registered client's lock", async () => {
    jest.useFakeTimers();
    const observer = createWebLocksInstance();
    const release = defer();
    const observing = observer.request("observer", () => release.promise);
    await observer.query();
    await jest.advanceTimersByTimeAsync(1500);

    const owner = new LockManager();
    const writes = jest.spyOn(Storage.prototype, "setItem");
    const held = owner.request("startup", () => release.promise);
    try {
      const snapshot = await owner.query();
      const ownerId = snapshot.held.find(
        (lock) => lock.name === "startup"
      )!.clientId;
      expect(localStorage.getItem(ownerId)).toBe(String(Date.now()));
      expect(writes.mock.calls.filter(([key]) => key === ownerId)).toHaveLength(
        1
      );

      // 观察方持有另一把锁，它的检测定时器会在新客户端首次定时写入前读取心跳。
      // The observer holds another lock. Its timer reads the new client's heartbeat
      // before that client's first scheduled heartbeat write.
      const observed = defer();
      const getItem = Storage.prototype.getItem;
      jest.spyOn(Storage.prototype, "getItem").mockImplementation(function (
        this: Storage,
        key
      ) {
        if (key === ownerId) observed.resolve();
        return getItem.call(this, key);
      });
      await jest.advanceTimersByTimeAsync(500);
      await observed.promise;

      const contender = observer.request(
        "startup",
        { ifAvailable: true },
        Boolean
      );
      await expect(contender).resolves.toBe(false);
    } finally {
      release.resolve();
      await Promise.all([observing, held]);
    }
    await expect(held).resolves.toBeUndefined();
  });
});
