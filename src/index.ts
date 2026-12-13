import {
  LockManager as Scheduler,
  Lock as GrantedLock,
  LockInfo as RecordInfo,
} from "./polyfill";

export type Lock = Readonly<GrantedLock>;
export type LockInfo = Pick<RecordInfo, "name" | "mode" | "clientId">;
export type LocksInfo = LockInfo[];
export interface LockManagerSnapshot {
  held: LocksInfo;
  pending: LocksInfo;
}
export interface LockManager {
  request: Scheduler["request"];
  query(): Promise<LockManagerSnapshot>;
}

// Web IDL 接口对象不能直接构造。显式命名可避免压缩器改写对外暴露的接口名。
// These Web IDL interfaces cannot be constructed directly. Set their public names
// explicitly so they survive minification.
function expose(name: string, prototype: object) {
  const constructor = function () {
    throw new TypeError("Illegal constructor");
  };
  Object.defineProperty(constructor, "name", { value: name });
  Object.defineProperty(constructor, "prototype", {
    value: prototype,
    writable: false,
  });
  Object.defineProperty(prototype, "constructor", {
    value: constructor,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(prototype, Symbol.toStringTag, {
    value: name,
    configurable: true,
  });
  Object.defineProperty(window, name, {
    value: constructor,
    writable: true,
    configurable: true,
  });
  return prototype;
}

// query() 的字典只返回规范字段。调度器仍用内部 UUID 区分同一页面的多次请求。
// Expose only the fields defined for query(). The scheduler uses UUIDs internally to
// distinguish requests from the same page.
function toInfo({ name, mode, clientId }: RecordInfo): LockInfo {
  return { clientId, mode, name };
}

// 把只读属性放到原型上，与调度器保存的可变记录隔离。
// Read-only getters on the prototype keep the scheduler's mutable records private.
function install() {
  const attributes = new WeakMap<object, GrantedLock>();
  const lockPrototype = expose("Lock", {
    get name() {
      return attributes.get(this)!.name;
    },
    get mode() {
      return attributes.get(this)!.mode;
    },
  });
  const owner = document;
  const nav = window.navigator;
  let scheduler: Scheduler | undefined;
  // iframe 移除后仍可保留 manager 的引用。先检查原文档，再初始化可能被沙箱拒绝的存储。
  // A caller can retain the manager after its iframe is removed. Check its document
  // before accessing storage, which the sandbox may block.
  function getScheduler(receiver: unknown) {
    if (receiver !== manager) throw new TypeError("Illegal invocation");
    if (!owner.defaultView || owner.defaultView.closed) {
      throw new DOMException(
        "The document is no longer active.",
        "InvalidStateError"
      );
    }
    return scheduler ?? (scheduler = new Scheduler());
  }
  const operations = {
    // 两种重载都保留原始参数个数，由调度器校验。ifAvailable 未命中时原样传递 null。
    // Preserve the argument count so the scheduler can validate either overload. Pass
    // null through when an ifAvailable request cannot acquire the lock.
    request(this: unknown, _name: string, _optionsOrCallback: unknown) {
      let target: Scheduler;
      try {
        target = getScheduler(this);
      } catch (error) {
        return Promise.reject(error);
      }
      const args = Array.prototype.slice.call(arguments);
      const index = args.length >= 3 ? 2 : 1;
      const callback = args[index];
      if (typeof callback === "function") {
        // 只在授予锁时构造接口实例，回调结果交给调度器决定释放时机。
        // Create a Lock object only for a granted request. The scheduler uses the
        // callback's result to determine when to release it.
        args[index] = (info: GrantedLock | null) => {
          if (!info) return callback(null);
          const lock: Lock = Object.create(lockPrototype);
          attributes.set(lock, info);
          return callback(lock);
        };
      }
      return target.request.apply(
        target,
        args as Parameters<Scheduler["request"]>
      );
    },
    // 非法接收者也必须得到被拒绝的 Promise。
    // Calling query() with an invalid receiver must also return a rejected promise.
    async query(this: unknown) {
      const { held, pending } = await getScheduler(this).query();
      return { held: held.map(toInfo), pending: pending.map(toInfo) };
    },
  };
  const manager: LockManager = Object.create(expose("LockManager", operations));
  const navigatorProperties = {
    // Navigator 的接口属性只能通过对应的实例访问。
    // Only the navigator that owns this manager can use the getter.
    get locks() {
      if ((this as object) !== nav) throw new TypeError("Illegal invocation");
      return manager;
    },
  };
  Object.defineProperty(
    Navigator.prototype,
    "locks",
    Object.getOwnPropertyDescriptor(navigatorProperties, "locks")!
  );
}

if (
  typeof window !== "undefined" &&
  window.isSecureContext &&
  !("locks" in window.navigator)
) {
  install();
}
