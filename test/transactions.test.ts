import * as storage from "../src/localStorageSubscribe";
import { HeartBeat } from "../src/heartBeat";
import { createWebLocksInstance, defer } from "./helpers";

describe("Web Locks API: concurrent transactions from distinct clients", () => {
  test("An unresponsive live holder keeps its exclusive lock and can release it while the probe is blocked", async () => {
    jest.useFakeTimers();
    jest.spyOn(HeartBeat.prototype, "start").mockImplementationOnce(() => {});
    jest.spyOn(HeartBeat.prototype, "detect").mockImplementationOnce(() => {});
    const holder = createWebLocksInstance();
    const release = defer();
    const first = holder.request("x", () => release.promise);
    const { held } = await holder.query();
    expect(held).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(4000);

    const observer = createWebLocksInstance();
    const blocked = defer();
    const remove = indexedDB.deleteDatabase.bind(indexedDB);
    // 等到真实的 blocked 事件，确保后面的申请和释放发生在存活探测尚未结束时。
    // Wait for the actual blocked event so the next request and release run while the
    // liveness probe is still pending.
    const probe = jest
      .spyOn(indexedDB, "deleteDatabase")
      .mockImplementation((name) => {
        const request = remove(name);
        request.addEventListener("blocked", blocked.resolve);
        return request;
      });
    try {
      expect((await observer.query()).held).toEqual(held);
      expect(probe).toHaveBeenCalledWith(held[0].clientId);
      await blocked.promise;
      const attempt = await observer.request(
        "x",
        { ifAvailable: true },
        (lock) => lock
      );
      expect(attempt).toBeNull();

      const callback = jest.fn();
      const next = observer.request("x", callback);
      const snapshot = await observer.query();
      expect(snapshot.held).toEqual(held);
      expect(snapshot.pending).toHaveLength(1);
      expect(callback).not.toHaveBeenCalled();
      release.resolve();
      await Promise.all([first, next]);
      expect(callback).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      await first;
    }
  });

  test("Simultaneous exclusive requests have one holder and one waiter", async () => {
    const a = createWebLocksInstance();
    const b = createWebLocksInstance();
    await Promise.all([a.query(), b.query()]);
    const release = defer();
    const callback = jest.fn(() => release.promise);
    const requests = [a.request("same", callback), b.request("same", callback)];

    try {
      const { held, pending } = await b.query();
      expect(held).toHaveLength(1);
      expect(pending).toHaveLength(1);
      expect(held[0].clientId).not.toEqual(pending[0].clientId);
      expect(callback).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      await Promise.all(requests);
    }
    expect(callback).toHaveBeenCalledTimes(2);
    expect(await a.query()).toEqual({ held: [], pending: [] });
  });

  test("Heartbeat polling wakes a waiter that missed the storage notification", async () => {
    jest.useFakeTimers();
    const holder = createWebLocksInstance();
    const release = defer();
    const first = holder.request("x", () => release.promise);
    await holder.query();

    // 让等待方收不到任何通知，只有它自己的心跳能发现已提交的授予。
    // Suppress notifications so only the waiter's heartbeat can detect the committed grant.
    jest
      .spyOn(storage, "onStorageChange")
      .mockImplementationOnce(() => () => {});
    const waiter = createWebLocksInstance();
    const callback = jest.fn();
    const next = waiter.request("x", callback);
    const { pending } = await waiter.query();
    expect(pending).toHaveLength(1);

    release.resolve();
    await first;
    expect((await holder.query()).held).toEqual(pending);
    expect(callback).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(2000);
    await next;
    expect(callback).toHaveBeenCalledTimes(1);
    expect(await waiter.query()).toEqual({ held: [], pending: [] });
  });

  test("Simultaneous shared releases wake the writer and preserve an unrelated holder when one callback rejects", async () => {
    const a = createWebLocksInstance();
    const b = createWebLocksInstance();
    const writer = createWebLocksInstance();
    const unblock = defer();
    const blocker = writer.request("same", () => unblock.promise);
    const other = defer();
    const unrelated = writer.request("other", () => other.promise);
    const { held } = await writer.query();
    const otherLock = held.find((lock) => lock.name === "other");
    expect(otherLock).toBeDefined();

    const firstStarted = defer();
    const secondStarted = defer();
    const finish = defer();
    const failure = new Error("reader failed");
    // 用同一个 Promise 同时结束两个已获批的回调，让两个连接并发提交释放事务。
    // Finish both shared lock callbacks with the same promise so the two connections
    // submit their release transactions concurrently.
    const first = a.request("same", { mode: "shared" }, async () => {
      firstStarted.resolve();
      await finish.promise;
      return "ok";
    });
    const second = b.request("same", { mode: "shared" }, async () => {
      secondStarted.resolve();
      await finish.promise;
      throw failure;
    });
    const results = Promise.allSettled([first, second]);
    await Promise.all([a.query(), b.query()]);
    const exclusive = jest.fn();
    const next = writer.request("same", exclusive);
    unblock.resolve();
    await Promise.all([blocker, firstStarted.promise, secondStarted.promise]);

    try {
      const { held, pending } = await writer.query();
      expect(held).toHaveLength(3);
      expect(new Set(held.map((lock) => lock.clientId)).size).toBe(3);
      expect(pending).toMatchObject([{ name: "same", mode: "exclusive" }]);
      expect(exclusive).not.toHaveBeenCalled();

      finish.resolve();
      expect(await results).toEqual([
        { status: "fulfilled", value: "ok" },
        { status: "rejected", reason: failure },
      ]);
      await next;
      expect(exclusive).toHaveBeenCalledTimes(1);
      expect(await writer.query()).toEqual({ held: [otherLock], pending: [] });
    } finally {
      finish.resolve();
      other.resolve();
      await Promise.all([results, next, unrelated]);
    }
    expect(await writer.query()).toEqual({ held: [], pending: [] });
  });
});
