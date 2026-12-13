import type { LockManagerSnapshot } from "./polyfill";

export type LockState = LockManagerSnapshot & { clients: string[] };

const STORE = "locks";
const DATABASE = "$navigator.locks";

// 部分 Safari 14 版本首次 open 不会触发任何事件。超时后拒绝请求，不能切换到另一套锁。
// Some Safari 14 versions fire no events on the first open. Reject on timeout so all
// windows continue to use the same lock store.
function openDatabase(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) {
      reject(
        new DOMException("Web Locks requires IndexedDB.", "NotSupportedError")
      );
      return;
    }
    const open = window.indexedDB.open(name, 1);
    const timer = setTimeout(() => {
      open.onsuccess = () => open.result.close();
      reject(
        new DOMException(
          "Opening the Web Locks database timed out.",
          "TimeoutError"
        )
      );
    }, 10000);
    if (name === DATABASE)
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
  private client?: Promise<IDBDatabase>;

  // 客户端登记前必须持有独立连接。此连接不响应 versionchange 关闭，否则检查方会误判页面已退出。
  // Open a dedicated client connection before registration. Keep it open on
  // versionchange so a probe cannot mistake a live page for one that has exited.
  join(id: string, onClose: () => void) {
    if (this.client) return;
    this.client = openDatabase(id).then(
      (db) => {
        db.onclose = onClose;
        return db;
      },
      (error) => {
        this.client = undefined;
        throw error;
      }
    );
  }

  // 非缓存退出时释放连接，也清理尚未完成登记的空数据库。
  // When the page exits without entering the back-forward cache, close the connection
  // and remove the empty database even if registration is still in progress.
  leave() {
    this.client
      ?.then((db) => {
        db.close();
        window.indexedDB.deleteDatabase(db.name);
      })
      .catch(() => {});
  }

  // 同一窗口的调用共用打开请求，保证冷启动时 request 和 query 也按调用顺序建事务。
  // Share the pending open within a window so request() and query() create transactions
  // in call order even on first use.
  private database() {
    if (!this.connection) {
      this.connection = openDatabase(DATABASE).then(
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

  // 读取、修改和写回锁状态必须共用一个读写事务。拆开后，两个标签页可能读到同一份
  // 持有者名单，各自移除自己，后写入的名单会把另一个已释放的锁加回来。
  // Keep the read, change and write in one readwrite transaction. With separate transactions,
  // two tabs can read the same list of holders, each remove itself, and the last write
  // can restore the lock the other tab released.
  async transact(change?: (state: LockState) => boolean): Promise<LockState> {
    const [db] = await Promise.all([this.database(), this.client]);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, change ? "readwrite" : "readonly");
      const store = tx.objectStore(STORE);
      const read = store.get("state");
      let state: LockState;
      tx.onabort = () =>
        reject(
          tx.error ||
            new DOMException("Lock transaction aborted.", "AbortError")
        );
      tx.oncomplete = () => resolve(state);
      read.onsuccess = () => {
        state = read.result || { held: [], pending: [], clients: [] };
        try {
          // 在 get() 的回调里同步调用 put()，避免 Safari 在异步间隙自动提交事务。
          // Call put() synchronously in the get() handler so Safari cannot commit in an async gap.
          if (change?.(state)) store.put(state, "state");
        } catch (error) {
          tx.onabort = () => reject(error);
          tx.abort();
        }
      };
    });
  }
}
