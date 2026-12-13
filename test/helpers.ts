import { LockManager } from "../src/polyfill";
export * from "../src/sleep";
export * from "../src/polyfill";

export function createWebLocksInstance() {
  return new LockManager();
}

// 模拟页面崩溃时只断开指定客户端的连接，保留未经过 pagehide 清理的锁和心跳记录。
// Simulate a page crash by closing only the specified client's connection. Its lock and
// heartbeat records remain because pagehide never runs.
export function trackClientConnections() {
  const connections = new Map<string, IDBDatabase>();
  const open = indexedDB.open.bind(indexedDB);
  // 监听 success，避免覆盖管理器的 onsuccess 或额外打开一个阻止删除的连接。
  // Listen for success to preserve the manager's onsuccess handler and avoid opening
  // another connection that would block database deletion.
  jest.spyOn(indexedDB, "open").mockImplementation((name, version) => {
    const request = open(name, version);
    request.addEventListener("success", () =>
      connections.set(name, request.result)
    );
    return request;
  });
  return (clientId: string) => connections.get(clientId)!.close();
}

export function defer() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export const neverSettledPromise = new Promise((resolve) => {
  /* never */
});
