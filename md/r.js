/**
 * 基于 Generator / AsyncGenerator + 代数效应（perform / handlers）的 Trampoline 执行器。
 *
 * 生成器内可用的写法：
 * - yield call(fn, ...args) / yield self(...) / yield gen()    普通调用：压栈（等价于 perform('call', gen)）
 * - return call(fn, ...args) / return self(...) / return gen() 尾调用：替换栈顶，O(1) 栈空间
 * - yield <thenable>                                           等待异步结果（同步路径零 Promise 分配）
 * - yield perform(effect, payload)                             触发内置或自定义效应（支持递归、中断、短路、扩展）
 * - yield <其他值>                                              原样回传
 *
 * Handler 签名：handler(payload, ctl)
 * - ctl.resume(val)    恢复当前栈帧并回传 val（一次有效）
 * - ctl.throw(err)     向当前栈帧注入异常
 * - ctl.call(gen)      压入子生成器栈帧（结束后结果回传至当前 yield）
 * - ctl.tail(gen)      关闭当前帧并尾调用替换为 gen
 * - ctl.abort(reason)  清理整条调用栈并抛出/拒绝 reason
 * - ctl.run(gen, opts) 继承当前 signal / maxDepth / handlers 启动子执行器
 * - ctl.signal         当前执行链路的 AbortSignal
 * - ctl.exit(val)      短路中断：由内向外执行各帧 finally 后直接以 val 结束整个执行
 * - 直接 return val    （未调用任何控制方法）：等价于 ctl.resume(val)；返回 thenable 时先等待再恢复
 * - 调用控制方法前抛错/拒绝：抛回当前帧 try/catch；调用控制方法后抛错/拒绝：清理栈并向外传播
 * - 将某效应设为 null/undefined 可显式禁用（含内置效应）
 *
 * 清理语义：取消 / 短路 / 溢出时各帧由内向外 return()；AsyncGenerator 帧的 finally 不会被等待，
 * 其中的拒绝会被吞掉，因此异步帧之间的清理顺序没有保证。
 * 
 * 三种等待（await / 异步步进 / 异步 handler）统一为"登记续体"
 * 1. #onAwaited：等 "输入"
 *  触发场景是 OP_AWAIT，也就是同步生成器里写了 yield somePromise。此时生成器停在 yield 处，没有前进，执行器等的是这个 yield 表达式的值。所以：
 *  - 成功：把值喂回去，下次 gen.next(val)，对应 #resumeWith。
 *  - 失败：在同一个帧的 yield 处抛出，让它自己的 try/catch 有机会处理，对应 #throwInto。
 * 整个过程不需要解读任何东西，只是"把结果送回当前帧"。
 * 
 * 2. #onStepped：等 "输出"
 *  触发场景是栈顶是 AsyncGenerator 时，gen.next() / gen.throw() 返回的是 Promise。
 *  这个 Promise 解析出来的是 { done, value }，即生成器已经运行到下一个 yield / return 后产出的步进结果。它还没被解读，
 *  里面可能是子生成器（压栈）、效应（perform）、普通值或返回值。所以：
 *  - 成功：交给 #consume 去分类并分发，和同步生成器 next() 的同步结果走同一条路径。
 *  - 失败：说明这个 AsyncGenerator 自己抛出了未捕获的异常，它已经结束，没法再往里 throw。所以只能 #unwind：弹出该帧，把错误抛给父帧；没有父帧就向外抛。
 * 
 * 喂进去（onAwaited）：我在等一个东西，拿到后塞给它继续跑。 「同步生成器的 next() 返回的是普通对象，它的 Promise 一定来自 yield <thenable>。」
 * 读出来（onStepped）：我在等它跑完一步，拿到后看看它想干什么。 「AsyncGenerator 帧永远不会产生 OP_AWAIT，会被 js 解析，它的 Promise 一定是步进结果。」
 */

/* ========================== 常量与工具 ========================== */

// 调度器步进结果
const RUN = 0;
const DONE = 1;
const WAIT = 2;

// 生成器产出值的分类
const OP_SEND = 0;
const OP_CALL = 1;
const OP_TAIL = 2;
const OP_RETURN = 3;
const OP_AWAIT = 4;
const OP_EFFECT = 5;

const EFFECT = Symbol('effect');
const NOOP = Function.prototype;
const GeneratorPrototype = Object.getPrototypeOf(function* () { }).prototype;
const AsyncGeneratorPrototype = Object.getPrototypeOf(async function* () { }).prototype;

const isFunction = (v) => typeof v === 'function';
const isObjectLike = (v) => v !== null && (typeof v === 'object' || isFunction(v));
const isAsyncGenerator = (v) => AsyncGeneratorPrototype.isPrototypeOf(v);
const isGenerator = (v) => GeneratorPrototype.isPrototypeOf(v) || isAsyncGenerator(v);
const isThenable = (v) => isObjectLike(v) && isFunction(v.then);

const assertGen = (gen) => {
    if (!isGenerator(gen)) {
        throw new TypeError('预期是一个 Generator 或 AsyncGenerator 对象。');
    }
    return gen;
};

const combineSignals = (...signals) => {
    const list = [...new Set(signals.filter(Boolean))];
    return list.length > 1 ? AbortSignal.any(list) : list[0];
};

function classify(done, value) {
    if (!isObjectLike(value)) return done ? OP_RETURN : OP_SEND;
    if (isGenerator(value)) return done ? OP_TAIL : OP_CALL;
    if (done) return OP_RETURN;
    if (value[EFFECT] === true) return OP_EFFECT;
    return isFunction(value.then) ? OP_AWAIT : OP_SEND;
}

function extendHandlers(parent, overrides) {
    const keys = overrides ? Reflect.ownKeys(overrides) : [];
    if (keys.length === 0) return parent;
    for (const key of keys) {
        const fn = overrides[key];
        if (fn != null && !isFunction(fn)) {
            throw new TypeError(`Handler "${String(key)}" 必须是函数或 null/undefined`);
        }
    }
    return Object.assign(Object.create(parent), overrides);
}

