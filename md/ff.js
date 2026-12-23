// 基于生成器的代数效应（Algebraic Effects）运行时

const EFFECT = Symbol('effect');
const MIDDLEWARE = Symbol('middleware');

const noop = () => { };
const rethrow = error => { throw error; };
const isThenable = v => typeof v?.then === 'function';
const isGenerator = v => typeof v?.next === 'function' && typeof v.throw === 'function';

/** 同步值走同步、thenable 走异步的 try/catch；onOk 抛出的错误不会进入 onErr */
function attempt(fn, onOk, onErr) {
    let value;
    try {
        value = fn();
    } catch (error) {
        return onErr(error);
    }
    // Promise.resolve：兼容 then 不返回 Promise 的 thenable
    return isThenable(value) ? Promise.resolve(value).then(onOk, onErr) : onOk(value);
}

// ========== 中间件协议 ==========

/** resume() 返回的异步后续流程，记录它是否被接收过 */
class Continuation extends Promise {
    static get [Symbol.species]() {
        return Promise;
    }

    received = false;

    constructor(executor) {
        super(executor);
        super.then(undefined, noop); // 避免误报 unhandledRejection，且不算“接收”
    }

    // await / return / catch / finally 最终都会调用 then
    then(onOk, onErr) {
        this.received = true;
        return super.then(onOk, onErr);
    }

    /** 等后续流程结束再执行 next；错误若无人接收则交给 onFail */
    join(next, onFail = rethrow) {
        return super.then(next, this.received ? next : onFail);
    }
}

/** 两处同时失败时合并错误；message 沿用 handler 的错误 */
const combine = (error, restError) => error === restError
    ? error
    : new AggregateError([error, restError], String(error?.message ?? error));

/**
 * @param call    执行中间件：(resume) => 结果
 * @param proceed 跑完剩余流程：(value) => 最终值 | Promise
 */
function invokeMiddleware(call, proceed) {
    let closed = false; // resume 只能调用一次，且必须在 handler 结束前
    let rest;           // 异步的后续流程

    const resume = value => {
        if (closed) {
            throw new Error('Continuation already resumed or handler finished');
        }
        closed = true;
        const result = proceed(value);
        if (!isThenable(result)) {
            return result;
        }
        rest = Continuation.resolve(result);
        return rest;
    };

    // 无论 handler 成败，都要等后续流程结束
    return attempt(
        () => call(resume),
        out => {
            closed = true;
            return rest ? rest.join(() => out) : out;
        },
        error => {
            closed = true;
            const raise = () => rethrow(error);
            return rest
                ? rest.join(raise, restError => rethrow(combine(error, restError)))
                : raise();
        },
    );
}

// ========== 公开 API ==========

export const perform = (effect, payload) => ({ [EFFECT]: true, effect, payload });

/**
 * 声明中间件：fn(payload, resume)
 * - 调用 resume(v)：v 作为 yield 的结果跑完剩余流程，fn 的返回值成为最终结果
 * - 不调用 resume：fn 的返回值直接作为 yield 的结果（等同普通 handler，不会中止流程）
 *
 * 约定与限制：
 * - 后续流程为异步时，resume().then() / finally() 产生的链必须 await 或 return，
 *   否则后续错误会被吞掉，并触发 unhandledRejection
 * - fn 出错且未接收后续流程的错误时，若两者都失败，抛出 AggregateError：
 *   errors 为 [fn 的错误, 后续流程的错误]，message 沿用 fn 的错误
 * - 生成器中间件内的 effect 在独立运行时中执行，其中的 resume 不会延续到外层流程
 * - resume 不是栈安全的，循环中的高频 effect 请用普通 handler
 */
export const middleware = fn => ({ [MIDDLEWARE]: fn });

