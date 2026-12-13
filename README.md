<h2 align="center">web-locks polyfill</h2>

<h3 align="center">

![push workflow](https://github.com/aermin/web-locks/actions/workflows/push.yml/badge.svg)
![release workflow](https://github.com/aermin/web-locks/actions/workflows/release.yml/badge.svg)
![npm](https://img.shields.io/npm/v/navigator.locks)
![license](https://img.shields.io/github/license/aermin/web-locks)

</h3>

This [Web Locks API](https://www.w3.org/TR/web-locks/) polyfill installs `navigator.locks` only in browser windows where `isSecureContext` is true and native Web Locks is absent. It supports same-partition windows and frames. Workers and named storage buckets are outside its scope.

Callbacks receive a `Lock` with read-only `name` and `mode` attributes. Public `query()` records contain `name`, `mode` and `clientId`. The polyfill generates its own client IDs, which do not match Service Worker client IDs. The internal `uuid` is no longer exposed.

## Storage and upgrades

The polyfill requires writable IndexedDB and localStorage. IndexedDB transactions update the held locks and request queue together. localStorage carries change notifications and client heartbeats.

Each participating window holds a connection to an empty IndexedDB database named after its client ID. A missed heartbeat triggers a background check. Other windows reclaim that client’s locks only after the browser [confirms the connection is gone](https://www.w3.org/TR/IndexedDB/#deleting-a-database). A stalled page with an open connection keeps its locks. After an unexpected exit, `query()` can briefly show stale locks and `ifAvailable` can return `null` until recovery finishes.

If the browser forcibly closes the connection or clears site data, the client can lose its locks. As with `steal`, rejecting the request cannot stop a callback that has already started. Back-forward cache behavior depends on the browser.

If IndexedDB is unavailable or fails to open, `request()` and `query()` reject. An open request that stays pending for 10 seconds rejects with `TimeoutError`. There is no localStorage-only fallback. Pages with native Web Locks do not use either store through this package.

Before upgrading from 0.9.x or an earlier localStorage-only release, let ongoing work finish, close the old pages and load the new version in every tab and frame. Older pages cannot see locks in IndexedDB. A new page rejects requests and queries with `InvalidStateError` if it detects a recent legacy heartbeat or a legacy held or pending lock. It cannot stop an older page that starts later. Make sure cached bundles are updated too. To roll back, let all work finish and close every tab and frame using the IndexedDB version before reopening the earlier version.

If a crashed legacy page left lock records behind, first verify that **all** old pages have stopped. Only then remove the stale `$navigator.locks-heldLockSet` and `$navigator.locks-requestQueueMap` entries from that origin's localStorage. The polyfill does not delete or import legacy locks.

## Installation

```
// with npm
npm install navigator.locks

// with yarn
yarn add navigator.locks
```

## Usage

Just import It.

```js
import "navigator.locks";

navigator.locks.request("my_resource", async (lock) => {
  // The lock has been acquired.
  await do_something();
  await do_something_else();
  // Now the lock will be released.
});
```

```ts
// if you use Typescript, could import these types to use
import type {
  LockManager,
  Lock,
  LockInfo,
  LockManagerSnapshot,
  LocksInfo,
} from "navigator.locks";
```

> `navigator.locks` API usage follow [MDN API Doc](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API)

## Online demo

[Open the multi-tab playground](https://www.aermin.top/web-lock-example/). The default mode runs the published release candidate. You can also select **Native Web Locks** to try the same controls with your browser’s implementation.

Open three tabs in the same mode. Choose **Hold shared** in the first two and **Hold exclusive** in the third. Release one reader and watch the writer stay pending. Release the other and the writer acquires the lock.

[Demo source and browser tests](https://github.com/aermin/web-lock-example) · [Original CodeSandbox demo](https://ytqq5.csb.app/)

## Process

### All API ✅

- navigator.locks.request

- navigator.locks.request options:

  _mode_: `exclusive` | `shared`

  _ifAvailable_

  _steal_

  _signal_

- navigator.locks.query

### CI/CD ✅

### Unit test ✅