function makeAbortable(pending, signal) {
    if (!signal) return pending;
    if (signal.aborted) {
        Promise.resolve(pending).catch(NOOP);
        return Promise.reject(signal.reason);
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        const settle = (fn) => (v) => {
            signal.removeEventListener('abort', onAbort);
            fn(v);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        Promise.resolve(pending).then(settle(resolve), settle(reject));
    });
}

/* ========================== 效应原语与内置 Handler ========================== */

export const perform = (effect, payload) => ({ [EFFECT]: true, effect, payload });
export const call = (fn, ...args) => assertGen(fn(...args));
export const all = (gens, options) => perform('all', { gens, options });
export const withHandlers = (gen, handlers) => perform('with', { gen: assertGen(gen), handlers });

// 内置 handler 依赖「未调用控制方法时，返回值（含 thenable）即恢复值」的默认行为
const BUILTIN_HANDLERS = Object.assign(Object.create(null), {
    call: (gen, { call }) => call(gen),
    tail: (gen, { tail }) => tail(gen),
    await: (v) => v,
    abort: (reason, { abort }) => abort(reason),
    exit: (value, { exit }) => exit(value),
    signal: (_, { signal }) => signal,
    with: ({ gen, handlers }, { run }) => run(gen, { handlers }),
    all(payload, { run }) {
        const { gens, options } = isFunction(payload?.[Symbol.iterator]) ? { gens: payload } : payload;
        const ac = new AbortController();
        const childOpts = { ...options, signal: combineSignals(options?.signal, ac.signal) };
        const results = [];
        let hasAsync = false;
        try {
            for (const g of gens) {
                const out = run(g, childOpts);
                if (isThenable(out)) hasAsync = true;
                results.push(out);
            }
        } catch (err) {
            ac.abort(err);
            for (const r of results) if (isThenable(r)) Promise.resolve(r).catch(NOOP);
            throw err;
        }
        return hasAsync
            ? Promise.all(results).catch((err) => { ac.abort(err); throw err; })
            : results;
    },
});

/**
 * 捕获 handler 的一次性决定（resume / throw / call / tail / abort），与调度器解耦。
 * seal() 取出决定并封口：此后任何延迟的 ctl.* 调用都会快速失败。
 * 返回的 kind 为 null 表示 handler 没调用任何控制方法（默认：以返回值恢复）。
 */
function createContinuation(signal, run) {
    let kind = null;
    let value;
    const decide = (k, v) => {
        if (kind !== null) throw new Error('Continuation already settled');
        if (k === 'call' || k === 'tail') assertGen(v);
        kind = k;
        value = v;
    };
    const ctl = {
        signal,
        run,
        resume: (v) => decide('resume', v),
        throw: (e) => decide('throw', e),
        call: (g) => decide('call', g),
        tail: (g) => decide('tail', g),
        abort: (e = new Error('Aborted')) => decide('abort', e),
        exit: (v) => decide('exit', v),
    };
    const seal = () => {
        const decision = { kind, value }; // kind 先取快照再封口
        kind ??= 'closed';
        return decision;
    };
    return { ctl, seal };
}

/* ========================== Trampoline 核心调度器 ========================== */

class Trampoline {
    #frames = [];
    #maxDepth;
    #signal;
    #handlers;
    #sendOk = true;
    #sendVal = void 0;
    #pending = null;   // 正在等待的 thenable
    #onSettled = null; // 等待结束后的续体：(value, failed) => RUN | DONE | WAIT
    #result = void 0;

    // 两个固定续体，避免每次等待都分配闭包
    #onAwaited = (val, failed) => (failed ? this.#throwInto(val) : this.#resumeWith(val)); // 纯 promise 值需再传入
    #onStepped = (res, failed) => (failed ? this.#unwind(res) : this.#consume(res)); // AsyncGenerator 步进，需解读

    constructor(entry, { maxDepth = 100_000, signal, handlers } = {}, baseHandlers = BUILTIN_HANDLERS) {
        if (maxDepth !== Infinity && (!Number.isInteger(maxDepth) || maxDepth < 1)) {
            throw new RangeError(`maxDepth 必须是大于等于 1 的整数或 Infinity，收到: ${maxDepth}`);
        }
        assertGen(entry);
        this.#maxDepth = maxDepth;
        this.#signal = signal;
        this.#handlers = extendHandlers(baseHandlers, handlers);
        this.#push(entry);
    }

    run() {
        return this.#runSync() === DONE ? this.#result : this.#runAsync();
    }

    /* ---------------------------- 栈与状态转移 ---------------------------- */