export function withHandlers(genFn, handlers = {}) {
    const stack = [];

    // 每一步返回：下一步函数 | { value }（结束）| 解析为前两者的 Promise
    const send = value => stack.length ? () => advance('next', value) : { value };
    const fail = error => stack.length ? () => advance('throw', error) : rethrow(error);

    // 用循环驱动同步步骤；直到结束或遇到 Promise
    const settle = step => {
        while (typeof step === 'function') {
            step = step();
        }
        return step;
    };

    // 用循环驱动异步步骤；then 递归会让 Promise 链随步数增长
    const drain = async step => {
        do {
            step = settle(await step);
        } while (isThenable(step));
        return step.value;
    };

    // 驱动主入口
    const run = step => {
        const next = settle(step);
        return isThenable(next) ? drain(next) : next.value;
    };

    // 单步值解析唯一入口：入参 / yield / return / handler
    // 通过值生成 step; step() 内部步进一次、得到新值，再次调用 interpret => 新 step
    const interpret = value => {
        if (value?.[EFFECT]) {
            // 交给 settle 循环，避免递归爆栈
            return () => dispatch(value);
        }
        if (isThenable(value)) {
            return Promise.resolve(value).then(interpret, fail);
        }
        if (isGenerator(value)) {
            stack.push(value);
            return send();
        }
        return send(value);
    };

    // 驱动栈顶生成器走一步，通过 interpret 返回新 <step | 终止>
    const advance = (method, input) => attempt(
        () => stack.at(-1)[method](input),
        ({ value, done }) => {
            if (done) {
                stack.pop();
            }
            return interpret(value);
        },
        error => {
            stack.pop();
            return fail(error);
        },
    );

    // 查找并执行 handler，通过 interpret 返回新 <step | 终止>
    const dispatch = ({ effect, payload }) => attempt(
        () => {
            if (!Object.hasOwn(handlers, effect)) {
                throw new Error(`Capability denied: "${String(effect)}"`);
            }
            const handler = handlers[effect];
            const wrapped = handler?.[MIDDLEWARE];
            if (!wrapped) {
                return handler.call(handlers, payload);
            }

            return invokeMiddleware(
                resume => {
                    const out = wrapped.call(handlers, payload, resume);
                    // 生成器中间件要先跑完，期间才能调用 resume
                    return isGenerator(out) ? withHandlers(() => out, handlers) : out;
                },
                value => run(interpret(value)),
            );
        },
        interpret,
        fail,
    );

    return run(interpret(genFn()));
}

/** ---------------------------------------------------------------------------- */

// 打印返回方式（同步 / Promise），并比对结果
async function demo(title, fn, expected) {
    console.log(`\n▶ ${title}`);
    try {
        const out = fn();
        const mode = out instanceof Promise ? 'Promise' : '同步';
        const actual = await out;
        console.log(actual === expected ? '✅' : '❌', `[${mode}]`, actual);
    } catch (e) {
        console.log('❌ 意外错误:', e.message);
    }
}

// ---------- 业务生成器 ----------
function* loop(n, acc = 0) {
    if (n === 0) {
        return perform('done', acc);
    }
    return loop(n - 1, acc + n); // 尾调用：替换栈顶
}

function* getGreeting(id) {
    yield perform('log', `query user ${id}`);
    const user = yield perform('http', `/users/${id}`);
    return `Hello, ${user.name}`;
}

async function* getGreetings(ids) {
    const names = [];
    for (const id of ids) {
        await new Promise(r => setTimeout(r, 10)); // 生成器内部可直接 await
        const user = yield perform('http', `/users/${id}`);
        names.push(user.name);
    }
    return `Hello, ${names.join(' & ')}`;
}

function* child() {
    try { yield perform('boom'); }
    finally { yield perform('log', 'clean child'); }
}

function* parent() {
    try { yield child(); }
    finally { console.log('clean parent'); }
}

function* askTwice() {
    const a = yield perform('ask', 'a'); // a = 1
    const b = yield perform('ask', 'b'); // b = 2
    return a + b;
}

function* pay() {
    yield perform('trace');
    yield perform('charge');
    return '下单成功';
}

// 异步生成器对象作为 yield 的子生成器
async function* fetchName(id) {
    const user = yield perform('http', `/users/${id}`);
    return user.name;
}

