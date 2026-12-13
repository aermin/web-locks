import { LockStore, LockState } from "./lockStore";
import { HeartBeat } from "./heartBeat";
import {
  onStorageChange,
  getStorageItem,
  setStorageItem,
  removeStorageItem,
} from "./localStorageSubscribe";
import {
  LOCK_MODE,
  Lock,
  LockGrantedCallback,
  LockOptions,
  RequestArgsCase1,
  RequestArgsCase2,
  abortReason,
  parseRequest,
} from "./request";

export type { Lock };

const LIB_PREFIX = "$navigator.locks";

const CHANGE_KEY = "$navigator.locks-change";

export type LockInfo = Lock & {
  clientId: string;
  uuid: string;
};

type Request = {
  info: LockInfo;
  cb: LockGrantedCallback;
  started?: boolean;
  resolve: (value?: unknown) => void;
  reject: (reason?: any) => void;
  closeSignal?: () => void;
  signal?: AbortSignal;
};

export type LocksInfo = LockInfo[];

export interface LockManagerSnapshot {
  held: LocksInfo;
  pending: LocksInfo;
}

export function generateRandomId() {
  return `${new Date().getTime()}-${String(Math.random()).substring(2)}`;
}

export class LockManager {
  private _clientId: string;

  constructor() {
    this._clientId = `${LIB_PREFIX}-clientId-${generateRandomId()}`;
    this.leave = this._init();
  }

  private store = new LockStore();
  private active = new Map<string, Request>();
  private scheduled = new Set<Request>();
  private failedReleases = new Set<string>();
  private closed = false;
  private leave: () => void;
  private heartBeat?: HeartBeat;
  private probes = new Set<string>();

  // storage 只唤醒等待者，实际的授予结果始终从已提交的事务中读取。
  // Storage events wake waiters. Read the committed lock state to see which requests
  // were granted.
  private _init() {
    const unsubscribe = onStorageChange(CHANGE_KEY, () => {
      if (this.active.size) void this.refresh();
    });
    // 页面退出和连接被强制关闭都终止该客户端，停止心跳以免阻止其他页面回收。
    // Leaving the page or forcibly closing its connection ends this client. Stop its
    // heartbeat so other pages can reclaim its locks.
    const leave = () => {
      if (this.closed) return;
      this.closed = true;
      unsubscribe();
      this.heartBeat?.destroy();
      this.expireRequests();
      this.store.leave();
      if (this.heartBeat) {
        removeStorageItem(this._clientId);
        void this.refresh(true, this._clientId);
      }
    };
    window.addEventListener("pagehide", (event) => {
      if (!event.persisted) leave();
    });
    return leave;
  }

  // 只在首次成功写入心跳后启动定时器，避免查询或存储受限的页面持续写入。
  // Start the timers only after the first heartbeat write succeeds. Pages that only call
  // query() or cannot write to storage avoid periodic writes.
  private startHeartBeat() {
    if (this.heartBeat) return;
    const heartBeat = new HeartBeat({ key: this._clientId });
    heartBeat.start();
    this.heartBeat = heartBeat;
    this.heartBeat.detect(() => {
      if (this.active.size || this.failedReleases.size) void this.refresh(true);
    });
  }

  // 旧版只读 localStorage。检测到旧版客户端或遗留锁时拒绝加入，避免并行授予两把独占锁。
  // Older clients read lock state only from localStorage. Refuse to join if an old
  // client or lock remains, so both versions cannot grant the same exclusive lock.
  private checkLegacyLocks() {
    const held = JSON.parse(
      getStorageItem("$navigator.locks-heldLockSet") || "[]"
    );
    const queues = JSON.parse(
      getStorageItem("$navigator.locks-requestQueueMap") || "{}"
    );
    const ids: string[] = JSON.parse(
      getStorageItem("$navigator.locks-clientIds") || "[]"
    );
    if (
      held.length ||
      Object.keys(queues).some((name) => queues[name].length) ||
      ids.some((id) => Date.now() - Number(getStorageItem(id)) <= 3100)
    ) {
      throw new DOMException(
        "Close pages running the old Web Locks polyfill before upgrading.",
        "InvalidStateError"
      );
    }
  }