    #push(gen) {
        if (this.#frames.length >= this.#maxDepth) {
            this.#dispose();
            throw new RangeError(`Maximum call stack size exceeded (${this.#maxDepth})`);
        }
        this.#frames.push(gen);
    }

    #replaceTop(gen) {
        this.#frames[this.#frames.length - 1] = gen;
    }

    #resumeWith(val) {
        this.#sendOk = true;
        this.#sendVal = val;
        return RUN;
    }

    #throwInto(err) {
        this.#sendOk = false;
        this.#sendVal = err;
        return RUN;
    }

    #wait(pending, onSettled) {
        this.#pending = pending;
        this.#onSettled = onSettled;
        return WAIT;
    }

    #stepTop() {
        const gen = this.#frames[this.#frames.length - 1];
        const ok = this.#sendOk;
        const val = this.#sendVal;
        this.#sendOk = true;
        this.#sendVal = void 0;
        return ok ? gen.next(val) : gen.throw(val);
    }

    /** 同步生成器 return() 返回普通对象；AsyncGenerator 返回 Promise：不等待，并吞掉其拒绝 */
    #closeTop() {
        const res = this.#frames.pop().return();
        if (isThenable(res)) Promise.resolve(res).catch(NOOP);
    }

    /** 当前帧异常终止：弹出后抛给父帧；无父帧则向外抛 */
    #unwind(err) {
        this.#frames.pop();
        if (this.#frames.length === 0) throw err;
        return this.#throwInto(err);
    }

    #dispose(rethrow = false) {
        const pending = this.#pending;
        this.#pending = null;
        this.#onSettled = null;
        this.#sendVal = void 0;
        if (pending) Promise.resolve(pending).catch(NOOP);

        let firstErr;
        let hasErr = false;
        while (this.#frames.length > 0) {
            try {
                this.#closeTop();
            } catch (err) {
                if (!hasErr) { firstErr = err; hasErr = true; }
            }
        }
        if (rethrow && hasErr) throw firstErr;
    }

    #throwIfAborted() {
        const signal = this.#signal;
        if (signal?.aborted) {
            this.#dispose();
            signal.throwIfAborted();
        }
    }

    #spawn(gen, opts = {}) {
        return new Trampoline(gen, {
            maxDepth: opts.maxDepth ?? this.#maxDepth,
            signal: combineSignals(this.#signal, opts.signal),
            handlers: opts.handlers,
        }, this.#handlers).run();
    }

    /* ---------------------------- 效应分发 ---------------------------- */

    #perform({ effect, payload }) {
        const handler = this.#handlers[effect];
        if (!handler) return this.#throwInto(new Error(`Unhandled effect: "${String(effect)}"`));

        const { ctl, seal } = createContinuation(this.#signal, (gen, opts) => this.#spawn(gen, opts));
        const settle = (ok, val) => this.#apply(seal(), ok, val);

        let out;
        try {
            out = handler.call(this.#handlers, payload, ctl);
        } catch (err) {
            return settle(false, err);
        }
        return isThenable(out)
            ? this.#wait(out, (val, failed) => settle(!failed, val))
            : settle(true, out);
    }

    /** 把 handler 的决定落实到栈上；result 是 handler 的返回值或抛出的错误 */
    #apply({ kind, value }, ok, result) {
        if (!ok) {
            if (kind === null) return this.#throwInto(result); // 决定前异常 -> 抛回当前帧
            this.#dispose();                                   // 决定后异常 -> 清理并向外传播
            throw result;
        }
        switch (kind) {
            case null: return this.#resumeWith(result); // 默认：以 handler 返回值恢复
            case 'resume': return this.#resumeWith(value);
            case 'throw': return this.#throwInto(value);
            case 'call': this.#push(value); return RUN;
            case 'abort': this.#dispose(); throw value;
            case 'tail':
                try {
                    this.#closeTop();
                } catch (err) {
                    if (this.#frames.length === 0) throw err;
                    return this.#throwInto(err);
                }
                this.#push(value);
                return RUN;
            default: // 'exit'：短路，由内向外执行 finally
                this.#dispose(true);
                this.#result = value;
                return DONE;
        }
    }

    /* ---------------------------- 步进与驱动 ---------------------------- */

    #consume({ done, value }) {
        let op;
        try {
            op = classify(done, value);
        } catch (err) {
            return done ? this.#unwind(err) : this.#throwInto(err);
        }

        switch (op) {
            case OP_EFFECT: return this.#perform(value);
            case OP_CALL: this.#push(value); return RUN;
            case OP_TAIL: this.#replaceTop(value); return RUN;
            case OP_AWAIT: return this.#wait(value, this.#onAwaited);
            case OP_RETURN:
                this.#frames.pop();
                if (this.#frames.length === 0) {
                    this.#result = value;
                    return DONE;
                }
                return this.#resumeWith(value);
            default: return this.#resumeWith(value); // OP_SEND
        }
    }

    #runSync() {
        while (true) {
            this.#throwIfAborted();

            let res;
            try {
                res = this.#stepTop();
            } catch (err) {
                this.#unwind(err);
                continue;
            }

            // 同步生成器返回 {value, done}，只有 AsyncGenerator 返回 Promise
            const next = isThenable(res) ? this.#wait(res, this.#onStepped) : this.#consume(res);

            if (next === RUN) continue;
            if (next === WAIT) this.#throwIfAborted();
            return next;
        }
    }

    async #runAsync() {
        while (true) {
            const pending = this.#pending;
            const onSettled = this.#onSettled;
            this.#pending = this.#onSettled = null;

            let value;
            let failed = false;
            try {
                value = await makeAbortable(pending, this.#signal);
            } catch (err) {
                this.#throwIfAborted();
                value = err;
                failed = true;
            }

            let next = onSettled(value, failed);
            if (next === RUN) next = this.#runSync();
            if (next === DONE) return this.#result;
        }
    }
}

/* ========================== 对外 API ========================== */

export function execute(entry, options) {
    return new Trampoline(entry, options ?? {}).run();
}

export function recursive(impl, defaultOpt) {
    if (!isFunction(impl)) {
        throw new TypeError(`recursive() 预期传入一个函数，收到: ${typeof impl}`);
    }
    const self = (...args) => call(impl, self, ...args);
    self.run = (...args) => execute(self(...args), defaultOpt);
    self.runWith = (runOpt, ...args) => execute(self(...args), {
        ...defaultOpt,
        ...runOpt,
        handlers: { ...defaultOpt?.handlers, ...runOpt?.handlers },
    });
    return self;
}

/* ========================== ↓↓↓↓↓↓↓↓↓ 测试用例如下：↓↓↓↓↓↓↓↓↓ ========================== */
/** 
 * import { perform, call, all, withHandlers, execute, recursive } from './trampoline.mjs'; 
*/

function assert(cond, msg) {
    if (!cond) throw new Error(`断言失败: ${msg}`);
}

const delay = (ms, value) => new Promise((r) => setTimeout(() => r(value), ms));

/** 执行 fn 并返回它抛出的错误；没抛错则返回 undefined */
const caught = (fn) => {
    try { fn(); } catch (err) { return err; }
};
const caughtAsync = async (fn) => {
    try { await fn(); } catch (err) { return err; }
};

// 收集未处理的 rejection，结尾统一断言（取消路径必须吞掉被放弃的 Promise 的拒绝）
const unhandled = [];
process.on('unhandledRejection', (err) => unhandled.push(err));

console.time('total');

/*******************************************
 * 用例 1：嵌套数组扁平化
 *******************************************/
const flatten = recursive(function* (self, items) {
    const result = [];
    for (const item of items) {
        if (Array.isArray(item)) {
            const sub = yield self(item);
            result.push(...sub);
        } else {
            result.push(item);
        }
    }
    return result;
});

