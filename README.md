<h2 align="center">web-locks polyfill</h2>

<h3 align="center">

![push workflow](https://github.com/aermin/web-locks/actions/workflows/push.yml/badge.svg)
![release workflow](https://github.com/aermin/web-locks/actions/workflows/release.yml/badge.svg)
![npm](https://img.shields.io/npm/v/navigator.locks)
![license](https://img.shields.io/github/license/aermin/web-locks)

</h3>

This [Web Locks API](https://www.w3.org/TR/web-locks/) polyfill installs `navigator.locks` only in browser windows where `isSecureContext` is true and native Web Locks is absent. It supports same-partition windows and frames. Workers and named storage buckets are outside its scope.

Callbacks receive a `Lock` with read-only `name` and `mode` attributes. Public `query()` records contain `name`, `mode` and `clientId`. The polyfill generates its own client IDs, which do not match Service Worker client IDs. The internal `uuid` is no longer exposed.

The localStorage implementation can lose simultaneous updates across tabs. It can also mistake a stalled page for a closed page when heartbeats stop.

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

[demo link](https://ytqq5.csb.app/)

> You could open two tabs of this API unsupported browser, operate the lock buttons to experience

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
