import { HeartBeat } from "../src/heartBeat";
import * as storage from "../src/localStorageSubscribe";
import {
  createWebLocksInstance,
  defer,
  generateRandomId,
  neverSettledPromise,
  sleep,
  trackClientConnections,
} from "./helpers";

// 暂存该客户端收到的通知并停用轮询，模拟其他页面已提交事务但本页尚未处理事件。
// Buffer this client's notifications and disable polling to simulate another page
// committing a transaction before this page handles the event.
function createDelayedClient() {
  const events: Array<() => void> = [];
  const subscribe = storage.onStorageChange;
  jest
    .spyOn(storage, "onStorageChange")
    .mockImplementationOnce((key, cb) =>
      subscribe(key, (value) => events.push(() => cb(value)))
    );
  jest.spyOn(HeartBeat.prototype, "detect").mockImplementationOnce(() => {});
  return {
    manager: createWebLocksInstance(),
    replay: () => events.splice(0).forEach((notify) => notify()),
  };
}

describe("Web Locks API: steal notification races", () => {
  test("A grant followed by a steal before notification still invokes the callback once and rejects", async () => {
    const active = createWebLocksInstance();
    const name = generateRandomId();
    const release = defer();
    const blocker = active.request(name, () => release.promise);
    await active.query();
    const delayed = createDelayedClient();

    const callback = jest.fn(() => neverSettledPromise);
    const result = delayed.manager.request(name, callback).catch((err) => err);
    const { pending } = await delayed.manager.query();
    expect(pending).toHaveLength(1);

    release.resolve();
    await blocker;
    expect((await active.query()).held).toEqual(pending);
    await active.request(name, { steal: true }, () => {});
    expect(callback).not.toHaveBeenCalled();

    delayed.replay();
    expect(await result).toBeInstanceOf(DOMException);
    expect(await result).toHaveProperty("name", "AbortError");
    expect(callback).toHaveBeenCalledTimes(1);
  });

  test("A delayed grant cannot start a callback after crash recovery", async () => {
    jest.useFakeTimers();
    const disconnect = trackClientConnections();
    const active = createWebLocksInstance();
    const name = generateRandomId();
    const release = defer();
    const blocker = active.request(name, () => release.promise);
    await active.query();
    jest.spyOn(HeartBeat.prototype, "start").mockImplementationOnce(() => {});
    const stale = createDelayedClient();

    const callback = jest.fn(() => neverSettledPromise);
    const result = stale.manager.request(name, callback).catch((err) => err);
    const { pending } = await stale.manager.query();
    expect(pending).toHaveLength(1);
    const replace = defer();
    const granted = defer();
    // 后继回调启动说明回收已提交，此时才向旧持有者投递积压的通知。
    // The next callback starts after the transaction reclaiming the lock has committed.
    // Wait for that callback before replaying the former holder's notifications.
    const replacement = jest.fn(() => {
      granted.resolve();
      return replace.promise;
    });
    const next = active.request(name, replacement);

    release.resolve();
    await blocker;
    expect((await active.query()).held).toEqual(pending);
    try {
      disconnect(pending[0].clientId);
      await jest.advanceTimersByTimeAsync(4000);
      await granted.promise;
      expect(replacement).toHaveBeenCalledTimes(1);
      stale.replay();

      expect(await result).toHaveProperty("name", "AbortError");
      expect(callback).not.toHaveBeenCalled();
    } finally {
      replace.resolve();
      await next;
    }
  });

  test.each(["fulfills", "rejects"])(
    "A stolen request rejects with AbortError when its callback %s before notification",
    async (outcome) => {
      const active = createWebLocksInstance();
      const delayed = createDelayedClient();
      const name = generateRandomId();
      const started = defer();
      const release = defer();
      // 等另一客户端抢占后再结束回调，验证释放事务能识别锁已被抢占。
      // Let the callback finish after another client steals the lock to verify that the
      // release transaction detects the steal.
      const request = delayed.manager.request(name, async () => {
        started.resolve();
        await release.promise;
        if (outcome === "rejects") throw new Error("callback failed");
        return "ok";
      });
      const result = request.catch((error) => error);
      await started.promise;
      const replace = defer();
      const thief = active.request(
        name,
        { steal: true },
        () => replace.promise
      );
      const stolen = await active.query();

      try {
        release.resolve();
        expect(await result).toBeInstanceOf(DOMException);
        expect(await result).toHaveProperty("name", "AbortError");
        delayed.replay();
        expect(stolen.held).toHaveLength(1);
        expect(await active.query()).toEqual(stolen);
      } finally {
        replace.resolve();
        await thief;
      }
    }
  );

  test("A steal in a later task preserves a completed queued shared callback's result", async () => {
    const webLocks = createWebLocksInstance();
    const name = generateRandomId();
    const release = defer();
    const blocker = webLocks.request(name, () => release.promise);
    const ran = defer();
    const callback = jest.fn(() => {
      ran.resolve();
      return "ok";
    });
    const request = webLocks.request(name, { mode: "shared" }, callback);
    expect((await webLocks.query()).pending).toHaveLength(1);

    release.resolve();
    await ran.promise;
    // 等回调完成，但不等 request() 兑现，确保下一任务中的抢占不会覆盖结果。
    // Wait for the callback to finish without awaiting request(). A steal in the next
    // task should preserve the callback's result.
    await sleep(0);
    const thief = webLocks.request(name, { steal: true }, () => {});
    await Promise.all([blocker, thief, expect(request).resolves.toBe("ok")]);
    expect(callback).toHaveBeenCalledTimes(1);
  });
});
