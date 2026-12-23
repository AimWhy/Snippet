delete globalThis.DisposableStack;
delete globalThis.AsyncDisposableStack;
delete globalThis.SuppressedError;

/** 按需补齐缺失的原生能力；已有原生实现时不做任何覆盖 */
Symbol.dispose ??= Symbol.for('Symbol.dispose');
Symbol.asyncDispose ??= Symbol.for('Symbol.asyncDispose');

globalThis.SuppressedError ??= class SuppressedError extends Error {
    name = 'SuppressedError';

    constructor(error, suppressed, message) {
        super(message);
        this.error = error;
        this.suppressed = suppressed;
    }
};

const REGISTER = Symbol('register');
const DRAIN = Symbol('drain');

class BaseStack {
    #jobs = [];
    #disposed = false;

    get disposed() {
        return this.#disposed;
    }

    #assertActive() {
        if (this.#disposed) {
            throw new ReferenceError('Stack has already been disposed.');
        }
    }

    #push(fn, job) {
        this.#assertActive();
        if (typeof fn !== 'function') {
            throw new TypeError('Disposer must be a function.');
        }
        this.#jobs.push(job);
    }

    adopt(value, onDispose) {
        this.#push(onDispose, () => onDispose(value));
        return value;
    }

    defer(onDispose) {
        this.#push(onDispose, () => onDispose());
    }

    move() {
        this.#assertActive();
        const next = new this.constructor();
        next.#jobs = this.#jobs;
        this.#jobs = [];
        this.#disposed = true;
        return next;
    }

    [REGISTER](value, dispose) {
        if (value == null) {
            this.#assertActive();
        } else {
            this.#push(dispose, () => dispose.call(value));
        }
        return value;
    }

    /** 取出待执行任务（LIFO）并标记为已释放 */
    [DRAIN]() {
        this.#disposed = true;
        return this.#jobs.splice(0).reverse();
    }
}

const chain = (errors, error) => [errors.length ? new SuppressedError(error, errors[0]) : error];

globalThis.DisposableStack ??= class DisposableStack extends BaseStack {
    use(value) {
        return this[REGISTER](value, value?.[Symbol.dispose]);
    }

    dispose() {
        let errors = [];
        for (const job of this[DRAIN]()) {
            try {
                job();
            } catch (e) {
                errors = chain(errors, e);
            }
        }
        if (errors.length) {
            throw errors[0];
        }
    }

    [Symbol.dispose]() {
        this.dispose();
    }
};

globalThis.AsyncDisposableStack ??= class AsyncDisposableStack extends BaseStack {
    use(value) {
        return this[REGISTER](value, value?.[Symbol.asyncDispose] ?? value?.[Symbol.dispose]);
    }

    async disposeAsync() {
        let errors = [];
        for (const job of this[DRAIN]()) {
            try {
                await job();
            } catch (e) {
                errors = chain(errors, e);
            }
        }
        if (errors.length) {
            throw errors[0];
        }
    }

    [Symbol.asyncDispose]() {
        return this.disposeAsync();
    }
};

// Safari < 17.4；任一来源中止后，会自动解绑其余监听
AbortSignal.any ??= (signals) => {
    const controller = new AbortController();
    for (const source of signals) {
        if (source.aborted) {
            controller.abort(source.reason);
            break;
        }
        source.addEventListener('abort', () => controller.abort(source.reason), {
            signal: controller.signal,
        });
    }
    return controller.signal;
};

/**
 * 请求级资源作用域与上下文工具（不依赖 using 语法）
 *
 * 运行环境：Safari 16.4+ 等现代浏览器、Node.js 20+；缺失的原生能力由上方 polyfill 补齐。
 *
 * 约束与注意事项：
 * 1. tx() 只接受同步函数，且会拦截返回 thenable/Promise 的回调；异步逻辑请用 txAsync / txWithCancel / txWithTimeout。
 * 2. 取消与超时是协作式的：需透传 use.ctx.signal，或在关键节点调用 use.throwIfAborted()。
 * 3. 可取消作用域退出时，会先 abort signal，再释放资源。因此：
 *    - 清理回调里的 I/O（如 rollback）不要使用 use.ctx.signal；
 *    - bind 出去的对象不要继续持有该 signal。
 * 4. 经异步作用域 bind() 的对象不可再交由同步 tx() 管理，否则新绑定的异步资源会被漏掉。
 * 5. use 不可逃逸出作用域；use.ctx 仅浅冻结。
 * 6. Safari < 17.4 使用 AbortSignal.any polyfill 时，避免在非可取消作用域中反复向长生命周期父 signal 叠加永不中止的子 signal。
 */