function* greetViaAsyncChild(id) {
    const name = yield fetchName(id); // 同步生成器 yield 异步生成器
    return `Hello, ${name}`;
}

async function* greetAllViaAsyncChild(ids) {
    const names = [];
    for (const id of ids) {
        names.push(yield fetchName(id)); // 异步生成器 yield 异步生成器
    }
    return `Hello, ${names.join(' & ')}`;
}

async function* asyncChild() {
    try { yield perform('boom'); }
    finally { yield perform('log', 'clean async child'); }
}

function* asyncParent() {
    try { yield asyncChild(); }
    finally { console.log('clean parent'); }
}

async function* asyncLoop(n, acc = 0) {
    if (n === 0) {
        return perform('done', acc);
    }
    return asyncLoop(n - 1, acc + n); // 异步尾调用：替换栈顶
}

const log = msg => console.log(msg);

// ---------- 执行 ----------
await demo('尾调用 100 万次不爆栈',
    () => withHandlers(() => loop(1000000), { done: v => v }),
    500000500000);

await demo('全同步',
    () => withHandlers(() => getGreeting(1), {
        log,
        http: () => ({ name: 'Alice' }),
    }),
    'Hello, Alice');

await demo('异步 handler',
    () => withHandlers(() => getGreeting(2), {
        log,
        http: async () => ({ name: 'Bob' }),
    }),
    'Hello, Bob');

await demo('异步生成器',
    () => withHandlers(() => getGreetings([1, 2]), {
        http: url => ({ name: url.endsWith('1') ? 'Alice' : 'Bob' }),
    }),
    'Hello, Alice & Bob');

await demo('异常清理顺序：clean child → clean parent → x',
    () => {
        try {
            return withHandlers(parent, {
                log,
                boom: () => { throw new Error('x'); },
            });
        } catch (e) {
            return e.message;
        }
    },
    'x');

await demo('中间件：两层 resume 逆序返回',
    () => withHandlers(askTwice, {
        ask: middleware((key, resume) => {
            console.log('before', key);
            const rest = resume(key === 'a' ? 1 : 2);
            console.log('after', key, rest);
            return rest * 10;
        }),
    }),
    300);

await demo('中间件漏写 return，异步错误仍会抛出',
    () => withHandlers(pay, {
        trace: middleware((_, resume) => { resume(); }),
        charge: async () => { throw new Error('余额不足'); },
    }).catch(e => e.message),
    '余额不足');

await demo('中间件与后续流程同时出错，两个错误都保留',
    () => withHandlers(pay, {
        trace: middleware((_, resume) => {
            resume();
            throw new Error('日志写入失败');
        }),
        charge: async () => { throw new Error('余额不足'); },
    }).catch(({ errors }) => errors.map(({ message }) => message).join(' / ')),
    '日志写入失败 / 余额不足');

await demo('中间件接收后续错误并转换，不再合并',
    () => withHandlers(pay, {
        trace: middleware(async (_, resume) => {
            try {
                await resume();
            } catch {
                throw new Error('支付异常');
            }
        }),
        charge: async () => { throw new Error('余额不足'); },
    }).catch(e => `${e.message} ${e.cause}`),
    '支付异常 undefined');

await demo('yield 异步生成器：同步父 → 异步子',
    () => withHandlers(() => greetViaAsyncChild(1), {
        http: () => ({ name: 'Alice' }),
    }),
    'Hello, Alice');

await demo('yield 异步生成器：异步父 → 异步子（多次）',
    () => withHandlers(() => greetAllViaAsyncChild([1, 2]), {
        http: async url => ({ name: url.endsWith('1') ? 'Alice' : 'Bob' }),
    }),
    'Hello, Alice & Bob');

await demo('yield 异步生成器：子生成器异常清理 clean async child → clean parent → x',
    () => withHandlers(asyncParent, {
        log,
        boom: () => { throw new Error('x'); },
    }).catch(e => e.message),
    'x');

await demo('异步生成器尾调用 1 万次',
    () => withHandlers(() => asyncLoop(10000), { done: v => v }),
    50005000);

