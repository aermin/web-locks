import type { LockManagerSnapshot } from "./polyfill";

export type LockState = LockManagerSnapshot & { clients: string[] };

const STORE = "locks";

// 部分 Safari 14 版本首次 open 不会触发任何事件。超时后拒绝请求，不能切换到另一套锁。
function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) {
      reject(
        new DOMException("Web Locks requires IndexedDB.", "NotSupportedError")
      );
      return;
    }
    const open = window.indexedDB.open("$navigator.locks", 1);
    const timer = setTimeout(() => {
      open.onsuccess = () => open.result.close();
      reject(
        new DOMException(
          "Opening the Web Locks database timed out.",
          "TimeoutError"
        )
      );
    }, 10000);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => {
      clearTimeout(timer);
      reject(open.error);
    };
    open.onsuccess = () => {
      clearTimeout(timer);
      resolve(open.result);
    };
  });
}

export class LockStore {
  private connection?: Promise<IDBDatabase>;

  // 同一窗口的调用共用打开请求，保证冷启动时 request 和 query 也按调用顺序建事务。
  private database() {
    if (!this.connection) {
      this.connection = openDatabase().then(
        (db) => {
          db.onversionchange = () => {
            db.close();
            this.connection = undefined;
          };
          db.onclose = () => {
            this.connection = undefined;
          };
          return db;
        },
        (error) => {
          this.connection = undefined;
          throw error;
        }
      );
    }
    return this.connection;
  }

  // 必须在 get 的事件内完成修改和 put，避免 Safari 在异步间隙自动提交事务。
  async transact(change?: (state: LockState) => boolean): Promise<LockState> {
    const db = await this.database();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, change ? "readwrite" : "readonly");
      const store = tx.objectStore(STORE);
      const read = store.get("state");
      let state: LockState;
      let failure: unknown;
      tx.onabort = () =>
        reject(
          failure ||
            tx.error ||
            new DOMException("Lock transaction aborted.", "AbortError")
        );
      tx.oncomplete = () => resolve(state);
      read.onsuccess = () => {
        state = read.result || { held: [], pending: [], clients: [] };
        try {
          if (change?.(state)) store.put(state, "state");
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
    });
  }
}