const flat1 = flatten.run([1, [2, [3, [4]]]]);
console.log('1. flatten:', flat1);
assert(JSON.stringify(flat1) === '[1,2,3,4]', '扁平化结果错误');

/*******************************************
 * 用例 2：50 万层链表求和
 *******************************************/
let syncTree;
for (let i = 0; i < 500_000; i++) {
    syncTree = { value: 1, next: syncTree };
}

let asyncTree;
for (let i = 0; i < 500_000; i++) {
    asyncTree = { value: Promise.resolve(2), next: asyncTree };
}

const sumTail = recursive(function* (self, node, acc = 0) {
    if (!node) return acc;
    const val = yield node.value;
    return self(node.next, acc + val);
});

const syncSum = sumTail.run(syncTree);
const asyncSum = await sumTail.run(asyncTree);
console.log('2. sumTail sync:', syncSum, 'async:', asyncSum);
assert(syncSum === 500_000 && asyncSum === 1_000_000, '链表求和结果错误');

/*******************************************
 * 用例 3：普通递归与 maxDepth 限制
 *******************************************/
const depthCount = recursive(function* (self, node) {
    if (!node) return 0;
    return 1 + (yield self(node.next));
});

function* mainPipeline(tree) {
    const depth = yield depthCount(tree);
    return `Total depth: ${depth}`;
}

const msg = execute(mainPipeline(syncTree), { maxDepth: 600_000 });
console.log('3. mainPipeline:', msg);
assert(msg === 'Total depth: 500000', '深度统计错误');

let overflowErr;
try {
    depthCount.runWith({ maxDepth: 1000 }, syncTree);
} catch (err) {
    overflowErr = err;
    console.log('3. 捕获栈溢出:', err.name, err.message);
}
assert(overflowErr instanceof RangeError, '应抛出 RangeError');

/*******************************************
 * 用例 4：100 万层互递归
 *******************************************/
function* isEven(n) {
    if (n === 0) return true;
    return call(isOdd, n - 1);
}

function* isOdd(n) {
    if (n === 0) return false;
    return call(isEven, n - 1);
}

const evenRes = execute(isEven(1_000_000), { maxDepth: 1 });
console.log('4. isEven(1_000_000):', evenRes);
assert(evenRes === true, '互递归结果错误');

/*******************************************
 * 用例 5：异步分页拉取与错误重试
 *******************************************/
let page3Attempts = 0;

function mockFetchPage(page) {
    return new Promise((resolve, reject) => {
        setTimeout(() => {
            if (page === 3 && page3Attempts < 2) {
                page3Attempts++;
                reject(new Error(`第 ${page} 页网络超时`));
                return;
            }
            resolve({
                items: [`item-${page}-a`, `item-${page}-b`],
                nextPage: page < 5 ? page + 1 : null,
            });
        }, 30);
    });
}

function* fetchAllPages(page, acc = []) {
    try {
        const data = yield mockFetchPage(page);
        const nextAcc = acc.concat(data.items);
        if (!data.nextPage) return nextAcc;
        return call(fetchAllPages, data.nextPage, nextAcc);
    } catch (err) {
        console.warn(`5. 拉取失败 (${err.message})，正在重试第 ${page} 页...`);
        return call(fetchAllPages, page, acc);
    }
}

const allItems = await execute(fetchAllPages(1));
console.log('5. 拉取完成:', allItems.length, '条');
assert(allItems.length === 10 && page3Attempts === 2, '分页重试结果错误');

/*******************************************
 * 用例 6：同步/异步透明的业务逻辑；yield 的值读取属性抛错
 *******************************************/
function* getUserDisplayName(fetchUser, userId) {
    try {
        const user = yield fetchUser(userId);
        if (!user) return 'Guest';
        const profile = yield user.getProfile();
        return `${user.name} (${profile.role})`;
    } catch (err) {
        return `Error: ${err.message}`;
    }
}

const syncFetchUser = () => ({ name: 'Alice', getProfile: () => ({ role: 'Admin' }) });
const asyncFetchUser = async () => ({ name: 'Bob', getProfile: async () => ({ role: 'Editor' }) });

const r1 = execute(getUserDisplayName(syncFetchUser, 1));
const r2 = await execute(getUserDisplayName(asyncFetchUser, 2));
console.log('6. displayName:', r1, '|', r2);
assert(r1 === 'Alice (Admin)' && r2 === 'Bob (Editor)', '同步/异步透明结果错误');

// 已撤销的 Proxy：任何属性访问都会抛错，应按 await 语义抛回 yield 处，而不是让调用栈泄漏
function* yieldRevokedProxy() {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    try {
        yield proxy;
        return 'no error';
    } catch (err) {
        return err instanceof TypeError ? 'caught TypeError' : 'caught other';
    }
}
const revokedRes = execute(yieldRevokedProxy());
console.log('6.2 yield 已撤销的 Proxy:', revokedRes);
assert(revokedRes === 'caught TypeError', '属性访问抛错应抛回 yield 处');

/*******************************************
 * 用例 7：AbortSignal 异步取消、同步取消、预取消与取消后拒绝保护
 *******************************************/
// 7.1 异步超时取消
let asyncCleaned = false;
let longTimer;
function* longTask() {
    try {
        yield new Promise((r) => { longTimer = setTimeout(r, 5000); });
        return 'done';
    } finally {
        asyncCleaned = true;
    }
}

const controller = new AbortController();
setTimeout(() => controller.abort(new Error('请求超时')), 100);

try {
    await execute(longTask(), { signal: controller.signal });
    assert(false, '异步取消不应成功');
} catch (err) {
    console.log('7.1 异步链路已中断:', err.message);
    assert(err.message === '请求超时' && asyncCleaned, '异步取消应清理资源');
} finally {
    clearTimeout(longTimer);
}

// 7.2 同步阶段主动取消
let syncCleaned = false;
function* syncAbortTask(ctrl) {
    try {
        yield 1;
        ctrl.abort(new Error('同步阶段主动取消'));
        yield 2;
    } finally {
        syncCleaned = true;
    }
}

