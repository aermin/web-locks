import { IDBFactory } from "fake-indexeddb";
import { deserialize, serialize } from "v8";

// JSDOM 缺少 structuredClone。用 V8 序列化锁记录，保留无法克隆函数时的报错。
// JSDOM lacks structuredClone. V8 serialization clones lock records and still throws when
// asked to clone a function.
globalThis.structuredClone ??= (value) =>
  deserialize(Uint8Array.from(serialize(value)));

// 同一测试的管理器共享数据库和心跳，其他测试从空库开始。
// Managers in the same test share the database and heartbeat records. Each test starts
// with an empty database.
beforeEach(() => {
  if (typeof window === "undefined") return;
  Object.defineProperty(window, "indexedDB", {
    configurable: true,
    value: new IDBFactory(),
  });
  localStorage.clear();
});

// 触发页面退出，停止各管理器的心跳和通知监听。
// Simulate the page closing so each manager stops its heartbeat and removes its
// notification listeners.
afterEach(() => {
  if (typeof window !== "undefined")
    window.dispatchEvent(new Event("pagehide"));
  jest.restoreAllMocks();
  jest.useRealTimers();
});
