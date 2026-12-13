export const LOCK_MODE = {
  EXCLUSIVE: "exclusive",
  SHARED: "shared",
} as const;

type LockMode = (typeof LOCK_MODE)[keyof typeof LOCK_MODE];

export interface LockOptions {
  mode: LockMode;
  ifAvailable: boolean;
  steal: boolean;
  signal?: AbortSignal;
}

export type Lock = {
  mode: LockMode;
  name: string;
};

export type LockGrantedCallback = (lock: Readonly<Lock> | null) => any;

export type RequestArgsCase1 = [name: string, callback: LockGrantedCallback];

export type RequestArgsCase2 = [
  name: string,
  options: Partial<LockOptions> | null | undefined,
  callback: LockGrantedCallback,
];

const prefix = "Failed to execute 'request' on 'LockManager': ";

// 用平台 getter 校验接口类型。同源 iframe 的信号也有效，但不属于本窗口的构造函数。
// The platform getter accepts genuine signals from same-origin iframes, which have
// their own AbortSignal constructor.
function checkSignal(signal: AbortSignal) {
  try {
    Object.getOwnPropertyDescriptor(
      AbortSignal.prototype,
      "aborted"
    )!.get!.call(signal);
  } catch {
    throw new TypeError(prefix + "member signal is not of type AbortSignal.");
  }
}

// Web IDL 按字典序读取并转换已声明的成员，包括继承的属性。转换失败后不再访问后续 getter。
// Web IDL reads and converts declared members in lexicographic order, including
// inherited properties. If conversion throws, later getters must not run.
function readOptions(value: RequestArgsCase2[1]): LockOptions {
  if (
    value != null &&
    typeof value !== "object" &&
    typeof value !== "function"
  ) {
    throw new TypeError(prefix + "parameter 2 is not a dictionary.");
  }
  const ifAvailable = Boolean(value?.ifAvailable);
  const rawMode = value?.mode;
  const mode = rawMode === undefined ? LOCK_MODE.EXCLUSIVE : `${rawMode}`;
  if (mode !== LOCK_MODE.EXCLUSIVE && mode !== LOCK_MODE.SHARED) {
    throw new TypeError(
      prefix +
        `The provided value '${mode}' is not a valid enum value of type LockMode.`
    );
  }
  const signal = value?.signal;
  if (signal !== undefined) checkSignal(signal);
  return { ifAvailable, mode, signal, steal: Boolean(value?.steal) };
}

// 在验证 Web Locks 的选项组合之前，按参数顺序执行 Web IDL 转换。异常由 request() 的 Promise 接收。
// Apply Web IDL conversions in argument order before checking option combinations.
// Conversion errors reject the promise returned by request().
export function parseRequest(args: RequestArgsCase1 | RequestArgsCase2) {
  if (args.length < 2) {
    throw new TypeError(
      prefix + `2 arguments required, but only ${args.length} present.`
    );
  }
  const name = `${args[0]}`;
  const options = readOptions(args.length === 2 ? undefined : args[1]);
  const cb = args.length === 2 ? args[1] : args[2];
  if (typeof cb !== "function") {
    throw new TypeError(
      prefix +
        `parameter ${args.length === 2 ? 2 : 3} is not of type 'Function'.`
    );
  }

  const { steal, ifAvailable, mode, signal } = options;
  if (name[0] === "-") {
    throw new DOMException(
      prefix + "Names cannot start with '-'.",
      "NotSupportedError"
    );
  }
  if (steal && ifAvailable) {
    throw new DOMException(
      prefix + "The 'steal' and 'ifAvailable' options cannot be used together.",
      "NotSupportedError"
    );
  }
  if (steal && mode !== LOCK_MODE.EXCLUSIVE) {
    throw new DOMException(
      prefix + "The 'steal' option may only be used with 'exclusive' locks.",
      "NotSupportedError"
    );
  }
  if (signal && (steal || ifAvailable)) {
    throw new DOMException(
      prefix +
        `The 'signal' and '${steal ? "steal" : "ifAvailable"}' options cannot be used together.`,
      "NotSupportedError"
    );
  }
  if (signal?.aborted) throw abortReason(signal);
  return { name, options, cb };
}

// 旧版 AbortSignal 没有 reason。null、false 等显式指定的原因必须原样返回。
// Older AbortSignal implementations lack reason. Preserve explicit reasons such as null
// and false.
export function abortReason(signal: AbortSignal) {
  return signal.reason === undefined
    ? new DOMException("The request was aborted.", "AbortError")
    : signal.reason;
}