  // 将可克隆的锁信息写入事务，回调和 AbortSignal 始终留在发起请求的页面。
  // Write only cloneable lock data in the transaction. The callback and AbortSignal stay
  // on the page that made the request.
  public async request(...args: RequestArgsCase1): Promise<any>;
  public async request(...args: RequestArgsCase2): Promise<any>;
  public async request(...args: RequestArgsCase1 | RequestArgsCase2) {
    return new Promise((resolve, reject) => {
      const { name, cb, options } = parseRequest(args);
      const { mode, signal } = options;
      const info = {
        name,
        mode,
        uuid: name + "-" + generateRandomId(),
        clientId: this._clientId,
      };
      const request: Request = { info, cb, resolve, reject, signal };
      this.enqueue(request, options).catch(reject);
    });
  }

  // 抢占只移除同名持有者，其他请求保持排队顺序。ifAvailable 不能越过已有等待者。
  // Stealing displaces only holders of the named lock and preserves queue order. An
  // ifAvailable request cannot bypass earlier waiters. If blocked, it calls back with
  // null without waiting.
  private async enqueue(request: Request, options: LockOptions) {
    const { info, signal } = request;
    let unavailable = false;
    if (this.closed) throw this.expiredError();
    this.store.join(this._clientId, this.leave);
    let cleaned = false;
    const state = await this.store.transact((s) => {
      if (this.closed) throw this.expiredError();
      this.checkLegacyLocks();
      if (signal?.aborted) throw abortReason(signal);
      cleaned = this.cleanup(s);
      if (!s.clients.includes(this._clientId)) {
        this.startHeartBeat();
        s.clients.push(this._clientId);
      }
      if (options.steal) {
        s.held = s.held.filter((lock) => lock.name !== info.name);
        s.held.push(info);
      } else {
        s.pending.push(info);
        this.grant(info.name, s);
        if (options.ifAvailable && s.pending.includes(info)) {
          s.pending.pop();
          unavailable = true;
        }
      }
      return true;
    });

    if (this.closed) throw this.expiredError();
    this.probeClients(state);
    // 普通入队不会改变其他窗口的持有者，只有回收或抢占需要唤醒它们。
    // Enqueuing a request leaves other windows' locks in place. Wake those windows only
    // when reclaiming or stealing locks.
    if (cleaned || options.steal) this.notify();
    if (unavailable) {
      this.apply(state);
      const cb = request.cb;
      request.resolve(cb(null));
      return;
    }
    this.active.set(info.uuid, request);
    if (signal) {
      const abort = () => this.abort(request, signal);
      signal.addEventListener("abort", abort);
      request.closeSignal = () => {
        signal.removeEventListener("abort", abort);
        request.closeSignal = undefined;
      };
      if (signal.aborted) abort();
    }
    this.apply(state);
  }

  // 从同一个事务读取持有者和等待者，避免 query 看见授予前后的混合状态。
  // Read held and pending locks in one transaction so query() sees a consistent snapshot
  // even if a lock is granted concurrently.
  public async query(): Promise<LockManagerSnapshot> {
    this.checkLegacyLocks();
    const state = await this.store.transact();
    this.probeClients(state);
    return { held: state.held, pending: state.pending };
  }

  // 同名请求按顺序处理。首个不兼容的请求会挡住后续请求。
  // Process requests for each name in order. The first incompatible request blocks all
  // later requests for that name.
  private grant(name: string, state: LockState) {
    let holder = state.held.find((lock) => lock.name === name);
    let blocked = false;
    state.pending = state.pending.filter((lock) => {
      if (blocked || lock.name !== name) return true;
      if (
        holder &&
        (holder.mode === LOCK_MODE.EXCLUSIVE ||
          lock.mode === LOCK_MODE.EXCLUSIVE)
      ) {
        blocked = true;
        return true;
      }
      state.held.push(lock);
      holder = lock;
      return false;
    });
  }

