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
  RequestArgsCase1,
  RequestArgsCase2,
  abortReason,
  parseRequest,
} from "./request";

export type { Lock };

const LIB_PREFIX = "$navigator.locks";

enum STORAGE_KEYS {
  REQUEST_QUEUE_MAP = "$navigator.locks-requestQueueMap",
  HELD_LOCK_SET = "$navigator.locks-heldLockSet",
  CLIENT_IDS = "$navigator.locks-clientIds",
}

type ResolveWithCallback = (
  lock: Lock | null,
  release?: () => void,
  canRunCallback?: () => boolean
) => Promise<void>;

export type LockInfo = Lock & {
  clientId: string;
  uuid: string;
};

type Request = LockInfo & {
  resolve: (value?: unknown) => void;
  reject: (reason?: any) => void;
  signal?: AbortSignal;
};

export type LocksInfo = LockInfo[];

interface RequestQueueMap {
  [key: string]: LocksInfo;
}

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
    this._init();
  }

  private _init() {
    this._storeThisClientId();
    const heartBeat = new HeartBeat({ key: this._clientId });
    heartBeat.start();
    // Clean stale clients if pagehide does not fire or a client crashes.
    heartBeat.detect(() => this._cleanUnliveClientLocks());
    this._onPageHide();
  }

  private _getClientIds(): string[] {
    const clientIds = getStorageItem(STORAGE_KEYS.CLIENT_IDS);
    return (clientIds && JSON.parse(clientIds)) || [];
  }

  private _storeClientIds(clientIds: string[]) {
    setStorageItem(STORAGE_KEYS.CLIENT_IDS, JSON.stringify(clientIds));
  }

  private _storeThisClientId() {
    const prevClientIds = this._getClientIds();
    const curClientIds = [...prevClientIds, this._clientId];
    this._storeClientIds(curClientIds);
  }

  // 在 Promise 内完成参数转换，确保非法调用和 getter 抛出的异常都通过拒绝返回。
  public async request(...args: RequestArgsCase1): Promise<any>;
  public async request(...args: RequestArgsCase2): Promise<any>;
  public async request(...args: RequestArgsCase1 | RequestArgsCase2) {
    const self = this;
    return new Promise(function (resolve, reject) {
      const { name, cb, options } = parseRequest(args);
      const request: Request = {
        name,
        mode: options.mode,
        clientId: self._clientId,
        uuid: `${name}-${generateRandomId()}`,
        resolve,
        reject,
        signal: options.signal,
      };

      const resolveWithCB = self._resolveWithCB(cb, resolve, reject);

      let heldLockSet = self._heldLockSet();
      let heldLock = heldLockSet.find((e) => {
        return e.name === request.name;
      });
      const requestLockQueue = self._requestLockQueueMap()[request.name] || [];

      // handle request options
      if (options.steal === true) {
        // one held lock or multiple shared locks of this source should be remove
        heldLockSet = heldLockSet.filter((e) => e.name !== request.name);
        heldLock = heldLockSet.find((e) => {
          return e.name === request.name;
        });
      } else if (options.ifAvailable === true) {
        if (
          (heldLock &&
            !(
              heldLock.mode === LOCK_MODE.SHARED &&
              request.mode === LOCK_MODE.SHARED
            )) ||
          requestLockQueue.length
        ) {
          return resolveWithCB(null);
        } else {
          return self._handleNewHeldLock(request, resolveWithCB);
        }
      }

      self._handleHeldLockAndRequest(
        heldLock,
        request,
        resolveWithCB,
        requestLockQueue,
        heldLockSet
      );
    });
  }

  // add async for align with native api and type
  public async query() {
    return this._query();
  }

  private _pushToLockRequestQueueMap(request: Request) {
    const requestQueueMap = this._requestLockQueueMap();
    const requestQueue = requestQueueMap[request.name] || [];
    requestQueueMap[request.name] = [...requestQueue, request];

    this._storeRequestLockQueueMap(requestQueueMap);
    return request;
  }

  private _pushToHeldLockSet(
    request: Request,
    currentHeldLockSet = this._heldLockSet()
  ) {
    const heldLockSet = [...currentHeldLockSet, request];
    this._storeHeldLockSet(heldLockSet);
    return request;
  }

  // 任意 DOMString 都可以作为队列键，包括 __proto__ 和 constructor。
  private _requestLockQueueMap(): RequestQueueMap {
    const requestQueueMap = getStorageItem(STORAGE_KEYS.REQUEST_QUEUE_MAP);
    return Object.assign(
      Object.create(null),
      JSON.parse(requestQueueMap || "{}")
    );
  }

  private _heldLockSet(): LocksInfo {
    const heldLockSet = getStorageItem(STORAGE_KEYS.HELD_LOCK_SET);
    return (heldLockSet && JSON.parse(heldLockSet)) || [];
  }

  // 被抢占的回调仍可能结束，此时释放操作应保留抢占者的锁和队列。
  private _updateHeldAndRequestLocks(request: Request) {
    const heldLockSet = this._heldLockSet();
    const heldLockIndex = heldLockSet.findIndex(
      (lock) => lock.uuid === request.uuid
    );
    if (heldLockIndex === -1) {
      this._handleHeldLockBeSteal(request);
      return;
    }

    heldLockSet.splice(heldLockIndex, 1);
    const requestLockQueueMap = this._requestLockQueueMap();
    if (
      this._grantPendingLocks(request.name, heldLockSet, requestLockQueueMap)
    ) {
      this._storeHeldLockSetAndRequestLockQueueMap(
        heldLockSet,
        requestLockQueueMap
      );
    } else {
      this._storeHeldLockSet(heldLockSet);
    }
  }

  // 按队首请求与同名持有锁的兼容性授予锁。连续的共享请求可以一起获批。
  private _grantPendingLocks(
    name: string,
    heldLockSet: LocksInfo,
    requestLockQueueMap: RequestQueueMap
  ): boolean {
    const queue = requestLockQueueMap[name] || [];
    const head = queue[0];
    if (
      !head ||
      heldLockSet.some(
        (lock) =>
          lock.name === name &&
          (head.mode === LOCK_MODE.EXCLUSIVE ||
            lock.mode === LOCK_MODE.EXCLUSIVE)
      )
    ) {
      return false;
    }

    let count = 1;
    if (head.mode === LOCK_MODE.SHARED) {
      const firstExclusive = queue.findIndex(
        (lock) => lock.mode === LOCK_MODE.EXCLUSIVE
      );
      count = firstExclusive === -1 ? queue.length : firstExclusive;
    }
    queue.slice(0, count).forEach((lock) => heldLockSet.push(lock));
    requestLockQueueMap[name] = queue.slice(count);
    return true;
  }

  private _handleHeldLockAndRequest(
    heldLock: LockInfo | undefined,
    request: Request,
    resolveWithCB: ResolveWithCallback,
    requestLockQueue: LocksInfo,
    heldLockSet: LocksInfo
  ) {
    if (heldLock) {
      if (heldLock.mode === LOCK_MODE.EXCLUSIVE) {
        this._handleNewLockRequest(request, resolveWithCB);
      } else if (heldLock.mode === LOCK_MODE.SHARED) {
        // if this request lock is shared lock and is first request lock of this queue, then push held locks set
        if (
          request.mode === LOCK_MODE.SHARED &&
          requestLockQueue.length === 0
        ) {
          this._handleNewHeldLock(request, resolveWithCB, heldLockSet);
        } else {
          this._handleNewLockRequest(request, resolveWithCB);
        }
      }
    } else {
      this._handleNewHeldLock(request, resolveWithCB, heldLockSet);
    }
  }

  // 移除排队请求后重新检查队首。独占请求取消后，共享请求可以与当前持有者并行。
  private _abortPending(request: Request, unsubscribe: () => void) {
    request.reject(abortReason(request.signal!));
    const queues = this._requestLockQueueMap();
    const queue = queues[request.name] || [];
    const index = queue.findIndex((lock) => lock.uuid === request.uuid);
    // 如果另一页面已授予锁，保留通知监听，由 _runHeldLockCallback 释放持有记录。
    if (index === -1) return;
    unsubscribe();
    queue.splice(index, 1);
    const held = this._heldLockSet();
    if (this._grantPendingLocks(request.name, held, queues)) {
      this._storeHeldLockSetAndRequestLockQueueMap(held, queues);
    } else {
      this._storeRequestLockQueueMap(queues);
    }
  }

  // 在微任务中运行回调，等持有记录移除后再兑现 request() 返回的 Promise。
  private _resolveWithCB(
    cb: LockGrantedCallback,
    resolve: (value?: unknown) => void,
    reject: (reason?: any) => void
  ): ResolveWithCallback {
    return (lock, release, canRunCallback) =>
      Promise.resolve()
        .then(async () => {
          if (canRunCallback && !canRunCallback()) return;
          try {
            return await cb(lock);
          } finally {
            release?.();
          }
        })
        .then(resolve, reject);
  }

  private async _handleNewHeldLock(
    request: Request,
    resolveWithCB: ResolveWithCallback,
    currentHeldLockSet?: LocksInfo
  ) {
    this._pushToHeldLockSet(request, currentHeldLockSet);

    await this._runHeldLockCallback(request, resolveWithCB);
  }

  // 回调运行期间持续监听抢占，使 request() 可以在回调结束前拒绝。
  private async _runHeldLockCallback(
    request: Request,
    resolveWithCB: ResolveWithCallback
  ) {
    // 两种授予路径都按任务顺序调用回调，避免排队的请求抢在已授予的异名锁之前。
    await new Promise((resolve) => setTimeout(resolve, 0));

    if (request.signal?.aborted) {
      request.reject(abortReason(request.signal));
      this._updateHeldAndRequestLocks(request);
      return;
    }

    // 抢占后的回调仍可执行。心跳回收的客户端不能凭旧授予通知开始操作资源。
    const canRunCallback = () => {
      if (this._isInHeldLockSet(request.uuid)) return true;

      unsubscribe();
      if (this._getClientIds().includes(request.clientId)) {
        this._handleHeldLockBeSteal(request);
        return true;
      }
      request.reject(
        new DOMException("The lock's client expired.", "AbortError")
      );
      return false;
    };
    const unsubscribe = onStorageChange(
      STORAGE_KEYS.HELD_LOCK_SET,
      canRunCallback
    );

    return resolveWithCB(
      { name: request.name, mode: request.mode },
      () => {
        unsubscribe();
        this._updateHeldAndRequestLocks(request);
      },
      canRunCallback
    );
  }

  private _handleHeldLockBeSteal(request: Request) {
    request.reject(
      new DOMException(
        "Lock broken by another request with the 'steal' option.",
        "AbortError"
      )
    );
  }

  private _storeHeldLockSet(heldLockSet: LocksInfo) {
    setStorageItem(STORAGE_KEYS.HELD_LOCK_SET, JSON.stringify(heldLockSet));
  }

  private _storeRequestLockQueueMap(requestLockQueueMap: RequestQueueMap) {
    setStorageItem(
      STORAGE_KEYS.REQUEST_QUEUE_MAP,
      JSON.stringify(requestLockQueueMap)
    );
  }

  private _isInHeldLockSet(uuid: string) {
    return this._heldLockSet().some((e) => e.uuid === uuid);
  }

  // 等待任一页面把该请求放入持有集合，再切换到持有期间的抢占监听。
  private _handleNewLockRequest(
    request: Request,
    resolveWithCB: ResolveWithCallback
  ) {
    this._pushToLockRequestQueueMap(request);
    const abort = () => this._abortPending(request, unsubscribe);
    // 按通知中的快照识别授予，避免后续抢占已覆盖 localStorage 时漏掉该请求。
    const unsubscribe = onStorageChange(STORAGE_KEYS.HELD_LOCK_SET, (value) => {
      const heldLockSet: LocksInfo = (value && JSON.parse(value)) || [];
      if (heldLockSet.some((lock) => lock.uuid === request.uuid)) {
        unsubscribe();
        request.signal?.removeEventListener("abort", abort);
        void this._runHeldLockCallback(request, resolveWithCB);
      }
    });
    request.signal?.addEventListener("abort", abort, { once: true });
  }

  private _storeHeldLockSetAndRequestLockQueueMap(
    heldLockSet: LocksInfo,
    requestLockQueueMap: RequestQueueMap
  ) {
    this._storeHeldLockSet(heldLockSet);
    this._storeRequestLockQueueMap(requestLockQueueMap);
  }

  private _query() {
    const queryResult: LockManagerSnapshot = {
      held: this._heldLockSet(),
      pending: [],
    };
    const requestLockQueueMap = this._requestLockQueueMap();
    for (const name in requestLockQueueMap) {
      const requestLockQueue = requestLockQueueMap[name];
      queryResult.pending = queryResult.pending.concat(requestLockQueue);
    }
    return queryResult;
  }

  private _onPageHide() {
    window.addEventListener("pagehide", (event) => {
      if (!event.persisted) {
        this._cleanClientLocksByClientId(this._clientId);
      }
    });
  }

  // 先移除离开客户端的所有请求，再用剩余持有锁判断队列能否继续。
  private _cleanClientLocksByClientId(clientId: string) {
    const requestLockQueueMap = this._requestLockQueueMap();
    this._cleanRequestLockQueueByClientId(requestLockQueueMap, clientId);

    const releasedNames = new Set<string>();
    const heldLockSet = this._heldLockSet().filter((lock) => {
      if (lock.clientId !== clientId) return true;
      releasedNames.add(lock.name);
      return false;
    });
    releasedNames.forEach((name) => {
      this._grantPendingLocks(name, heldLockSet, requestLockQueueMap);
    });
    this._storeHeldLockSetAndRequestLockQueueMap(
      heldLockSet,
      requestLockQueueMap
    );
  }

  private _cleanRequestLockQueueByClientId(
    requestLockQueueMap: RequestQueueMap,
    clientId: string
  ) {
    for (const sourceName in requestLockQueueMap) {
      const requestLockQueue = requestLockQueueMap[sourceName];
      requestLockQueueMap[sourceName] = requestLockQueue.filter(
        (requestLock) => requestLock.clientId !== clientId
      );
    }
  }

  private _cleanUnliveClientLocks() {
    const uniqueClientIds = [...new Set(this._getClientIds())];
    const expiredClientIds = new Set(
      uniqueClientIds.filter((clientId) => {
        const timeStamp = getStorageItem(clientId);
        return !timeStamp || Date.now() - Number(timeStamp) > 3100;
      })
    );
    if (!expiredClientIds.size) return;

    // 先注销过期客户端，随后发布的持有集合变更才能与显式抢占区分开。
    this._storeClientIds(
      uniqueClientIds.filter((clientId) => !expiredClientIds.has(clientId))
    );
    expiredClientIds.forEach((clientId) => {
      removeStorageItem(clientId);
      this._cleanClientLocksByClientId(clientId);
    });
  }
}