const syncController = new AbortController();
try {
    execute(syncAbortTask(syncController), { signal: syncController.signal });
    assert(false, '同步取消不应成功');
} catch (err) {
    console.log('7.2 同步链路已中断:', err.message);
    assert(err.message === '同步阶段主动取消' && syncCleaned, '同步取消应清理资源');
}

// 7.3 入口前已取消
let preCleaned = false;
function* neverStarted() {
    try {
        yield 1;
    } finally {
        preCleaned = true;
    }
}
const preAborted = AbortSignal.abort(new Error('已取消'));
try {
    execute(neverStarted(), { signal: preAborted });
    assert(false, '入口前取消不应成功');
} catch (err) {
    console.log('7.3 入口前已取消:', err.message);
    assert(err.message === '已取消' && !preCleaned, '应抛出取消原因且不进入未启动的 finally');
}

// 7.4 同一步内先取消、再产生 rejection：应同步抛出取消原因，且被放弃的 rejection 不会变成 unhandledRejection
const syncYieldRejectCtrl = new AbortController();
let syncYieldRejectCleaned = false;
function* abortBeforeYieldReject() {
    try {
        syncYieldRejectCtrl.abort(new Error('同步先取消'));
        yield Promise.reject(new Error('后续拒绝'));
    } finally {
        syncYieldRejectCleaned = true;
    }
}

try {
    execute(abortBeforeYieldReject(), { signal: syncYieldRejectCtrl.signal });
    assert(false, '应同步抛出取消原因');
} catch (err) {
    console.log('7.4a 同步取消并吞掉 yield rejection:', err.message);
    assert(err.message === '同步先取消' && syncYieldRejectCleaned, '应同步抛出取消原因并清理');
}

const asyncRejectCtrl = new AbortController();
async function* abortBeforeThrow() {
    asyncRejectCtrl.abort(new Error('异步先取消'));
    throw new Error('后抛错');
}

try {
    await execute(abortBeforeThrow(), { signal: asyncRejectCtrl.signal });
    assert(false, '应抛出取消原因');
} catch (err) {
    console.log('7.4b AsyncGenerator 取消并吞掉 rejection:', err.message);
    assert(err.message === '异步先取消', '应优先抛出取消原因');
}

/*******************************************
 * 用例 8：AsyncGenerator 与普通 Generator 双向混用
 *******************************************/
async function* createAsyncStream(count) {
    for (let i = 1; i <= count; i++) {
        yield await delay(20, i);
    }
}

// 8.1 同步 Generator 调用 AsyncGenerator（async function* 内推荐直接 await）
const sumAsyncStream = recursive(async function* (self, stream, acc = 0) {
    for await (const num of stream) {
        const doubled = await delay(10, num * 2);
        acc += doubled;
    }
    return acc;
});

function* asyncPipeline() {
    const stream = createAsyncStream(4); // 1, 2, 3, 4
    const total = yield sumAsyncStream(stream);
    return `AsyncGenerator 总计: ${total}`;
}

const streamRes = await execute(asyncPipeline());
console.log('8.1', streamRes);
assert(streamRes === 'AsyncGenerator 总计: 20', 'AsyncGenerator 累加结果应为 20');

// 8.2 AsyncGenerator 尾递归 + 异步 finally（O(1) 栈空间）
const asyncTailTrace = [];
const asyncCountdown = recursive(async function* (self, n, acc = 0) {
    try {
        if (n === 0) return acc;
        const step = await delay(5, n);
        return self(n - 1, acc + step);
    } finally {
        await delay(1);
        asyncTailTrace.push(n);
    }
});

const asyncTailRes = await asyncCountdown.runWith({ maxDepth: 1 }, 4);
console.log('8.2 AsyncGenerator 尾递归:', asyncTailRes, 'finally:', asyncTailTrace);
assert(
    asyncTailRes === 10 && JSON.stringify(asyncTailTrace) === '[4,3,2,1,0]',
    'AsyncGenerator 尾递归及异步 finally 顺序错误',
);

// 8.3 跨帧异常传播：同步捕获异步异常 + 异步捕获同步异常
async function* asyncThrower() {
    await delay(5);
    throw new Error('async-boom');
}

function* syncCatchAsync() {
    try {
        return yield call(asyncThrower);
    } catch (err) {
        return `sync caught: ${err.message}`;
    }
}

function* syncThrower() {
    throw new Error('sync-boom');
}

async function* asyncCatchSync() {
    try {
        return yield call(syncThrower);
    } catch (err) {
        return `async caught: ${err.message}`;
    }
}

const c1 = await execute(syncCatchAsync());
const c2 = await execute(asyncCatchSync());
console.log('8.3 跨帧异常:', c1, '|', c2);
assert(c1 === 'sync caught: async-boom' && c2 === 'async caught: sync-boom', '跨帧异常捕获错误');

// 8.4 AsyncGenerator 内部触发 maxDepth 溢出，不应被误吞或二次 unwind
const asyncDeep = recursive(async function* (self, n) {
    if (n === 0) return 0;
    return 1 + (yield self(n - 1));
});

let asyncOverflowErr;
try {
    await asyncDeep.runWith({ maxDepth: 5 }, 10);
} catch (err) {
    asyncOverflowErr = err;
    console.log('8.4 异步栈溢出保护:', err.name, err.message);
}
assert(asyncOverflowErr instanceof RangeError, '异步链路超深应抛出 RangeError');

// 8.5 AsyncGenerator 内 yield 的 thenable 由语言自身等待，执行器只会收到解析后的值
async function* yieldThenables() {
    const a = yield Promise.resolve(1);
    const b = yield { then: (resolve) => setTimeout(() => resolve(2), 5) };
    return a + b;
}
const thenableRes = await execute(yieldThenables());
console.log('8.5 AsyncGenerator 内 yield thenable:', thenableRes);
assert(thenableRes === 3, 'async 生成器内 yield 的 thenable 应已被解析');

/*******************************************
 * 用例 9：return / yield 的 Promise 语义
 *******************************************/