  // 提交后才通知其他窗口。通知写入失败时它们仍会在下一次心跳读取已提交的结果。
  // Notify other windows after commit. If the notification write fails, they can still
  // read the committed state on their next heartbeat.
  private notify() {
    try {
      setStorageItem(CHANGE_KEY, generateRandomId());
    } catch {
      // 事务已提交，通知失败不能撤销授予。
      // The transaction has committed, so a failed notification cannot undo the grant.
    }
  }

  // 队列与持有集合原子更新。存活客户端的请求从两者中消失，说明授予之后被抢占了。
  // The queue and held locks change atomically. If a live client's active request
  // disappears from both, its lock was granted and then stolen.
  private apply(state: LockState) {
    const held = new Set(state.held.map((lock) => lock.uuid));
    const pending = new Set(state.pending.map((lock) => lock.uuid));
    this.failedReleases.forEach((id) => {
      if (!held.has(id) && !pending.has(id)) this.failedReleases.delete(id);
    });
    if (!state.clients.includes(this._clientId)) {
      this.expireRequests();
      return;
    }
    let deferCallback = this.scheduled.size > 0;
    this.active.forEach((request, uuid) => {
      if (pending.has(uuid)) {
        // 其他监听器可以停止 abort 事件传播。排队期间也要能发现已取消的请求。
        // Another listener can stop the abort event from reaching ours. Check the signal
        // to catch an abort while the request is queued.
        if (request.signal?.aborted) this.abort(request, request.signal);
        return;
      }
      if (!held.has(uuid)) {
        this.active.delete(uuid);
        request.closeSignal?.();
        request.reject(this.stealError());
      }
      if (request.started || this.scheduled.has(request)) return;
      if (deferCallback) {
        // 每个授予回调独占一次任务，让前一个回调的所有微任务先运行。
        // Run each grant callback in its own task so all microtasks from the previous
        // callback run first.
        this.scheduled.add(request);
        setTimeout(() => {
          if (this.scheduled.delete(request)) this.startCallback(request);
        }, 0);
      } else {
        deferCallback = true;
        this.startCallback(request);
      }
    });
  }

  // 授予与执行回调之间仍可取消。回调一旦开始，之后的 abort 不再影响它。
  // A request can still be aborted after the grant and before its callback starts. Once
  // the callback starts, aborting the signal has no effect on it.
  private startCallback(request: Request) {
    if (request.signal?.aborted) {
      this.abort(request, request.signal);
      return;
    }
    request.started = true;
    request.closeSignal?.();
    this.run(request).then(request.resolve, request.reject);
  }

  private stealError() {
    return new DOMException(
      "Lock broken by another request with the 'steal' option.",
      "AbortError"
    );
  }

  // 回调成功和失败都先提交释放。抢占通知晚到时，事务中的 UUID 检查仍能识别抢占。
  // Commit the release before settling the request, whether the callback succeeds or
  // fails. Checking the UUID in the transaction catches a stolen lock even if its
  // notification arrives late.
  private async run(request: Request) {
    const { name, mode, uuid } = request.info;
    try {
      const callback = request.cb;
      return await callback({ name, mode });
    } finally {
      if (this.active.delete(uuid) && !(await this.remove(request.info))) {
        throw this.stealError();
      }
    }
  }

  // 删除已结束或已取消的请求。若写入失败，心跳或下一次申请会重试，避免残留锁永久阻塞队列。
  // Remove finished or aborted requests. If the write fails, the next heartbeat or
  // request retries it so a stale lock cannot block the queue indefinitely.
  private async remove({ uuid, name }: LockInfo) {
    let removed = false;
    const state = await this.store
      .transact((s) => {
        const list = s.held.some((l) => l.uuid === uuid) ? s.held : s.pending;
        const index = list.findIndex((l) => l.uuid === uuid);
        if (index < 0) return false;
        list.splice(index, 1);
        this.grant(name, s);
        removed = true;
        return true;
      })
      .catch((error) => {
        this.failedReleases.add(uuid);
        throw error;
      });
    this.apply(state);
    if (removed) this.notify();
    return removed;
  }

