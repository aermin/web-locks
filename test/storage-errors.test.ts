import { IDBObjectStore } from "fake-indexeddb";
import { createWebLocksInstance, LockManager } from "./helpers";

// 在 put 成功后、事务提交前回滚一次，区分单次写入成功与事务提交。
// Abort one transaction after put succeeds but before it commits, so the test can
// distinguish a successful write request from a committed transaction.
function abortNextWrite() {
  const put = IDBObjectStore.prototype.put;
  jest.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(function (
    this: IDBObjectStore,
    value,
    key
  ) {
    const write = put.call(this, value, key);
    write.onsuccess = () => this.transaction.abort();
    return write;
  });
}

describe("Web Locks API: unavailable lock storage", () => {
  test("A failed initial heartbeat starts no timers and the next request can retry", async () => {
    jest.useFakeTimers();
    const denied = new DOMException("Access denied", "SecurityError");
    const write = jest
      .spyOn(Storage.prototype, "setItem")
      .mockImplementationOnce(() => {
        throw denied;
      });
    const manager = createWebLocksInstance();
    await manager.query();
    expect(write).not.toHaveBeenCalled();
    const callback = jest.fn();
    await expect(manager.request("x", callback)).rejects.toBe(denied);
    expect(callback).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
    expect(write).toHaveBeenCalledTimes(1);
    const [[clientId]] = write.mock.calls;

    await manager.request("x", callback);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(clientId)).toBe(String(Date.now()));
  });

  test("Denied storage rejects once without starting a heartbeat", async () => {
    jest.useFakeTimers();
    const denied = new DOMException("Access denied", "SecurityError");
    const get = jest
      .spyOn(window, "localStorage", "get")
      .mockImplementation(() => {
        throw denied;
      });
    const manager = createWebLocksInstance();
    try {
      await expect(manager.query()).rejects.toBe(denied);
      await expect(manager.request("x", jest.fn())).rejects.toBe(denied);
      get.mockClear();
      await jest.advanceTimersByTimeAsync(4000);
      window.dispatchEvent(new Event("pagehide"));
      expect(get).not.toHaveBeenCalled();
    } finally {
      get.mockRestore();
    }
  });

  test("Missing IndexedDB rejects requests and queries without granting a lock", async () => {
    Object.defineProperty(window, "indexedDB", { value: undefined });
    const manager = createWebLocksInstance();
    const callback = jest.fn();

    await expect(manager.request("x", callback)).rejects.toMatchObject({
      name: "NotSupportedError",
    });
    await expect(manager.query()).rejects.toMatchObject({
      name: "NotSupportedError",
    });
    expect(callback).not.toHaveBeenCalled();
  });

  test("An IndexedDB open error is propagated to the caller", async () => {
    const error = new DOMException("Access denied", "SecurityError");
    jest.spyOn(indexedDB, "open").mockImplementation(() => {
      throw error;
    });
    const manager = createWebLocksInstance();
    const callback = jest.fn();

    await expect(manager.request("x", callback)).rejects.toBe(error);
    await expect(manager.query()).rejects.toBe(error);
    expect(callback).not.toHaveBeenCalled();
  });

  test("An IndexedDB open request that never settles times out", async () => {
    jest.useFakeTimers();
    jest.spyOn(indexedDB, "open").mockReturnValue({} as IDBOpenDBRequest);
    const manager = createWebLocksInstance();
    const callback = jest.fn();
    const errors = Promise.all([
      expect(manager.request("x", callback)).rejects.toMatchObject({
        name: "TimeoutError",
      }),
      expect(manager.query()).rejects.toMatchObject({ name: "TimeoutError" }),
    ]);

    await jest.advanceTimersByTimeAsync(10_000);
    await errors;
    expect(callback).not.toHaveBeenCalled();
  });

  test.each(["heldLockSet", "requestQueueMap", "clientIds"] as const)(
    "Legacy %s prevents simultaneous use of two lock stores",
    async (store) => {
      const clientId = "$navigator.locks-clientId-legacy";
      const lock = { clientId, name: "x", mode: "exclusive", uuid: "legacy" };
      const key = `$navigator.locks-${store}`;
      const legacy = {
        heldLockSet: [lock],
        requestQueueMap: { x: [lock] },
        clientIds: [clientId],
      };
      const value = JSON.stringify(legacy[store]);
      localStorage.setItem(clientId, String(Date.now()));
      localStorage.setItem(key, value);

      const manager = createWebLocksInstance();
      const callback = jest.fn();
      await expect(manager.request("x", callback)).rejects.toMatchObject({
        name: "InvalidStateError",
      });
      await expect(manager.query()).rejects.toMatchObject({
        name: "InvalidStateError",
      });
      expect(callback).not.toHaveBeenCalled();
      expect(localStorage.getItem(key)).toBe(value);
    }
  );
});

describe("Web Locks API: IndexedDB transaction rollback", () => {
  let manager: LockManager;

  beforeEach(() => {
    manager = createWebLocksInstance();
  });

  // 退出页面也会写入数据库。等清理事务完成，避免下一次故障注入落在本次清理上。
  // Leaving the page writes to the database. Wait for cleanup to finish so the next
  // test's injected failure cannot abort this cleanup transaction.
  afterEach(async () => {
    window.dispatchEvent(new Event("pagehide"));
    await manager.query();
  });

  test("An aborted write cannot grant a lock even if put() succeeded", async () => {
    const callback = jest.fn();
    abortNextWrite();

    await expect(manager.request("x", callback)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(callback).not.toHaveBeenCalled();
    expect(await manager.query()).toEqual({ held: [], pending: [] });
    await manager.request("x", callback);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  test("A failed release rejects and is retried before the next acquisition", async () => {
    // 获批后再注入故障，确保回滚的是释放事务。
    // Inject the failure after the lock is granted so the release transaction rolls back.
    await expect(manager.request("x", abortNextWrite)).rejects.toMatchObject({
      name: "AbortError",
    });
    const next = await manager.request(
      "x",
      { ifAvailable: true },
      (lock) => lock
    );
    expect(next).toEqual({ name: "x", mode: "exclusive" });
    expect(await manager.query()).toEqual({ held: [], pending: [] });
  });
});