const MAX_TIMEOUT_MS = 0x7fffffff;

/** 合并上下文；signal 只叠加、不覆盖，且忽略 undefined 以免擦除父级 signal */
function mergeCtx(parent, extra) {
    const ctx = { ...parent, ...extra };
    const signals = [...new Set([parent?.signal, extra?.signal].filter(Boolean))];
    if (signals.length === 1) {
        ctx.signal = signals[0];
    } else if (signals.length > 1) {
        ctx.signal = AbortSignal.any(signals);
    }
    return Object.freeze(ctx);
}

function createUse(stack, ctx, controller) {
    const use = (value) => stack.use(value);

    Object.assign(use, {
        stack,
        ctx,
        adopt: (value, onDispose) => stack.adopt(value, onDispose),
        defer: (onDispose) => stack.defer(onDispose),
        move: () => stack.move(),
        throwIfAborted: () => ctx.signal?.throwIfAborted(),

        cancel(reason) {
            if (!controller) {
                throw new Error('use.cancel() requires txWithCancel / txWithTimeout.');
            }
            controller.abort(reason);
        },

        /** 将当前资源的所有权移交给 target：先释放新资源，再执行 target 原有清理 */
        bind(target) {
            if (target === null || (typeof target !== 'object' && typeof target !== 'function')) {
                throw new TypeError('use.bind(target) requires an object or function.');
            }
            if (stack.disposed) {
                throw new ReferenceError('Stack has already been disposed.');
            }

            const isAsync = stack instanceof AsyncDisposableStack;
            if (!isAsync && target[Symbol.asyncDispose] != null) {
                // 否则外层 await using / txAsync 会优先走 asyncDispose，本次绑定的资源永远不会释放
                throw new TypeError('Cannot bind sync resources to an async disposable target.');
            }

            const key = isAsync ? Symbol.asyncDispose : Symbol.dispose;
            const prev = isAsync
                ? target[Symbol.asyncDispose] ?? target[Symbol.dispose]
                : target[Symbol.dispose];
            if (prev != null && typeof prev !== 'function') {
                throw new TypeError(`Existing ${String(key)} property is not a function.`);
            }

            const owned = isAsync ? new AsyncDisposableStack() : new DisposableStack();

            // 校验全部通过后再挂载：若 target 冻结或只读，此行直接抛错，资源仍由当前作用域回收
            target[key] = isAsync ? () => owned.disposeAsync() : () => owned.dispose();

            if (prev) {
                owned.defer(() => prev.call(target));
            }
            owned.use(stack.move());
            return target;
        },

        // 派生子作用域：继承 ctx 与 signal
        tx: (fn, extra) => tx(fn, mergeCtx(ctx, extra)),
        txAsync: (fn, extra) => txAsync(fn, mergeCtx(ctx, extra)),
        withCancel: (fn, extra) => txWithCancel(fn, mergeCtx(ctx, extra)),
        withTimeout: (fn, timeoutMs, extra) => txWithTimeout(fn, timeoutMs, mergeCtx(ctx, extra)),
    });

    return use;
}

/** 同步资源作用域 */
export function tx(fn, ctx) {
    if (fn?.constructor?.name === 'AsyncFunction') {
        throw new TypeError('tx() does not accept async functions; use txAsync() instead.');
    }

    const stack = new DisposableStack();
    let failed = false;
    let error;

    try {
        const result = fn(createUse(stack, mergeCtx(ctx)));
        if (typeof result?.then === 'function') {
            if (result instanceof Promise) {
                result.catch(() => { }); // 避免额外的 unhandled rejection
            }
            throw new TypeError('tx() callback returned a promise; use txAsync() instead.');
        }
        return result;
    } catch (e) {
        failed = true;
        error = e;
        throw e;
    } finally {
        try {
            stack.dispose();
        } catch (e) {
            throw failed ? new SuppressedError(e, error) : e;
        }
    }
}