// 9.1 同步子帧 return p：调用者拿到的是 Promise 本身，且全程同步
function* returnsPromise() {
    return Promise.resolve(42);
}
function* callerOfReturnsPromise() {
    const r = yield returnsPromise();
    return { r };
}
const res91 = execute(callerOfReturnsPromise());
assert(!(res91 instanceof Promise), '全程同步时 execute 应直接返回结果');
assert(res91.r instanceof Promise, 'return p 不应被等待，调用者拿到的应是 Promise 本身');
assert((await res91.r) === 42, 'Promise 本身应能解析出 42');
console.log('9.1 return p 不被等待: r 是 Promise，解析后 =', await res91.r);

// 9.2 return yield p：先等待再返回
function* returnsYieldedPromise() {
    return yield Promise.resolve(42);
}
function* callerOfReturnsYielded() {
    const r = yield returnsYieldedPromise();
    return r + 1;
}
const res92 = await execute(callerOfReturnsYielded());
console.log('9.2 return yield p:', res92);
assert(res92 === 43, 'return yield p 应得到解析后的值 42，r + 1 = 43');

// 9.3 AsyncGenerator 内 return p：由语言等待
async function* asyncReturnsPromise() {
    return Promise.resolve(42);
}
function* callerOfAsyncReturns() {
    const r = yield asyncReturnsPromise();
    return r + 1;
}
const res93 = await execute(callerOfAsyncReturns());
console.log('9.3 async 生成器 return p:', res93);
assert(res93 === 43, 'AsyncGenerator return p 应已被语言等待');

// 9.4 入口生成器 return p：execute 原样返回该 Promise
function* entryReturnsPromise() {
    return Promise.resolve(7);
}
const res94 = execute(entryReturnsPromise());
assert(res94 instanceof Promise, '入口 return p 时 execute 应原样返回该 Promise');
assert((await res94) === 7, '入口 return p 的值应为 7');
console.log('9.4 入口 return p:', await res94);

// 9.5 不自动等待的用途：子帧各自发起请求并 return Promise，调用者收集后并发等待
function* fetchOne(n) {
    return delay(30, n * 2); // 有意 return Promise，不等待
}
function* fetchConcurrently() {
    const pending = [];
    for (const n of [1, 2, 3]) pending.push(yield fetchOne(n)); // 三个请求同时在途
    return yield Promise.all(pending);
}
const t95 = performance.now();
const res95 = await execute(fetchConcurrently());
const cost95 = performance.now() - t95;
console.log('9.5 并发收集 Promise:', res95, `耗时 ${cost95.toFixed(0)}ms（串行需 90ms 以上）`);
assert(JSON.stringify(res95) === '[2,4,6]', '并发收集结果错误');
assert(cost95 < 85, '三个 30ms 请求应并发完成（约 30ms），而不是串行（90ms 以上）');

/*******************************************
 * 用例 10：yield 回传、参数校验、错误出口
 *******************************************/
// 10.1 yield <其他值> 原样回传
const token = { id: 1 };
const fakeThenable = { then: 1 };
function* echo() {
    const a = yield token;
    const b = yield undefined;
    const c = yield 5;
    const d = yield fakeThenable;
    return { sameToken: a === token, b, c, sameFake: d === fakeThenable };
}
const echoRes = execute(echo());
console.log('10.1 yield 原样回传:', echoRes);
assert(
    echoRes.sameToken && echoRes.b === undefined && echoRes.c === 5 && echoRes.sameFake,
    'yield 的普通值应原样回传',
);

// 10.2 execute() 入口必须是 Generator / AsyncGenerator 对象
function* noop() { }
for (const bad of [null, undefined, {}, noop, Promise.resolve(), [][Symbol.iterator]()]) {
    assert(caught(() => execute(bad)) instanceof TypeError, `execute(${String(bad)}) 应抛出 TypeError`);
}
// options 为 null 时也应正常工作
assert(caught(() => execute(noop(), null)) === undefined, 'options=null 应合法');

// 10.3 maxDepth 校验：必须是 >= 1 的整数或 Infinity
for (const bad of [0, -1, 1.5, NaN, '10', null]) {
    assert(
        caught(() => execute(noop(), { maxDepth: bad })) instanceof RangeError,
        `maxDepth=${String(bad)} 应抛出 RangeError`,
    );
}
assert(caught(() => execute(noop(), { maxDepth: Infinity })) === undefined, 'maxDepth=Infinity 应合法');
assert(caught(() => execute(noop(), { maxDepth: 1 })) === undefined, 'maxDepth=1 应合法');

// 10.4 call() / recursive() 的参数校验
assert(caught(() => call(() => 1)) instanceof TypeError, 'call 的函数返回非生成器应抛出 TypeError');
assert(caught(() => call(async () => { })) instanceof TypeError, 'call 的函数返回 Promise 应抛出 TypeError');
assert(caught(() => recursive(123)) instanceof TypeError, 'recursive 传入非函数应抛出 TypeError');
console.log('10.2-10.4 参数校验通过');

// 10.5 未捕获异常一路传到顶层：沿途各帧的 finally 由内向外执行
const throwOrder = [];
function* innerThrows() {
    try {
        throw new Error('inner-boom');
    } finally {
        throwOrder.push('inner');
    }
}
function* outerNoCatch() {
    try {
        yield innerThrows();
    } finally {
        throwOrder.push('outer');
    }
}
const syncUncaught = caught(() => execute(outerNoCatch()));
console.log('10.5a 同步未捕获异常:', syncUncaught?.message, throwOrder);
assert(syncUncaught?.message === 'inner-boom' && throwOrder.join() === 'inner,outer', '同步未捕获异常传播或 finally 顺序错误');

const asyncThrowOrder = [];
async function* innerAsyncThrows() {
    try {
        await delay(5);
        throw new Error('async-inner-boom');
    } finally {
        asyncThrowOrder.push('inner');
    }
}
function* outerNoCatchAsync() {
    try {
        yield innerAsyncThrows();
    } finally {
        asyncThrowOrder.push('outer');
    }
}
const asyncUncaught = await caughtAsync(() => execute(outerNoCatchAsync()));
console.log('10.5b 异步未捕获异常:', asyncUncaught?.message, asyncThrowOrder);
assert(
    asyncUncaught?.message === 'async-inner-boom' && asyncThrowOrder.join() === 'inner,outer',
    '异步未捕获异常传播或 finally 顺序错误',
);

