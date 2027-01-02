import { describe, it, expect, vi } from "vitest";
import { createContext, executeAsync, withAsyncContext } from "../src/index.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const noop = () => {};

describe("callAsync", () => {
  it("call and use", async () => {
    const context = createContext();
    expect(context.tryUse()).toBe(null);

    const result = await Promise.all([
      context.callAsync("A", async () => {
        expect(context.use()).toBe("A");
        await sleep(1);
        expect(context.use()).toBe("A");
        return context.use();
      }),
      context.callAsync("B", async () => {
        expect(context.use()).toBe("B");
        await sleep(1);
        expect(context.use()).toBe("B");
        return context.use();
      }),
      context.callAsync("C", async () => {
        await sleep(5);
        expect(context.use()).toBe("C");
        return context.use();
      }),
    ]);

    expect(result).toEqual(["A", "B", "C"]);
  });

  it("non transformed should unset context", async () => {
    const context = createContext();
    const _callAsync = context.callAsync; // Skip transform
    await _callAsync("A", async () => {
      expect(context.tryUse()).toBe("A");
      await sleep(1);
      expect(context.tryUse()).toBe(null);
    });
  });

  it("withAsyncContext", async () => {
    const context = createContext();
    const _callAsync = context.callAsync; // Skip transform
    await _callAsync(
      "A",
      withAsyncContext(async () => {
        expect(context.use()).toBe("A");
        await sleep(1);
        expect(context.use()).toBe("A");
      }),
    );
  });

  it("withAsyncContext + try/catch", async () => {
    const context = createContext();
    const _callAsync = context.callAsync; // Skip transform

    const promise = async () => {
      await sleep(1);
      throw new Error("error");
    };
    await _callAsync(
      "A",
      withAsyncContext(async () => {
        expect(context.use()).toBe("A");
        try {
          await promise();
        } catch {
          // ignore
        }
        expect(context.use()).toBe("A");
      }),
    );
  });

  it("withAsyncContext (not transformed)", async () => {
    const context = createContext();
    const _callAsync = context.callAsync; // Skip transform
    const _withAsyncContext = withAsyncContext;

    const _warn = console.warn;

    console.warn = vi.fn();
    await _callAsync(
      "A",
      _withAsyncContext(async () => {
        expect(context.use()).toBe("A");
        await sleep(1);
        expect(context.tryUse()).toBe(null);
      }),
    );

    expect(console.warn).toHaveBeenCalledOnce();

    console.warn = _warn;
  });

  it("expression-bodied arrow restores context and returns value", async () => {
    const context = createContext();
    const result = await context.callAsync(
      "A",
      async () => (await sleep(1).then(() => "x")) + context.use(),
    );
    expect(result).toBe("xA");
  });

  it("withAsyncContext + expression-bodied arrow", async () => {
    const context = createContext();
    const _callAsync = context.callAsync; // Skip transform
    const result = await _callAsync(
      "A",
      withAsyncContext(
        async () => (await sleep(1).then(() => "x")) + context.use(),
      ),
    );
    expect(result).toBe("xA");
  });

  it("await but no async fn", async () => {
    const context = createContext();
    await context.callAsync("A", async () => {
      expect(context.use()).toBe("A");
      await noop();
      expect(context.use()).toBe("A");
      await Promise.resolve();
      expect(context.use()).toBe("A");
      return context.use();
    });
  });

  it("unsets context while waiting on a later await", async () => {
    const context = createContext();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const promise = context.callAsync("A", async () => {
      expect(context.use()).toBe("A");
      await sleep(1);
      expect(context.use()).toBe("A");
      await gate;
      expect(context.use()).toBe("A");
    });

    await sleep(5);
    expect(context.tryUse()).toBe(null);
    release();
    await promise;
    expect(context.tryUse()).toBe(null);
  });

  it("unsets context after it has settled", async () => {
    const context = createContext();
    await context.callAsync("A", async () => {
      expect(context.use()).toBe("A");
      await sleep(1);
      expect(context.use()).toBe("A");
    });

    await sleep(10);
    expect(context.tryUse()).toBe(null);
  });

  it("unsets context after it has rejected", async () => {
    const context = createContext();
    await expect(
      context.callAsync("A", async () => {
        expect(context.use()).toBe("A");
        await sleep(1);
        expect(context.use()).toBe("A");
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(context.tryUse()).toBe(null);
  });

  it("keeps context in catch after a rejected promise subclass", async () => {
    class CustomPromise<T> extends Promise<T> {}
    const context = createContext();

    await context.callAsync("A", async () => {
      try {
        await new CustomPromise((_, reject) =>
          setTimeout(() => reject(new Error("boom")), 1),
        );
      } catch {
        expect(context.use()).toBe("A");
      }
    });

    await sleep(1);
    expect(context.tryUse()).toBeFalsy();
  });

  it("keeps context in catch after a rejected thenable without catch", async () => {
    const context = createContext();
    const thenable = () =>
      ({
        // eslint-disable-next-line unicorn/no-thenable
        then: (_: unknown, reject: (error: Error) => void) =>
          setTimeout(() => reject(new Error("boom")), 1),
      }) as unknown as Promise<void>;

    await context.callAsync("A", async () => {
      await sleep(1);
      try {
        await thenable();
      } catch {
        expect(context.use()).toBe("A");
      }
      expect(context.use()).toBe("A");
    });

    await sleep(1);
    expect(context.tryUse()).toBe(null);
  });

  it("keeps context in try/catch/finally after a rejected await", async () => {
    const context = createContext();
    const rejecting = async () => {
      await sleep(1);
      throw new Error("boom");
    };

    await context.callAsync("A", async () => {
      try {
        await rejecting();
      } catch {
        expect(context.use()).toBe("A");
      } finally {
        expect(context.use()).toBe("A");
      }
      expect(context.use()).toBe("A");
    });

    await sleep(1);
    expect(context.tryUse()).toBe(null);
  });

  it("unsets context after a synchronous throw in an awaited expression", async () => {
    const context = createContext();
    const throwSync = () => {
      throw new Error("sync");
    };

    await context.callAsync("A", async () => {
      await sleep(1);
      try {
        await throwSync();
      } catch {
        expect(context.use()).toBe("A");
      }
      expect(context.use()).toBe("A");
    });

    await sleep(1);
    expect(context.tryUse()).toBe(null);
  });

  it("nested callAsync restores each context", async () => {
    const context = createContext();
    const result = await context.callAsync("outer", async () => {
      expect(context.use()).toBe("outer");
      await sleep(1);
      expect(context.use()).toBe("outer");
      const inner = await context.callAsync("inner", async () => {
        expect(context.use()).toBe("inner");
        await sleep(1);
        expect(context.use()).toBe("inner");
        return "inner-done";
      });
      expect(context.use()).toBe("outer");
      return inner;
    });

    expect(result).toBe("inner-done");
    await sleep(1);
    expect(context.tryUse()).toBe(null);
  });

  it("overlapping calls with different contexts stay separate", async () => {
    const context = createContext();
    let releaseA!: () => void;
    let releaseB!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const gateB = new Promise<void>((resolve) => {
      releaseB = resolve;
    });

    const promiseA = context.callAsync("A", async () => {
      await sleep(1);
      expect(context.use()).toBe("A");
      await gateA;
      expect(context.use()).toBe("A");
    });
    const promiseB = context.callAsync("B", async () => {
      await sleep(2);
      expect(context.use()).toBe("B");
      await gateB;
      expect(context.use()).toBe("B");
    });

    await sleep(5);
    expect(context.tryUse()).toBe(null);
    releaseA();
    await promiseA;
    expect(context.tryUse()).toBe(null);
    releaseB();
    await promiseB;
    await sleep(1);
    expect(context.tryUse()).toBe(null);
  });

  it("executeAsync restores and unsets context", async () => {
    const context = createContext();
    const _callAsync = context.callAsync; // Skip transform
    await _callAsync("A", async () => {
      const [__temp, __restore] = executeAsync(() => sleep(1));
      await __temp;
      __restore();
      expect(context.use()).toBe("A");
    });

    await sleep(1);
    expect(context.tryUse()).toBe(null);
  });

  it("keeps a singleton context across transformed callAsync", async () => {
    const context = createContext();
    context.set("S");
    await context.callAsync("S", async () => {
      expect(context.use()).toBe("S");
      await sleep(1);
      expect(context.use()).toBe("S");
    });
    await sleep(1);
    expect(context.use()).toBe("S");
    context.unset();
  });

  it("call nested inside a transformed async function", async () => {
    const context = createContext();
    await context.callAsync("A", async () => {
      expect(context.use()).toBe("A");
      await sleep(1);
      expect(context.use()).toBe("A");
      const value = context.call("A", () => {
        expect(context.use()).toBe("A");
        return "ok";
      });
      expect(value).toBe("ok");
      expect(context.use()).toBe("A");
    });
    await sleep(1);
    expect(context.tryUse()).toBe(null);
  });

  it("asyncContext keeps ALS context and unsets outside context", async () => {
    const context = createContext({ asyncContext: true });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let timerContext: string | null = null;

    const promise = context.callAsync("A", async () => {
      setTimeout(() => {
        timerContext = context.tryUse();
      }, 5);
      await sleep(1);
      expect(context.use()).toBe("A");
      await gate;
      expect(context.use()).toBe("A");
    });

    await sleep(3);
    expect(context.tryUse()).toBe(null);
    release();
    await promise;
    expect(context.tryUse()).toBe(null);
    await sleep(10);
    expect(timerContext).toBe("A");
    expect(context.tryUse()).toBe(null);
  });

  it("nested callAsync keeps the outer context", async () => {
    const context = createContext();
    await context.callAsync("A", () => {
      context.callAsync("B", noop);
      expect(context.tryUse()).toBe("A");
    });
    expect(context.tryUse()).toBe(null);
  });

  it("does not restore the instance of a finished call", async () => {
    const context = createContext();
    await context.callAsync("A", async () => {
      await sleep(1);
    });
    const _callAsync = context.callAsync; // Skip transform
    await _callAsync("B", noop);
    expect(context.tryUse()).toBe(null);
  });

  it("does not restore the instance of a suspended call", async () => {
    const context = createContext();
    const a = context.callAsync("A", async () => {
      await sleep(1);
      await sleep(5);
    });
    await sleep(3);
    const _callAsync = context.callAsync; // Skip transform
    const b = _callAsync("B", noop);
    expect(context.tryUse()).toBe(null);
    await Promise.all([a, b]);
  });

  it("nested callAsync that throws keeps the outer context", async () => {
    const context = createContext();
    await context.callAsync("A", () => {
      context
        .callAsync("B", () => {
          throw new Error("B");
        })
        .catch(noop);
      expect(context.tryUse()).toBe("A");
    });
  });

  it("does not restore an unset singleton in a nested callAsync", async () => {
    const context = createContext();
    await context.callAsync("A", () => {
      context.set("S", true);
      context.callAsync("B", () => {
        context.unset();
      });
      expect(context.tryUse()).toBe(null);
      expect(context.call("C", () => context.use())).toBe("C");
    });
  });

  it("does not bring back an unset singleton after a synchronous restore", async () => {
    const context = createContext();
    context.set("S");
    await context.callAsync("B", () => {
      const [, restore] = executeAsync(async () => {});
      context.unset();
      restore();
    });
    expect(context.tryUse()).toBe(null);
  });

  it("nested callAsync after an await keeps the outer context", async () => {
    const context = createContext();
    await context.callAsync("A", async () => {
      await sleep(1);
      context.callAsync("B", noop);
      expect(context.tryUse()).toBe("A");
      const inner = context.callAsync("C", async () => {
        await sleep(1);
        expect(context.tryUse()).toBe("C");
      });
      expect(context.tryUse()).toBe("A");
      await inner;
      expect(context.tryUse()).toBe("A");
    });
    await sleep(1);
    expect(context.tryUse()).toBe(null);
  });

  it("callAsync nested in call keeps the outer context", () => {
    const context = createContext();
    context.call("A", () => {
      context.callAsync("B", noop);
      expect(context.tryUse()).toBe("A");
    });
    expect(context.tryUse()).toBe(null);
  });

  it("unsets context after a nested callAsync restores synchronously", async () => {
    const context = createContext();
    const throwSync = () => {
      throw new Error("sync");
    };
    await context.callAsync("A", async () => {
      await sleep(1);
      context
        .callAsync("B", async () => {
          await throwSync();
        })
        .catch(noop);
      expect(context.tryUse()).toBe("A");
    });
    await sleep(1);
    expect(context.tryUse()).toBe(null);
  });
});