/** 执行 body 后释放 stack；两者都抛错时合并为 SuppressedError */
async function runAsync(stack, body) {
    let failed = false;
    let error;

    try {
        return await body();
    } catch (e) {
        failed = true;
        error = e;
        throw e;
    } finally {
        try {
            await stack.disposeAsync();
        } catch (e) {
            throw failed ? new SuppressedError(e, error) : e;
        }
    }
}

/** 异步资源作用域 */
export function txAsync(fn, ctx) {
    const stack = new AsyncDisposableStack();
    return runAsync(stack, () => fn(createUse(stack, mergeCtx(ctx))));
}

/** 可取消作用域；extraSignal 用于叠加超时等其他取消来源 */
async function runCancelable(fn, ctx, extraSignal) {
    const controller = new AbortController();
    const signals = [...new Set([controller.signal, ctx?.signal, extraSignal].filter(Boolean))];
    const signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);

    const stack = new AsyncDisposableStack();
    const use = createUse(stack, Object.freeze({ ...ctx, signal }), controller);

    return runAsync(stack, async () => {
        try {
            return await fn(use);
        } finally {
            // 先 abort，再由 runAsync 清理用户资源
            controller.abort(new DOMException('Scope exited.', 'AbortError'));
        }
    });
}

/** 可取消异步作用域 */
export function txWithCancel(fn, ctx) {
    return runCancelable(fn, ctx);
}

/** 带超时的异步作用域 */
export async function txWithTimeout(fn, timeoutMs, ctx) {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMEOUT_MS) {
        throw new RangeError(`timeoutMs must be between 0 and ${MAX_TIMEOUT_MS}.`);
    }
    const timeoutSignal = ctx?.signal?.aborted ? undefined : AbortSignal.timeout(timeoutMs);
    return await runCancelable(fn, ctx, timeoutSignal);
}

// ============================================================================
const createAbortError = (message = 'The operation was aborted.', name = 'AbortError') =>
    Object.assign(new Error(message), { name });