/*******************************************
 * 用例 11：中止执行时的清理（取消 / 溢出）
 *******************************************/
// 11.1 取消：由内向外关闭各帧
const abortOrder = [];
const orderCtrl = new AbortController();
function* innerOnAbort() {
    try {
        orderCtrl.abort(new Error('清理顺序'));
        yield 1;
        yield 2;
    } finally {
        abortOrder.push('inner');
    }
}
function* outerOnAbort() {
    try {
        yield innerOnAbort();
    } finally {
        abortOrder.push('outer');
    }
}
const abortErr = caught(() => execute(outerOnAbort(), { signal: orderCtrl.signal }));
console.log('11.1 取消时清理顺序:', abortOrder);
assert(abortErr?.message === '清理顺序' && abortOrder.join() === 'inner,outer', '取消应由内向外清理各帧');

// 11.2 maxDepth 溢出：各帧的 finally 会执行，但不会注入任何 catch（溢出是致命错误）
const overflowTrace = [];
const guarded = recursive(function* (self, n) {
    try {
        return n === 0 ? 0 : 1 + (yield self(n - 1));
    } catch (err) {
        overflowTrace.push('catch'); // 不应执行
        throw err;
    } finally {
        overflowTrace.push('finally');
    }
});
const guardedErr = caught(() => guarded.runWith({ maxDepth: 3 }, 10));
console.log('11.2 溢出时的清理:', guardedErr?.name, overflowTrace);
assert(guardedErr instanceof RangeError, '应抛出 RangeError');
assert(overflowTrace.join() === 'finally,finally,finally', '溢出应只执行 3 帧的 finally，且不进入 catch');

// 11.3 同步生成器的 finally 内 yield 会被忽略：清理不会因此挂起，取消原因照常抛出
let finallyReached = false;
const finallyYieldCtrl = new AbortController();
function* yieldsInFinally() {
    try {
        yield 1;
        finallyYieldCtrl.abort(new Error('finally 内 yield'));
        yield 2;
    } finally {
        finallyReached = true;
        yield 'ignored';
    }
}
const finallyYieldErr = caught(() => execute(yieldsInFinally(), { signal: finallyYieldCtrl.signal }));
console.log('11.3 finally 内 yield:', finallyYieldErr?.message);
assert(finallyYieldErr?.message === 'finally 内 yield' && finallyReached, 'finally 内的 yield 应被忽略，取消原因照常抛出');

/*******************************************
 * 用例 12：perform 效应扩展、递归、短路、中断与作用域覆盖
 *******************************************/
// 12.1 同步 / 异步 Handler 透明切换
function* getGreeting(id) {
    yield perform('log', `query user ${id}`);
    const user = yield perform('http', `/users/${id}`);
    return `Hello, ${user.name}`;
}

const syncLogs = [];
const syncGreet = execute(getGreeting(1), {
    handlers: {
        log(msg, { resume }) { syncLogs.push(msg); resume(); },
        http(_, { resume }) { resume({ name: 'Alice' }); },
    },
});
assert(!(syncGreet instanceof Promise) && syncGreet === 'Hello, Alice' && syncLogs.length === 1, '12.1 同步效应应零 Promise 返回');

const asyncGreet = execute(getGreeting(2), {
    handlers: {
        log(_, { resume }) { resume(); },
        async http(_, { resume }) {
            const data = await delay(10, { name: 'Bob' });
            return resume(data);
        },
    },
});
assert(asyncGreet instanceof Promise && (await asyncGreet) === 'Hello, Bob', '12.1 异步效应应自动升格为 Promise');
console.log('12.1 同步/异步效应:', syncGreet, '|', await asyncGreet);

// 12.2 未注册效应 & Handler 恢复前抛错 -> 均注入当前帧 try/catch；重复 resume -> 向外抛出
function* testEffectErrors() {
    let a, b;
    try { yield perform('denied'); } catch (e) { a = e.message; }
    try { yield perform('boom'); } catch (e) { b = e.message; }
    return { a, b };
}
const errRes = execute(testEffectErrors(), {
    handlers: {
        boom() { throw new Error('handler-fail'); },
    },
});
assert(errRes.a.includes('Unhandled effect') && errRes.b === 'handler-fail', '12.2 效应错误应抛回业务层');

const doubleResumeErr = caught(() => execute((function* () { yield perform('dup'); })(), {
    handlers: { dup(_, { resume }) { resume(1); resume(2); } },
}));
assert(doubleResumeErr?.message === 'Continuation already settled', '12.2 重复 resume 应向外抛错');

// 12.3 短路返回与内部中断：由内向外清理 finally
const exitTrace = [];
function* exitInner() {
    try {
        yield perform('exit', 'early-value');
        return 'unreachable';
    } finally {
        exitTrace.push('inner');
    }
}
function* exitOuter() {
    try {
        yield exitInner();
    } finally {
        exitTrace.push('outer');
    }
}
const exitRes = execute(exitOuter());
assert(exitRes === 'early-value' && exitTrace.join() === 'inner,outer', '12.3 exit 短路返回值或清理顺序错误');

const abortTrace2 = [];
function* selfAbort() {
    try {
        yield perform('abort', new Error('self-stop'));
    } finally {
        abortTrace2.push('cleaned');
    }
}
const selfAbortErr = caught(() => execute(selfAbort()));
assert(selfAbortErr?.message === 'self-stop' && abortTrace2.join() === 'cleaned', '12.3 perform abort 错误');
console.log('12.2-12.3 效应错误、短路与中断通过');

