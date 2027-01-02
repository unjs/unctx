import type { AsyncLocalStorage } from "node:async_hooks";

export interface UseContext<T> {
  /**
   * Get the current context. Throws if no context is set.
   */
  use: () => T;
  /**
   * Get the current context. Returns `null` when no context is set.
   */
  tryUse: () => T | null;
  /**
   * Set the context as Singleton Pattern.
   */
  set: (instance?: T, replace?: boolean) => void;
  /**
   * Clear current context.
   */
  unset: () => void;
  /**
   * Exclude a synchronous function with the provided context.
   */
  call: <R>(instance: T, callback: () => R) => R;
  /**
   * Exclude an asynchronous function with the provided context.
   * Requires installing the transform plugin to work properly.
   */
  callAsync: <R>(instance: T, callback: () => R | Promise<R>) => Promise<R>;
}

type OnAsyncRestore = () => void;
type OnAsyncLeave = () => void | OnAsyncRestore;

export interface ContextOptions {
  /**
   * Enable native async context support using `AsyncLocalStorage`.
   */
  asyncContext?: boolean;
  /**
   * Custom `AsyncLocalStorage` implementation.
   *
   * Defaults to `globalThis.AsyncLocalStorage` or the one from `node:async_hooks` if available.
   */
  AsyncLocalStorage?: typeof AsyncLocalStorage;
}

function _getAsyncLocalStorage(): typeof AsyncLocalStorage | undefined {
  return (
    (globalThis as any).AsyncLocalStorage ||
    globalThis.process?.getBuiltinModule?.("node:async_hooks")
      ?.AsyncLocalStorage
  );
}

// Some runtimes (e.g. Cloudflare workerd) don't expose `WeakRef`. Fall back to a
// strong reference: the instance is no longer GC'd early, but behavior is correct.
// https://github.com/unjs/unctx/issues/149
const _WeakRef: typeof WeakRef =
  globalThis.WeakRef ||
  (class StrongRef<T extends object> {
    #value: T;
    constructor(value: T) {
      this.#value = value;
    }
    deref() {
      return this.#value;
    }
  } as unknown as typeof WeakRef);

export function createContext<T = any>(
  opts: ContextOptions = {},
): UseContext<T> {
  let currentInstance: T | undefined;
  let isSingleton = false;
  let restoreToken = {}; // Identifies the latest restore, which owns the pending unset

  const checkConflict = (instance: T | undefined) => {
    if (currentInstance && currentInstance !== instance) {
      throw new Error("Context conflict");
    }
  };

  // Async context support
  let als: AsyncLocalStorage<any>;
  if (opts.asyncContext) {
    const _AsyncLocalStorage: typeof AsyncLocalStorage<any> | undefined =
      opts.AsyncLocalStorage || _getAsyncLocalStorage();
    if (_AsyncLocalStorage) {
      als = new _AsyncLocalStorage();
    } else {
      console.warn("[unctx] `AsyncLocalStorage` is not provided.");
    }
  }

  // Wrap object instances in a WeakRef before storing them in AsyncLocalStorage.
  // A long-lived async resource (e.g. a timer) created inside `als.run()` pins the
  // ALS store for its whole lifetime; storing the instance directly would keep the
  // entire instance alive and leak memory. A WeakRef lets the instance be GC'd while
  // the (tiny) wrapper is retained. Primitives can't be WeakRef targets, so they are
  // stored as-is. https://github.com/unjs/unctx/issues/100
  const _wrapInstance = (instance: T) =>
    als && instance !== null && typeof instance === "object"
      ? { __unctx_weak: new _WeakRef(instance as object) }
      : instance;
  const _unwrapInstance = (store: any) =>
    store && store.__unctx_weak ? store.__unctx_weak.deref() : store;

  const _getCurrentInstance = () => {
    // TODO: Investigate better solution to make sure currentInstance is in sync with AsyncLocalStorage
    // https://github.com/unjs/unctx/issues/100
    if (als /* && currentInstance === undefined */) {
      const store = als.getStore();
      if (store !== undefined) {
        return _unwrapInstance(store);
      }
    }
    return currentInstance;
  };

  return {
    use: () => {
      const _instance = _getCurrentInstance();
      if (_instance === undefined) {
        throw new Error("Context is not available");
      }
      return _instance;
    },
    tryUse: () => {
      return _getCurrentInstance() ?? null;
    },
    set: (instance: T | undefined, replace?: boolean) => {
      if (!replace) {
        checkConflict(instance);
      }
      currentInstance = instance;
      isSingleton = true;
    },
    unset: () => {
      currentInstance = undefined;
      isSingleton = false;
    },
    call: (instance: T, callback) => {
      checkConflict(instance);
      const previousInstance = currentInstance;
      currentInstance = instance;
      try {
        return als ? als.run(_wrapInstance(instance), callback) : callback();
      } finally {
        if (!isSingleton && currentInstance === instance) {
          currentInstance = previousInstance;
        }
      }
    },
    async callAsync(instance: T, callback) {
      let previousInstance = isSingleton ? undefined : currentInstance;
      const previousToken = restoreToken;
      currentInstance = instance;
      const onRestore: OnAsyncRestore = () => {
        currentInstance = instance;
        const token = (restoreToken = {});
        // Clear after the current sync continuation has finished running.
        queueMicrotask(() => {
          if (
            token === restoreToken &&
            currentInstance === instance &&
            !isSingleton
          ) {
            currentInstance = undefined;
          }
        });
      };
      const onLeave: OnAsyncLeave = () =>
        currentInstance === instance ? onRestore : undefined;
      const asyncHandlers = _getAsyncHandlers();
      asyncHandlers.add(onLeave);
      try {
        let r;
        try {
          r = als ? als.run(_wrapInstance(instance), callback) : callback();
        } finally {
          if (!isSingleton && currentInstance === instance) {
            currentInstance = previousInstance;
            // Callback may have restored synchronously. Keep the outer pending unset valid.
            restoreToken = previousToken;
          }
          // Do not keep the outer instance alive while this call is pending
          previousInstance = undefined;
        }
        return await r;
      } finally {
        asyncHandlers.delete(onLeave);
      }
    },
  };
}

