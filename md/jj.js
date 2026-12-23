/**
 * 请求级资源作用域与上下文工具
 *
 * 运行环境：原生支持显式资源管理的宿主（Node.js 24+、Chrome/Edge 134+、Firefox 141+）。
 *
 * 使用约束：
 * 1. use 不可逃逸出作用域；并发获取资源请用 Promise.allSettled 等全部落定。
 *    （Promise.all 提前失败时，迟到的资源无法再登记，会泄漏）
 * 2. use.bind() / use.move() 会转出所有权，必须作为最后一步直接 return，否则之后抛错将无人释放。
 * 3. 返回可释放对象的工厂，调用方必须接管：use(await factory())。
 * 4. bind() 的目标须在 bind 之后才能交给 use()：use() 在登记时就锁定了释放方法。
 * 5. 取消与超时是协作式的：需透传 use.ctx.signal，或调用 use.throwIfAborted()；
 *    忽略 signal 的回调不会被打断，超时后仍可能正常返回。
 * 6. 作用域退出时先 abort signal 再释放资源：清理回调中的 I/O 不要使用 use.ctx.signal，
 *    bind 出去的对象也不要继续持有它。
 * 7. use.ctx 仅浅冻结。
 */

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/** 合并上下文并冻结；signal 只叠加、不覆盖 */
function mergeCtx(parent, extra, ...signals) {
    const ctx = { ...parent, ...extra };
    const sources = [parent?.signal, extra?.signal, ...signals].filter(Boolean);
    if (sources.length > 0) {
        ctx.signal = AbortSignal.any(sources);
    }
    return Object.freeze(ctx);
}

/** 将 stack 持有资源的所有权移交给 target：先释放新资源，再执行 target 原有清理 */
function bind(stack, target) {
    if (Object(target) !== target) {
        throw new TypeError('use.bind(target) requires an object or function.');
    }
    if (stack.disposed) {
        throw new ReferenceError('Stack has already been disposed.');
    }

    const isAsync = stack instanceof AsyncDisposableStack;
    const [key, otherKey] = isAsync
        ? [Symbol.asyncDispose, Symbol.dispose]
        : [Symbol.dispose, Symbol.asyncDispose];

    // 两种协议并存时，using / await using 只会调用其中一个，另一侧的资源将泄漏
    if (target[otherKey] != null) {
        throw new TypeError(`Cannot bind: target already implements ${String(otherKey)}.`);
    }
    const prev = target[key];
    if (prev != null && typeof prev !== 'function') {
        throw new TypeError(`Existing ${String(key)} property is not a function.`);
    }

    const owned = new stack.constructor();
    // 先挂载：target 冻结或只读时在此抛错，资源仍由当前作用域回收
    target[key] = isAsync ? () => owned.disposeAsync() : () => owned.dispose();

    if (prev) {
        owned.defer(() => prev.call(target));
    }
    owned.use(stack.move());
    return target;
}

function createUse(stack, ctx, controller) {
    return Object.assign((value) => stack.use(value), {
        ctx,
        adopt: (value, onDispose) => stack.adopt(value, onDispose),
        defer: (onDispose) => stack.defer(onDispose),
        move: () => stack.move(),
        bind: (target) => bind(stack, target),
        throwIfAborted: () => ctx.signal?.throwIfAborted(),

        cancel(reason) {
            if (!controller) {
                throw new Error('use.cancel() requires a cancelable scope.');
            }
            controller.abort(reason);
        },

        // 派生子作用域：继承 ctx 与 signal
        tx: (fn, extra) => tx(fn, mergeCtx(ctx, extra)),
        txAsync: (fn, extra) => txAsync(fn, mergeCtx(ctx, extra)),
        withCancel: (fn, extra) => txWithCancel(fn, mergeCtx(ctx, extra)),
        withTimeout: (fn, timeoutMs, extra) => txWithTimeout(fn, timeoutMs, mergeCtx(ctx, extra)),
    });
}

/** 同步资源作用域 */
export function tx(fn, ctx) {
    // 异步函数与生成器的函数体会在资源释放后才（继续）执行，须在调用前拦截
    if (/Async|Generator/.test(fn?.[Symbol.toStringTag])) {
        throw new TypeError('tx() only accepts synchronous functions; use txAsync() instead.');
    }

    using stack = new DisposableStack();
    const result = fn(createUse(stack, mergeCtx(ctx)));

    if (typeof result?.then === 'function') {
        if (result instanceof Promise) {
            result.catch(() => { }); // 避免额外的 unhandled rejection
        }
        throw new TypeError('tx() callback returned a promise; use txAsync() instead.');
    }
    return result;
}

/** 异步作用域内核；有 controller 时，退出先 abort 再释放资源 */
async function run(fn, ctx, controller) {
    await using stack = new AsyncDisposableStack();
    try {
        return await fn(createUse(stack, ctx, controller));
    } finally {
        controller?.abort(new DOMException('Scope exited.', 'AbortError'));
    }
}

function runCancelable(fn, ctx, ...signals) {
    const controller = new AbortController();
    return run(fn, mergeCtx(ctx, null, controller.signal, ...signals), controller);
}

/** 异步资源作用域 */
export async function txAsync(fn, ctx) {
    return run(fn, mergeCtx(ctx));
}

/** 可取消异步作用域 */
export async function txWithCancel(fn, ctx) {
    return runCancelable(fn, ctx);
}

/** 带超时的可取消作用域 */
export async function txWithTimeout(fn, timeoutMs, ctx) {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMEOUT_MS) {
        throw new RangeError(`timeoutMs must be between 0 and ${MAX_TIMEOUT_MS}.`);
    }
    return runCancelable(fn, ctx, AbortSignal.timeout(timeoutMs));
}