// 12.4 perform('tail') 尾调用替换 + 自定义 retry 效应（利用 ctl.call 压栈）
const tailTrace = [];
function* tailNext(v) { return v * 10; }
function* tailViaPerform(v) {
    try {
        yield perform('tail', tailNext(v));
        return 'unreachable';
    } finally {
        tailTrace.push('old-closed');
    }
}
const tailRes = execute(tailViaPerform(7));
assert(tailRes === 70 && tailTrace.join() === 'old-closed', '12.4 perform(tail) 应先清理旧帧再替换');

let retryCount = 0;
function* flakyTask() {
    retryCount++;
    if (retryCount < 3) throw new Error('temp');
    return 'recovered';
}
const retryRes = execute((function* () {
    return yield perform('retry', { times: 3, fn: flakyTask });
})(), {
    handlers: {
        retry({ times, fn }, { call }) {
            call((function* loop(left) {
                try {
                    return yield fn();
                } catch (err) {
                    if (left <= 1) throw err;
                    return loop(left - 1); // 尾递归重试，O(1) 栈
                }
            })(times));
        },
    },
});
assert(retryRes === 'recovered' && retryCount === 3, '12.4 ctl.call 扩展 retry 效应错误');
console.log('12.4 perform(tail) & ctl.call(retry):', tailRes, '|', retryRes);

// 12.5 all 自动继承 handlers + withHandlers 局部覆盖 + perform('signal')
function* readEnv(key) {
    return yield perform('env', key);
}
function* scopedPipeline() {
    const syncPair = yield all([readEnv('A'), readEnv('B')]); // 纯同步并发收集
    const mocked = yield withHandlers(readEnv('A'), {
        env: (k, { resume }) => resume(`mock:${k}`),
    });
    const outerStillIntact = yield readEnv('A');
    const sig = yield perform('signal');
    return { syncPair, mocked, outerStillIntact, hasSig: sig instanceof AbortSignal };
}
const scopeCtrl = new AbortController();
const scopeRes = execute(scopedPipeline(), {
    signal: scopeCtrl.signal,
    handlers: { env: (k, { resume }) => resume(`real:${k}`) },
});
assert(!(scopeRes instanceof Promise), '12.5 纯同步 all + withHandlers 不应升格为 Promise');
assert(
    JSON.stringify(scopeRes.syncPair) === '["real:A","real:B"]'
    && scopeRes.mocked === 'mock:A'
    && scopeRes.outerStillIntact === 'real:A'
    && scopeRes.hasSig,
    '12.5 all / withHandlers / signal 行为错误',
);

// 12.6 AsyncGenerator 内部调用异步 perform
async function* asyncGenWithEffect() {
    const prefix = await delay(5, 'Hi');
    const user = yield perform('http', '/u');
    return `${prefix}, ${user.name}`;
}
const mixRes = await execute(asyncGenWithEffect(), {
    handlers: {
        async http(_, { resume }) {
            const data = await delay(10, { name: 'Carol' });
            return resume(data);
        },
    },
});
assert(mixRes === 'Hi, Carol', '12.6 AsyncGenerator + 异步效应混用错误');
console.log('12.5-12.6 作用域覆盖、all 与 AsyncGenerator 异步效应通过:', mixRes);

// 12.7 Symbol 效应、显式禁用内置效应、非法 handler 校验
const SYM = Symbol('sym-effect');
const symRes = execute((function* () {
    const v = yield perform(SYM, 42);
    let denied = false;
    try { yield perform('exit', 'nope'); } catch { denied = true; }
    return { v, denied };
})(), {
    handlers: {
        [SYM]: (n, { resume }) => resume(n * 2),
        exit: null, // 显式禁用内置 exit
    },
});
assert(symRes.v === 84 && symRes.denied, '12.7 Symbol 效应或禁用内置效应失败');
assert(caught(() => execute(noop(), { handlers: { bad: 123 } })) instanceof TypeError, '12.7 非法 handler 应立即抛错');

// 12.8 all 支持 Set 且任一分支失败时自动取消兄弟分支
let siblingAborted = false;
const allFailErr = await caughtAsync(() => execute((function* () {
    return yield all(new Set([
        (function* () {
            try { yield delay(5000); } finally { siblingAborted = true; }
        })(),
        (function* () {
            yield delay(10);
            throw new Error('branch-boom');
        })(),
    ]));
})()));
assert(allFailErr?.message === 'branch-boom' && siblingAborted, '12.8 all 失败应取消兄弟分支');

// 12.9 短路后延迟调用 ctl.resume 应快速失败
let leakedCtl;
const shortOut = execute((function* () { yield perform('short'); })(), {
    handlers: { short(_, ctl) { leakedCtl = ctl; ctl.exit('done'); } },
});
assert(shortOut === 'done' && caught(() => leakedCtl.resume(1))?.message === 'Continuation already settled', '12.9 短路后应封口 ctl');

// 12.10 未调用控制方法时，返回值即恢复值；返回 thenable 则先等待；恢复前抛错/拒绝仍抛回当前帧
const plainHandlers = { plain: () => 1, bad: () => { throw new Error('plain-fail'); } };
function* defaultResume() {
    const a = yield perform('plain');
    let b;
    try { yield perform('bad'); } catch (e) { b = e.message; }
    const c = yield perform('lazy');
    let d;
    try { yield perform('lazyBad'); } catch (e) { d = e.message; }
    return [a, b, c, d];
}
const defSync = execute((function* () { return [yield perform('plain'), yield perform('await', 5)]; })(), { handlers: plainHandlers });
assert(JSON.stringify(defSync) === '[1,5]', '12.10 同步默认恢复应零 Promise');
const defAsync = await execute(defaultResume(), {
    handlers: {
        ...plainHandlers,
        lazy: async () => delay(5, 3),
        lazyBad: async () => { throw new Error('lazy-fail'); },
    },
});
assert(JSON.stringify(defAsync) === '[1,"plain-fail",3,"lazy-fail"]', '12.10 异步默认恢复结果错误');
console.log('12.7-12.10 扩展边界与默认恢复校验通过', defAsync);

// 所有用例结束后统一检查未处理的 rejection
await delay(20);
assert(unhandled.length === 0, `存在未处理的 rejection: ${unhandled.map((e) => e?.message)}`);

console.timeEnd('total');
console.log('\n全部用例执行通过！');