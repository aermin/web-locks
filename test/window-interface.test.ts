import type { LockManager } from "../src/index";

// 每个用例都重新执行入口，以便覆盖安全上下文和原生实现存在时的分支。
// Reload the entry point for each test to exercise the secure-context and native
// implementation checks.
function load(secure: boolean) {
  Object.defineProperty(window, "isSecureContext", {
    value: secure,
    configurable: true,
  });
  jest.isolateModules(() => require("../src/index"));
  return navigator.locks as unknown as LockManager;
}

describe("Window Web Locks interface", () => {
  // pagehide 释放调度器和心跳，删除接口以便下个用例重新安装。
  // Dispatch pagehide to stop the scheduler and heartbeat, then remove the interfaces so
  // the next test can install them again.
  afterEach(() => {
    window.dispatchEvent(new Event("pagehide"));
    Reflect.deleteProperty(Navigator.prototype, "locks");
    Reflect.deleteProperty(window, "Lock");
    Reflect.deleteProperty(window, "LockManager");
    Reflect.deleteProperty(window, "isSecureContext");
  });

  test("Insecure windows do not expose the interfaces", () => {
    expect(load(false)).toBeUndefined();
    expect("LockManager" in window).toBe(false);
    expect("Lock" in window).toBe(false);
  });

  test("An existing manager remains untouched", () => {
    const native = {};
    Object.defineProperty(Navigator.prototype, "locks", {
      value: native,
      configurable: true,
    });
    expect(load(true)).toBe(native);
  });

  test("Detached documents reject before reserved-name validation", async () => {
    const manager = load(true);
    const view = jest
      .spyOn(document, "defaultView", "get")
      .mockReturnValue(null);
    try {
      await expect(manager.request("-", jest.fn())).rejects.toMatchObject({
        name: "InvalidStateError",
      });
      await expect(manager.query()).rejects.toMatchObject({
        name: "InvalidStateError",
      });
    } finally {
      view.mockRestore();
    }
  });

  test("Interfaces reject construction and unbranded receivers", async () => {
    const manager = load(true);
    expect(() => new window.LockManager()).toThrow(TypeError);
    expect(() => new window.Lock()).toThrow(TypeError);
    expect(() => Navigator.prototype.locks).toThrow(TypeError);
    expect(() => window.Lock.prototype.name).toThrow(TypeError);
    expect(Object.prototype.toString.call(manager)).toBe(
      "[object LockManager]"
    );
    expect(manager.request.length).toBe(2);
    await expect(
      Reflect.apply(manager.request, {}, ["x", jest.fn()])
    ).rejects.toBeInstanceOf(TypeError);
    await expect(Reflect.apply(manager.query, {}, [])).rejects.toBeInstanceOf(
      TypeError
    );
  });

  test("Read-only attributes are inherited and snapshots exclude internal IDs", async () => {
    const manager = load(true);
    expect(navigator.locks).toBe(manager);
    expect(manager).toBeInstanceOf(window.LockManager);
    expect(
      Object.getOwnPropertyDescriptor(Navigator.prototype, "locks")?.set
    ).toBeUndefined();
    // 只有在回调期间查询，才能检查持有记录对外暴露的字段。
    // Query inside the callback while the lock is held to inspect the fields exposed in
    // the held record.
    await manager.request("x", async (lock) => {
      expect(lock).toBeInstanceOf(window.Lock);
      expect(Reflect.set(lock!, "mode", "shared")).toBe(false);
      expect(lock?.mode).toBe("exclusive");
      expect((await manager.query()).held).toEqual([
        { name: "x", mode: "exclusive", clientId: expect.any(String) },
      ]);
    });
  });

  test("DOMString conversion gives 42 and '42' the same resource", async () => {
    const manager = load(true);
    // 用 ifAvailable 检查两个输入是否竞争同一个锁，避免嵌套等待。
    // Use ifAvailable to check whether both inputs compete for the same lock without
    // making the inner request wait.
    await manager.request(42 as unknown as string, async (lock) => {
      expect(lock?.name).toBe("42");
      expect(
        await manager.request("42", { ifAvailable: true }, (other) => other)
      ).toBeNull();
    });
  });

  test("Only declared dictionary members are read, once and in IDL order", async () => {
    const manager = load(true);
    const reads: string[] = [];
    const options = new Proxy(
      Object.create({
        mode: { toString: () => "shared" },
        ifAvailable: 1,
      }),
      {
        // 记录继承属性的访问顺序，保证字典转换没有复制其他字段。
        // Track the order of property reads, including inherited properties, to verify
        // that dictionary conversion reads only the declared members.
        get(target, key) {
          reads.push(String(key));
          return Reflect.get(target, key);
        },
      }
    );
    const mode = await manager.request("x", options, (lock) => lock?.mode);
    expect(mode).toBe("shared");
    expect(reads).toEqual(["ifAvailable", "mode", "signal", "steal"]);

    // 已持有独占锁时，非零的 ifAvailable 应立即让回调收到 null。
    // With the exclusive lock held, a nonzero ifAvailable value should pass null to the
    // callback without waiting for the lock.
    await manager.request("x", async () => {
      expect(await manager.request("x", options, (lock) => lock)).toBeNull();
    });
  });

  test.each([null, undefined, { mode: undefined }])(
    "Missing options or mode default to exclusive (%p)",
    async (options) => {
      const result = await load(true).request(
        "x",
        options,
        (lock) => lock?.mode
      );
      expect(result).toBe("exclusive");
    }
  );

  test("Conversion failures reject before reserved-name and callback checks", async () => {
    const manager = load(true);
    const error = new Error("mode getter");
    const options = {
      get mode() {
        throw error;
      },
    };
    await expect(
      Reflect.apply(manager.request, manager, ["-x", options, null])
    ).rejects.toBe(error);
    for (const args of [
      [Symbol(), jest.fn()],
      ["x", 42, jest.fn()],
      ["-x", { signal: null, steal: true }, jest.fn()],
    ]) {
      await expect(
        Reflect.apply(manager.request, manager, args)
      ).rejects.toBeInstanceOf(TypeError);
    }
  });

  test("Signals from another Window implement the same AbortSignal interface", async () => {
    const manager = load(true);
    const frame = document.createElement("iframe");
    document.body.appendChild(frame);
    try {
      const other = frame.contentWindow as Window & typeof globalThis;
      const controller = new other.AbortController();
      expect(controller.signal).not.toBeInstanceOf(AbortSignal);
      controller.abort(false);
      await expect(
        manager.request("x", { signal: controller.signal }, jest.fn())
      ).rejects.toBe(false);
    } finally {
      frame.remove();
    }
  });

  test.each([false, 0, "", null])(
    "A synchronous abort preserves the reason %p",
    async (reason) => {
      const manager = load(true);
      const controller = new AbortController();
      const callback = jest.fn();
      const request = manager.request(
        "x",
        { signal: controller.signal },
        callback
      );
      controller.abort(reason);
      await expect(request).rejects.toBe(reason);
      expect(callback).not.toHaveBeenCalled();
    }
  );
});