async function runTests() {
    let passed = 0;
    let failed = 0;

    const delay = (ms) => new Promise((r) => setTimeout(r, ms));
    const assert = (cond, msg) => {
        if (!cond) throw new Error(`Assertion failed: ${msg}`);
    };
    const assertEqual = (actual, expected, msg = '') => {
        const a = JSON.stringify(actual);
        const b = JSON.stringify(expected);
        if (a !== b) throw new Error(`${msg}\n  Expected: ${b}\n  Actual:   ${a}`);
    };

    // 模拟支持 AbortSignal 的离线 fetch
    const mockFetch = (url, { delayMs = 50, signal, onCancel } = {}) =>
        new Promise((resolve, reject) => {
            if (signal?.aborted) return reject(signal.reason);

            const onAbort = () => {
                clearTimeout(timer);
                onCancel?.(url);
                reject(signal.reason);
            };

            const timer = setTimeout(() => {
                signal?.removeEventListener('abort', onAbort);
                resolve(`response:${url}`);
            }, delayMs);

            signal?.addEventListener('abort', onAbort, { once: true });
        });

    async function test(name, fn) {
        try {
            await fn();
            passed++;
            console.log(`✅ PASS: ${name}`);
        } catch (err) {
            failed++;
            console.error(`❌ FAIL: ${name}\n  ${err.message}`);
        }
    }

    console.log('--- 开始运行测试 ---\n');

    // 1. 同步 LIFO 与返回值
    await test('tx: use / adopt / defer 按 LIFO 释放并返回值', () => {
        const logs = [];
        const res = (name) => ({ name, [Symbol.dispose]: () => logs.push(`dispose:${name}`) });

        const ret = tx((use) => {
            const a = use(res('A'));
            const b = use.adopt({ id: 2 }, (v) => logs.push(`adopt:${v.id}`));
            use.defer(() => logs.push('defer:cleanup'));
            return `${a.name}-${b.id}`;
        });

        assertEqual(ret, 'A-2');
        assertEqual(logs, ['defer:cleanup', 'adopt:2', 'dispose:A']);
    });

    // 2. null / undefined 宽容透传
    await test('tx: use(null) 与 use(undefined) 静默透传', () => {
        const ret = tx((use) => [use(null), use(undefined)]);
        assertEqual(ret, [null, undefined]);
    });

    // 3. 业务抛错仍执行清理
    await test('tx: 业务抛错时仍执行清理并保留原错误', () => {
        const logs = [];
        let caught;
        try {
            tx((use) => {
                use.defer(() => logs.push('cleaned'));
                throw new Error('biz-boom');
            });
        } catch (e) {
            caught = e;
        }
        assertEqual(logs, ['cleaned']);
        assertEqual(caught?.message, 'biz-boom');
    });

    // 4. 业务与清理同时抛错 -> SuppressedError
    await test('tx: 业务与清理同时抛错 => SuppressedError', () => {
        let caught;
        try {
            tx((use) => {
                use.defer(() => {
                    throw new Error('dispose-fail');
                });
                throw new Error('body-fail');
            });
        } catch (e) {
            caught = e;
        }
        assert(caught instanceof SuppressedError, '应为 SuppressedError');
        assertEqual(caught.error.message, 'dispose-fail');
        assertEqual(caught.suppressed.message, 'body-fail');
    });

    // 5. 多清理抛错 -> 链式 SuppressedError
    await test('tx: 多清理同时抛错全部执行且链式保留错误', () => {
        const logs = [];
        let caught;
        try {
            tx((use) => {
                use.defer(() => {
                    logs.push('first');
                    throw new Error('err-1');
                });
                use.defer(() => {
                    logs.push('second');
                    throw new Error('err-2');
                });
            });
        } catch (e) {
            caught = e;
        }
        assertEqual(logs, ['second', 'first']);
        assert(caught instanceof SuppressedError, '应为 SuppressedError');
        assertEqual(caught.error.message, 'err-1');
        assertEqual(caught.suppressed.message, 'err-2');
    });

    // 6. 外层 use() 直接接管内层 move()
    await test('tx: 外层 use() 直接接管内层 move() 自动释放', () => {
        const logs = [];
        tx((use) => {
            use(
                tx((inner) => {
                    inner.defer(() => logs.push('inner-resource'));
                    return inner.move();
                })
            );
            logs.push('outer-work');
        });
        assertEqual(logs, ['outer-work', 'inner-resource']);
    });

    // 7. 同步工厂 use.bind(target)
    await test('tx: 工厂函数 use.bind(target) 移交外层自动释放', () => {
        const logs = [];
        const createClient = () =>
            tx((use) => {
                const conn = use.adopt({ name: 'db' }, () => logs.push('conn:close'));
                const auth = use.adopt({ token: 'xyz' }, () => logs.push('auth:revoke'));
                return use.bind({ conn, auth });
            });

        const ret = tx((use) => {
            const client = use(createClient());
            logs.push(`query:${client.conn.name}:${client.auth.token}`);
            return 'done';
        });

        assertEqual(ret, 'done');
        assertEqual(logs, ['query:db:xyz', 'auth:revoke', 'conn:close']);
    });

    // 8. 工厂初始化中途失败自动回滚
    await test('tx: 工厂初始化中途失败立即释放已申请资源', () => {
        const logs = [];
        const createBroken = () =>
            tx((use) => {
                use.adopt({ name: 'db' }, () => logs.push('conn:close'));
                throw new Error('auth-failed');
            });

        let caught;
        try {
            tx((use) => {
                use(createBroken());
                logs.push('unreachable');
            });
        } catch (e) {
            caught = e;
        }
        assertEqual(caught?.message, 'auth-failed');
        assertEqual(logs, ['conn:close']);
    });

    // 9. txAsync 混合同步/异步资源 + 事务回滚
    await test('txAsync: 混合同步/异步资源 + 事务失败自动回滚', async () => {
        const logs = [];
        const openConn = async () => {
            await delay(10);
            logs.push('conn:open');
            return {
                async rollback() {
                    await delay(10);
                    logs.push('tx:rollback');
                },
                async [Symbol.asyncDispose]() {
                    await delay(10);
                    logs.push('conn:close');
                },
            };
        };

        let caught;
        try {
            await txAsync(async (use) => {
                const conn = use(await openConn());
                use({ [Symbol.dispose]: () => logs.push('sync:lock-release') });

                let committed = false;
                use.defer(async () => {
                    if (!committed) await conn.rollback();
                });
                throw new Error('sql-error');
            });
        } catch (e) {
            caught = e;
        }

        assertEqual(caught?.message, 'sql-error');
        assertEqual(logs, ['conn:open', 'tx:rollback', 'sync:lock-release', 'conn:close']);
    });

    // 10. txAsync 正常提交跳过回滚
    await test('txAsync: 事务正常 commit 跳过回滚并关闭连接', async () => {
        const logs = [];
        const res = await txAsync(async (use) => {
            const conn = use.adopt({ name: 'db' }, async () => logs.push('conn:close'));
            let committed = false;
            use.defer(async () => {
                if (!committed) logs.push('tx:rollback');
            });
            logs.push('tx:commit');
            committed = true;
            return `ok:${conn.name}`;
        });

        assertEqual(res, 'ok:db');
        assertEqual(logs, ['tx:commit', 'conn:close']);
    });

    // 11. txAsync 统一接管异步与同步工厂的 use.bind()
    await test('txAsync: 外层 use() 统一接管异步与同步工厂的 use.bind()', async () => {
        const logs = [];
        const createAsyncSvc = () =>
            txAsync(async (use) => {
                const pool = use.adopt({ id: 1 }, async () => {
                    await delay(10);
                    logs.push('pool:end');
                });
                use.defer(async () => logs.push('cache:flush'));
                return use.bind({ pool });
            });

        const createSyncLogger = () =>
            tx((use) => {
                use.defer(() => logs.push('logger:close'));
                return use.bind({ tag: 'app' });
            });

        await txAsync(async (use) => {
            const svc = use(await createAsyncSvc());
            const logger = use(createSyncLogger());
            logs.push(`run:${logger.tag}:${svc.pool.id}`);
        });

        assertEqual(logs, ['run:app:1', 'logger:close', 'cache:flush', 'pool:end']);
    });

    // 12. ctx 不可变隔离与派生继承
    await test('ctx: 上下文继承、局部覆写与浅冻结隔离', async () => {
        const initial = { traceId: 't-1', role: 'guest' };
        await txAsync(async (use) => {
            assert(Object.isFrozen(use.ctx), 'use.ctx 应冻结');
            initial.role = 'hacked';
            assertEqual(use.ctx, { traceId: 't-1', role: 'guest' });

            assertEqual(
                use.tx((sub) => sub.ctx, { role: 'admin', span: 'sync' }),
                { traceId: 't-1', role: 'admin', span: 'sync' }
            );
            assertEqual(
                await use.txAsync(async (sub) => sub.ctx, { span: 'db' }),
                { traceId: 't-1', role: 'guest', span: 'db' }
            );
            assertEqual(use.ctx, { traceId: 't-1', role: 'guest' });
        }, initial);
    });

    // 13. 并发交错 await 上下文隔离
    await test('ctx: 并发 txAsync 交错 await 严格隔离不串台', async () => {
        const records = [];
        const subTask = (use, waitMs, span) =>
            use.txAsync(async (sub) => {
                await delay(waitMs);
                records.push(`${sub.ctx.reqId}:${sub.ctx.span}`);
                return sub.ctx.reqId;
            }, { span });

        const [resA, resB] = await Promise.all([
            txAsync(async (use) => {
                await delay(20);
                const r = await subTask(use, 15, 'A-sub');
                assertEqual(use.ctx, { reqId: 'A' });
                return r;
            }, { reqId: 'A' }),
            txAsync(async (use) => {
                await delay(5);
                const r = await subTask(use, 5, 'B-sub');
                assertEqual(use.ctx, { reqId: 'B' });
                return r;
            }, { reqId: 'B' }),
        ]);

        assertEqual([resA, resB], ['A', 'B']);
        assertEqual(records, ['B:B-sub', 'A:A-sub']);
    });

    // 14. ctx + bind 组合：释放时机可控
    await test('ctx + bind: 子作用域继承 ctx 且资源释放时机可控', async () => {
        const logs = [];
        const createRepo = (use) =>
            use.txAsync(async (sub) => {
                const { traceId } = sub.ctx;
                sub.defer(async () => logs.push(`repo:close:${traceId}`));
                return sub.bind({ traceId });
            }, { layer: 'repo' });

        await txAsync(async (use) => {
            const repo = use(await createRepo(use));
            await use.txAsync(async (sub) => {
                sub.defer(() => logs.push(`temp:close:${sub.ctx.traceId}:${sub.ctx.step}`));
                logs.push(`work:${repo.traceId}`);
            }, { step: 1 });
            logs.push('parent:after-sub');
        }, { traceId: 'req-99' });

        assertEqual(logs, [
            'work:req-99',
            'temp:close:req-99:1',
            'parent:after-sub',
            'repo:close:req-99',
        ]);
    });

    // 15. txWithCancel 退出自动取消残留请求
    await test('txWithCancel: 作用域退出时自动取消未完成的后台请求', async () => {
        const canceled = [];
        let dangling;

        const result = await txWithCancel(async (use) => {
            dangling = mockFetch('/api/slow-log', {
                delayMs: 200,
                signal: use.ctx.signal,
                onCancel: (u) => canceled.push(u),
            }).catch((e) => e);

            return mockFetch('/api/fast-data', { delayMs: 10, signal: use.ctx.signal });
        });

        assertEqual(result, 'response:/api/fast-data');
        assertEqual(canceled, ['/api/slow-log']);
        assertEqual((await dangling)?.name, 'AbortError');
    });

    // 16. 手动 use.cancel() + use.throwIfAborted()
    await test('txWithCancel: 手动 use.cancel() 与 throwIfAborted()', async () => {
        let caught;
        try {
            await txWithCancel(async (use) => {
                assert(!use.ctx.signal.aborted, '初始不应为 aborted');
                use.cancel(createAbortError('user-stopped', 'UserAbort'));
                assert(use.ctx.signal.aborted, 'cancel 后应为 aborted');
                use.throwIfAborted();
            });
        } catch (e) {
            caught = e;
        }
        assertEqual(caught?.name, 'UserAbort');
        assertEqual(caught?.message, 'user-stopped');
    });

    // 17. txWithTimeout 超时中断慢请求 + 快请求正常返回
    await test('txWithTimeout: 慢请求触发 TimeoutError，快请求正常返回', async () => {
        const ok = await txWithTimeout(
            async (use) => mockFetch('/api/quick', { delayMs: 10, signal: use.ctx.signal }),
            100
        );
        assertEqual(ok, 'response:/api/quick');

        let timeoutErr;
        const canceled = [];
        try {
            await txWithTimeout(
                async (use) =>
                    mockFetch('/api/too-slow', {
                        delayMs: 200,
                        signal: use.ctx.signal,
                        onCancel: (u) => canceled.push(u),
                    }),
                25
            );
        } catch (e) {
            timeoutErr = e;
        }

        assertEqual(canceled, ['/api/too-slow']);
        assertEqual(timeoutErr?.name, 'TimeoutError');
    });

    // 18. 单向级联取消
    await test('withCancel / withTimeout: 父取消单向级联子级，子取消不污染父级', async () => {
        const logs = [];

        await txWithCancel(async (parentUse) => {
            // 子 1 超时不影响父级
            try {
                await parentUse.withTimeout(async (child) => {
                    assertEqual(child.ctx.traceId, 'root-1');
                    await mockFetch('/api/child-timeout', {
                        delayMs: 150,
                        signal: child.ctx.signal,
                        onCancel: () => logs.push('child1:aborted'),
                    });
                }, 20);
            } catch (e) {
                logs.push(`child1:err:${e.name}`);
            }
            assert(!parentUse.ctx.signal.aborted, '子超时不能污染父级');

            // 父取消级联触发子 2
            const child2 = parentUse.withCancel(async (child) => {
                try {
                    await mockFetch('/api/child-cascade', {
                        delayMs: 200,
                        signal: child.ctx.signal,
                        onCancel: () => logs.push('child2:aborted'),
                    });
                } catch (e) {
                    logs.push(`child2:err:${e.message}`);
                }
            });

            setTimeout(() => parentUse.cancel(createAbortError('parent-stopped')), 15);
            await child2;

            // 父已取消后再派生子 3，入口即 aborted
            await parentUse.withCancel(async (child) => {
                assert(child.ctx.signal.aborted, '新派生子级应立即为 aborted');
                logs.push('child3:already-aborted');
            });
        }, { traceId: 'root-1' });

        assertEqual(logs, [
            'child1:aborted',
            'child1:err:TimeoutError',
            'child2:aborted',
            'child2:err:parent-stopped',
            'child3:already-aborted',
        ]);
    });

    console.log(`\n--- 测试完成：${passed} 通过，${failed} 失败 ---`);
    if (failed > 0 && typeof process !== 'undefined') process.exitCode = 1;
}

runTests();