  // 通知到达前可能已授予锁，此时取消仍需移除持有记录。
  // A request can be granted before its page gets the notification. If it is aborted in
  // that interval, remove the held lock.
  private abort(request: Request, signal: AbortSignal) {
    if (!signal.aborted || !this.active.delete(request.info.uuid)) return;
    this.scheduled.delete(request);
    request.closeSignal?.();
    this.remove(request.info).then(
      () => request.reject(abortReason(signal)),
      request.reject
    );
  }

  private expiredError() {
    return new DOMException("The lock's client expired.", "AbortError");
  }

  // 已失去客户端身份的窗口不能在延迟通知到达时执行原回调。
  // Once this client expires, late notifications must never start its old callbacks.
  private expireRequests() {
    this.scheduled.clear();
    this.active.forEach((request) => {
      request.closeSignal?.();
      request.reject(this.expiredError());
    });
    this.active.clear();
  }

  // 心跳超时只触发检查。删除空数据库成功，才说明该页面不再持有连接。
  // 页面忙时删除会等到连接关闭，不能让它阻塞锁状态的事务。
  // A missed heartbeat triggers a check. Only successful deletion of the client's empty
  // database confirms that the page no longer holds a connection. Deletion can wait for a
  // busy page to close its connection, so keep it outside lock state transactions.
  private probeClients(state: LockState) {
    if (this.closed) return;
    state.clients.forEach((id) => {
      if (
        id === this._clientId ||
        this.probes.has(id) ||
        !id.startsWith(LIB_PREFIX + "-clientId-")
      )
        return;
      try {
        const stamp = getStorageItem(id);
        if (stamp && Date.now() - Number(stamp) <= 3100) return;
        const probe = window.indexedDB.deleteDatabase(id);
        this.probes.add(id);
        probe.onerror = () => this.probes.delete(id);
        probe.onsuccess = () => {
          this.refresh(true, id).then(() => this.probes.delete(id));
        };
      } catch {
        // 无法核实连接是否关闭时保留锁，下一次心跳可重新检查。
        // Keep the locks if the connection might still be open. The next heartbeat can
        // check again.
      }
    });
  }

  // 只清理确认退出的客户端和写入失败的释放操作，并重新检查受影响的队列。
  // Remove locks only for confirmed departures or failed releases, then check the
  // affected queues for new grants.
  private cleanup(state: LockState, departed?: string) {
    if (!departed && !this.failedReleases.size) return false;
    const names = new Set<string>();
    const keep = (lock: LockInfo) => {
      if (lock.clientId !== departed && !this.failedReleases.has(lock.uuid))
        return true;
      names.add(lock.name);
      return false;
    };
    state.clients = state.clients.filter((id) => id !== departed);
    state.held = state.held.filter(keep);
    state.pending = state.pending.filter(keep);
    names.forEach((name) => this.grant(name, state));
    if (departed) removeStorageItem(departed);
    return true;
  }

  // 延迟或乱序的事件不能直接触发回调。读取失败时保留请求，由下次心跳重试。
  // Read committed state before running callbacks because events can arrive late or out
  // of order. If the read fails, keep the requests for the next heartbeat to retry.
  private async refresh(cleanup = false, departed?: string) {
    let changed = false;
    const state = await this.store
      .transact(
        cleanup
          ? (s) => {
              changed = this.cleanup(s, departed);
              return changed;
            }
          : undefined
      )
      .catch(() => undefined);
    if (!state) return;
    if (cleanup) this.probeClients(state);
    this.apply(state);
    if (changed) this.notify();
  }
}