export interface ContextNamespace {
  get: <T>(key: string, opts?: ContextOptions) => UseContext<T>;
}

export function createNamespace<T = any>(defaultOpts: ContextOptions = {}) {
  const contexts: Record<string, UseContext<T>> = {};

  return {
    get(key: string, opts: ContextOptions = {}) {
      if (!contexts[key]) {
        contexts[key] = createContext({ ...defaultOpts, ...opts });
      }
      return contexts[key] as UseContext<T>;
    },
  };
}

/* eslint-disable */
const _globalThis = (
  typeof globalThis !== "undefined"
    ? globalThis
    : typeof self !== "undefined"
      ? self
      : typeof global !== "undefined"
        ? global
        : typeof window !== "undefined"
          ? window
          : {}
) as typeof globalThis;
/* eslint-enable */

const globalKey = "__unctx__";

// Installed on first use to prevent side-effects and allow tree-shaking
let _defaultNamespace: ContextNamespace | undefined;
const _getDefaultNamespace = (): ContextNamespace =>
  (_defaultNamespace ||=
    (_globalThis as any)[globalKey] ||
    ((_globalThis as any)[globalKey] = createNamespace()));

export const defaultNamespace: ContextNamespace = {
  get: (key, opts) => _getDefaultNamespace().get(key, opts),
};

export const getContext: <T>(
  key: string,
  opts?: ContextOptions,
) => UseContext<T> = <T>(key: string, opts: ContextOptions = {}) =>
  defaultNamespace.get<T>(key, opts);

export const useContext: <T>(key: string, opts?: ContextOptions) => () => T = <
  T,
>(
  key: string,
  opts: ContextOptions = {},
) => getContext<T>(key, opts).use;

const asyncHandlersKey = "__unctx_async_handlers__";
let _asyncHandlers: Set<OnAsyncLeave> | undefined;
const _getAsyncHandlers = (): Set<OnAsyncLeave> =>
  (_asyncHandlers ||=
    (_globalThis as any)[asyncHandlersKey] ||
    ((_globalThis as any)[asyncHandlersKey] = new Set()));

type AsyncFunction<T> = () => Promise<T>;

export function executeAsync<T>(
  function_: AsyncFunction<T>,
): [Promise<T>, () => void] {
  const restores: OnAsyncRestore[] = [];
  for (const leaveHandler of _getAsyncHandlers()) {
    const restore = leaveHandler();
    if (restore) {
      restores.push(restore);
    }
  }
  const restore = () => {
    for (const restore of restores) {
      restore();
    }
  };
  let awaitable: Promise<T>;
  try {
    awaitable = function_();
  } catch (error) {
    restore();
    throw error;
  }
  if (awaitable && typeof (awaitable as any).then === "function") {
    const source = awaitable;
    // A native promise, as awaiting a subclass takes extra microtasks.
    awaitable = new Promise<T>((resolve, reject) => {
      source.then(resolve, (error) => {
        // Restore in a microtask so it runs before the caller's continuation
        // but after any unset queued by an earlier restore.
        queueMicrotask(restore);
        reject(error);
      });
    });
  }
  return [awaitable, restore];
}

export function withAsyncContext<T = any>(
  function_: AsyncFunction<T>,
  transformed?: boolean,
): AsyncFunction<T> {
  if (!transformed) {
    console.warn(
      "[unctx] `withAsyncContext` needs transformation for async context support in",
      function_,
      "\n",
      function_.toString(),
    );
  }
  return function_;
}
