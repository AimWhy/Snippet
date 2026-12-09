const INTERNAL = Symbol('Result.internal');

function isThenable(v) {
    if (!v) return false;
    if (typeof v !== 'object' && typeof v !== 'function') return false;
    return typeof v.then === 'function';
}

function normalize(out) {
    if (out instanceof Result || out instanceof AsyncResult) return out;
    if (isThenable(out)) {
        return new AsyncResult(
            Promise.resolve(out).then(
                (v) => (v instanceof Result ? v : Result.ok(v)),
                (e) => Result.err(e)
            )
        );
    }
    return Result.ok(out);
}

// ============================================================================
// 1. 异步轨代理：承载 Promise<Result>，await 后解包为同步 Result
// ============================================================================

class AsyncResult {
    #promise;

    constructor(promise) {
        this.#promise = promise;
    }

    andThen(fn, ...rest) {
        return new AsyncResult(this.#promise.then((res) => res.andThen(fn, ...rest)));
    }

    recover(fn, ...rest) {
        return new AsyncResult(this.#promise.then((res) => res.recover(fn, ...rest)));
    }

    unwrapOr(fallback) {
        return this.#promise.then((res) => res.unwrapOr(fallback));
    }

    // 实现 Thenable 协议，使其可直接被 await，且解包后的 Result 无 .then 方法，不会死循环
    then(onFulfilled, onRejected) {
        return this.#promise.then(onFulfilled, onRejected);
    }
}

// ============================================================================
// 2. 后置执行管道（Result.from 返回）：惰性记录步骤，支持洋葱模型与 O(1) 非洋葱栈深
// ============================================================================

class ResultPipeline {
    #entry;
    #steps;

    constructor(entry, steps = []) {
        this.#entry = entry;
        this.#steps = steps;
    }

    andThen(fn, ...rest) {
        return new ResultPipeline(this.#entry, [...this.#steps, { op: 'andThen', fn, rest }]);
    }

    recover(fn, ...rest) {
        return new ResultPipeline(this.#entry, [...this.#steps, { op: 'recover', fn, rest }]);
    }

    // 在当前位置插入洋葱层：mw(res, next, ...rest) => Result | AsyncResult | Promise | value
    use(mw, ...rest) {
        return new ResultPipeline(this.#entry, [...this.#steps, { op: 'use', fn: mw, rest }]);
    }

    // 在最外层包裹整条管道（不修改原管道，返回新实例）
    wrap(mw, ...rest) {
        return new ResultPipeline(this.#entry, [{ op: 'use', fn: mw, rest }, ...this.#steps]);
    }

    run(...args) {
        let initial;
        try {
            initial = normalize(this.#entry(...args));
        } catch (e) {
            initial = Result.err(e);
        }

        const steps = this.#steps;

        const dispatch = (index, acc) => {
            while (index < steps.length) {
                // 若上游已进入异步轨，先等待 settle 为具体 Result，再交给下一层中间件/步骤
                if (acc instanceof AsyncResult) {
                    const nextIndex = index;
                    return new AsyncResult(acc.then((settled) => dispatch(nextIndex, settled)));
                }

                const step = steps[index];

                // 洋葱模型进入
                if (step.op === 'use') {
                    const nextIndex = index + 1;
                    const currentAcc = acc;
                    // 允许 next() 透传当前 acc，也允许 next(val)（含 undefined）显式改写向下游传递的值
                    const next = (...nextArgs) =>
                        dispatch(nextIndex, nextArgs.length ? normalize(nextArgs[0]) : currentAcc);

                    try {
                        return normalize(step.fn(currentAcc, next, ...step.rest));
                    } catch (e) {
                        return Result.err(e);
                    }
                }

                // 普通双轨操作（andThen / recover）：扁平循环推进，避免长链栈溢出
                acc = acc[step.op](step.fn, ...step.rest);
                index++;
            }

            return acc;
        };

        return dispatch(0, initial);
    }
}

// ============================================================================
// 3. 核心 Result 类
// ============================================================================

export class Result {
    constructor(ok, value, error, token) {
        if (token !== INTERNAL) {
            throw new TypeError('Use Result.of(), Result.from(), Result.ok(), or Result.err()');
        }
        this.ok = ok;
        if (ok) {
            this.value = value;
        } else {
            this.error = error;
        }
        Object.freeze(this);
    }

    // 直接构造成功 / 失败轨
    static ok(value) {
        return new Result(true, value, void 0, INTERNAL);
    }

    static err(error) {
        return new Result(false, void 0, error, INTERNAL);
    }

    // 前置执行（Eager）：从具体值或 Promise 立即开始链式计算
    static of(value) {
        return normalize(value);
    }

    // 后置执行（Lazy）：构建可复用的管道，调用 .run(...args) 时才求值
    static from(fn = (x) => x) {
        return new ResultPipeline(fn);
    }

    // 成功轨推进：支持返回普通值、Result 或 Promise；抛异常自动转失败轨
    andThen(fn, ...rest) {
        if (!this.ok) return this;
        try {
            return normalize(fn(this.value, ...rest));
        } catch (e) {
            return Result.err(e);
        }
    }

    // 失败轨处理：返回普通值或 Result.ok 恢复至成功轨；返回 Result.err 或抛异常留在失败轨
    recover(fn, ...rest) {
        if (this.ok) return this;
        try {
            return normalize(fn(this.error, ...rest));
        } catch (e) {
            return Result.err(e);
        }
    }

    unwrapOr(fallback) {
        return this.ok ? this.value : fallback;
    }
}

// import { Result } from './result.js';

const assert = (cond, msg) => {
    if (!cond) throw new Error(`Assertion failed: ${msg}`);
};

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// 1. 禁止外部直接 new Result()
test('direct constructor is blocked', () => {
    let threw = false;
    try {
        new Result(true, 1, undefined);
    } catch (e) {
        threw = e instanceof TypeError;
    }
    assert(threw, 'should throw TypeError');
});

// 2. Result.of 纯同步链：零 Promise，抛错短路，跳过后续步骤
test('Result.of sync pipeline & short-circuit', () => {
    let skipped = true;
    const res = Result.of(20)
        .andThen((x) => x + 1)
        .andThen((x) => {
            if (x > 10) throw new Error('too big');
            return x * 2;
        })
        .andThen((x) => {
            skipped = false;
            return x;
        });

    assert(res instanceof Result, 'sync chain must return Result directly');
    assert(!res.ok && res.error.message === 'too big', 'should capture thrown error');
    assert(skipped, 'subsequent andThen must be skipped');
    assert(res.unwrapOr(0) === 0, 'unwrapOr should return fallback');
});

// 3. recover 三种形态：恢复成功轨 / return Result.err 映射 / throw 映射，且成功轨不触发
test('recover: restore ok, remap via Result.err, remap via throw, skip on ok', () => {
    // 3.1 成功轨直接跳过 recover
    let called = false;
    const untouched = Result.ok(42).recover(() => {
        called = true;
        return 0;
    });
    assert(!called && untouched.ok && untouched.value === 42, 'recover must skip when ok');

    // 3.2 返回普通值 -> 回到成功轨
    const restored = Result.err('not_found').recover((e) => `fallback:${e}`);
    assert(restored.ok && restored.value === 'fallback:not_found', 'should recover to ok track');

    // 3.3 显式返回 Result.err -> 留在失败轨（错误重映射）
    const remapped = Result.err('not_found').recover((e) => Result.err({ status: 404, code: e }));
    assert(!remapped.ok && remapped.error.status === 404, 'return Result.err should stay on err track');

    // 3.4 内部 throw -> 留在失败轨（错误重映射）
    const rethrown = Result.err('db_down').recover((e) => {
        throw new Error(`http_503:${e}`);
    });
    assert(!rethrown.ok && rethrown.error.message === 'http_503:db_down', 'throw should stay on err track');
});

// 4. andThen & recover 额外参数 ...rest 透传（同步 / 异步 / Pipeline）
test('andThen and recover forward rest arguments', async () => {
    const add = (a, b, c) => a + b + c;
    const formatErr = (e, prefix, code) => Result.err(`${prefix}:${code}:${e}`);

    const syncOk = Result.of(1).andThen(add, 2, 3);
    assert(syncOk.ok && syncOk.value === 6, 'sync andThen rest args failed');

    const syncErr = Result.err('timeout').recover(formatErr, 'RPC', 504);
    assert(!syncErr.ok && syncErr.error === 'RPC:504:timeout', 'sync recover rest args failed');

    const asyncOk = await Result.of(Promise.resolve(1)).andThen(add, 2, 3);
    assert(asyncOk.ok && asyncOk.value === 6, 'async andThen rest args failed');

    const asyncErr = await Result.of(Promise.reject('timeout')).recover(formatErr, 'RPC', 504);
    assert(!asyncErr.ok && asyncErr.error === 'RPC:504:timeout', 'async recover rest args failed');

    const pipeErr = Result.from(() => Result.err('denied')).recover(formatErr, 'AUTH', 403).run();
    assert(!pipeErr.ok && pipeErr.error === 'AUTH:403:denied', 'pipeline recover rest args failed');
});

// 5. 异步自动升级、异步 recover 恢复与异步 reject 捕获、嵌套 AsyncResult 自动拍平
test('async upgrade, async recover, and nested AsyncResult flattening', async () => {
    // 同步 -> 异步 -> 同步无缝衔接
    const okRes = await Result.of(10)
        .andThen((x) => x * 2)
        .andThen(async (x) => x + 5)
        .andThen((x) => `val:${x}`);
    assert(okRes instanceof Result && okRes.ok && okRes.value === 'val:25', 'async upgrade failed');

    // 异步 recover 成功恢复后继续走 andThen
    const recovered = await Result.of(Promise.reject('cache_miss'))
        .recover(async () => 'from_db')
        .andThen((v) => `${v}:parsed`);
    assert(recovered.ok && recovered.value === 'from_db:parsed', 'async recover to ok failed');

    // 异步 recover 内部 reject 仍停留在失败轨
    const stillErr = await Result.of(Promise.reject('primary_down'))
        .recover(async () => {
            throw new Error('backup_down');
        })
        .andThen(() => 'never');
    assert(!stillErr.ok && stillErr.error.message === 'backup_down', 'async recover reject failed');

    // 回调中嵌套返回 AsyncResult 自动拍平为最终 Result
    const flattened = await Result.of(1).andThen(async (x) => Result.of(Promise.resolve(x + 99)));
    assert(flattened instanceof Result && flattened.ok && flattened.value === 100, 'nested AsyncResult flatten failed');

    const unwrapped = await Result.of(Promise.reject('boom')).unwrapOr('safe');
    assert(unwrapped === 'safe', 'AsyncResult.unwrapOr failed');
});

// 6. Result.from 不可变分支复用 + 入口抛错捕获
test('Result.from immutability and entry error capture', () => {
    const base = Result.from((s) => {
        const n = Number(s);
        if (Number.isNaN(n)) throw new Error('NaN');
        return n;
    });

    const branchA = base.andThen((n) => n * 2);
    const branchB = base.andThen((n) => n + 100);

    assert(branchA.run('5').value === 10, 'branchA wrong');
    assert(branchB.run('5').value === 105, 'branchB polluted by branchA');

    const bad = base.run('abc');
    assert(!bad.ok && bad.error.message === 'NaN', 'entry throw should be captured');
});

// 7. 洋葱模型：纯同步执行顺序、额外参数透传与改写 next(val)
test('onion model sync order, rest args, and next(override)', () => {
    const log = [];
    const mw = (res, next, tag) => {
        log.push(`in:${tag}:${res.value}`);
        const out = next(res.value + 1);
        log.push(`out:${tag}:${out.value}`);
        return out;
    };

    const pipe = Result.from()
        .use(mw, 'A')
        .andThen((x) => x * 10)
        .use(mw, 'B')
        .andThen((x) => x + 5);

    const res = pipe.run(1);
    assert(res instanceof Result && res.ok && res.value === 26, 'onion calc wrong');
    assert(
        log.join(' -> ') === 'in:A:1 -> in:B:20 -> out:B:26 -> out:A:26',
        `unexpected order: ${log.join(' -> ')}`
    );
});

// 8. 洋葱模型：局部异步重试（多次调用 next）与失败轨短路
test('onion model partial async retry & short-circuit on upstream error', async () => {
    let validateCount = 0;
    let ioCount = 0;

    const withRetry = async (res, next, maxAttempts) => {
        if (!res.ok) return next();
        let out = await next();
        for (let i = 1; i < maxAttempts && !out.ok; i++) {
            out = await next();
        }
        return out;
    };

    const pipe = Result.from()
        .andThen((id) => {
            validateCount++;
            return id > 0 ? id : Result.err('invalid_id');
        })
        .use(withRetry, 3)
        .andThen(async (id) => {
            ioCount++;
            if (ioCount < 3) throw new Error(`fail_${ioCount}`);
            return { id, status: 'ok' };
        });

    const res = await pipe.run(42);
    assert(res.ok && res.value.id === 42, 'retry should succeed on 3rd attempt');
    assert(validateCount === 1, 'upstream before retry should only run once');
    assert(ioCount === 3, 'downstream should run 3 times');

    // 上游已失败时，中间件直接透传，不触发重试与下游 IO
    const badRes = await pipe.run(-1);
    assert(!badRes.ok && badRes.error === 'invalid_id', 'upstream err should short-circuit');
    assert(ioCount === 3, 'downstream IO should not run on upstream error');
});

// 9. wrap 最外层包裹 + 中间件直接短路返回 Result.err + 中间件抛错保护
test('wrap outer middleware, short-circuit err, and middleware throw safety', async () => {
    const order = [];
    const base = Result.from().andThen(async (x) => {
        order.push('core');
        return x + 1;
    });

    const wrapped = base.wrap(async (res, next) => {
        order.push('before');
        const out = await next();
        order.push('after');
        return out;
    });

    const res = await wrapped.run(9);
    assert(res.ok && res.value === 10, 'wrap value wrong');
    assert(order.join(',') === 'before,core,after', 'wrap order wrong');

    // 中间件主动拦截短路，不调用 next
    const blocked = base.wrap(() => Result.err('unauthorized')).run(9);
    assert(!blocked.ok && blocked.error === 'unauthorized', 'middleware short-circuit failed');

    // 中间件抛出同步异常 -> 转为失败轨
    const broken = Result.from()
        .use(() => {
            throw new Error('mw_crash');
        })
        .run(1);
    assert(!broken.ok && broken.error.message === 'mw_crash', 'mw throw should become Result.err');
});

// 10. 边界验证：next(undefined) 显式改写（若未修复第 1 点，此用例会失败）
test('middleware next(undefined) overrides current value instead of falling back', () => {
    const pipe = Result.from()
        .use((_res, next) => next(undefined))
        .andThen((v) => v === undefined);

    const res = pipe.run('initial_value');
    assert(res.ok && res.value === true, 'next(undefined) should pass undefined, not initial_value');
});

// 11. 长同步链栈深压测（验证 while 扁平优化）
test('deep sync pipeline does not overflow call stack', () => {
    let pipe = Result.from();
    for (let i = 0; i < 20_000; i++) {
        pipe = pipe.andThen((x) => x + 1);
    }
    const res = pipe.run(0);
    assert(res.ok && res.value === 20_000, '20k steps should succeed without stack overflow');
});

// 执行全部用例
(async () => {
    for (const { name, fn } of tests) {
        await fn();
        console.log(`PASS: ${name}`);
    }
    console.log(`\nAll ${tests.length} tests passed.`);
})();