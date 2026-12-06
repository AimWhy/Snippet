/**
 * 基于 Generator / AsyncGenerator 的 trampoline 执行器。
 *
 * 生成器内可用的写法：
 * - yield call(fn, ...args) / yield self(...args) / yield gen()   普通调用：压入新栈帧，返回后回到当前栈帧
 * - return call(fn, ...args) / return self(...) / return gen()    尾调用：当前帧结束后直接替换为新栈帧，栈空间 O(1)
 * - yield <thenable>                                              等待异步结果（遇到 thenable 才切换为异步）
 * - yield <其他值>                                                 原样作为 yield 表达式的结果回传
 *
 * 返回值：execute() 全程同步时直接返回结果；一旦出现 thenable 或 AsyncGenerator，则返回 Promise。
 *
 * 约定与限制：
 * - 裸 Generator / AsyncGenerator 对象一律视为子调用或尾调用，不能当作普通数据 yield / return。
 * - 子帧 return 的 Promise 不会被自动等待（只会作为普通值交给调用者），需要等待请写 `return yield p`。
 *   AsyncGenerator 内部请直接用 await，语言本身会等待 yield / return 的 Promise。
 * - 超过 maxDepth 的 RangeError 视为致命错误：先清理整条调用栈再抛出，不会注入到任何生成器的 try/catch 中。
 *   尾调用替换栈帧，不增加深度，因此不受 maxDepth 限制。
 * - 传入 signal 时，取消会清理整条调用栈（触发各帧 finally），并抛出 signal.reason：
 *   在同步阶段发现取消则同步抛出，在异步等待阶段发现取消则 reject。
 *   清理对每个栈帧只调用一次 gen.return()，因此 finally 块内应保持同步清理、不要 yield。
 * - 无论 execute 以何种方式失败（异常、溢出、取消），调用栈都已被清空。
 */

const GEN_NONE = 0;
const GEN_SYNC = 1;
const GEN_ASYNC = 2;

// 驱动状态
const RUN = 0;        // 可继续同步驱动
const DONE = 1;       // 整个调用栈已结束，最终结果在 #result
const WAIT_VALUE = 2; // 等待 yield 出的 thenable，其结果作为 yield 表达式的值
const WAIT_STEP = 3;  // 等待 AsyncGenerator 的一步结果 { done, value }

const NOOP = Function.prototype;

/** 判定生成器类型：GEN_NONE / GEN_SYNC / GEN_ASYNC。永不抛错：属性访问抛错（如已撤销的 Proxy）按普通值处理 */
function getGeneratorKind(v) {
    if (v === null || typeof v !== 'object') {
        return GEN_NONE;
    }

    try {
        const tag = v[Symbol.toStringTag];
        if (tag !== 'Generator' && tag !== 'AsyncGenerator') return GEN_NONE;
        if (typeof v.next !== 'function' || typeof v.throw !== 'function' || typeof v.return !== 'function') {
            return GEN_NONE;
        }
        return tag === 'Generator' ? GEN_SYNC : GEN_ASYNC;
    } catch {
        return GEN_NONE;
    }
}

export const call = (fn, ...args) => {
    const gen = fn(...args);
    if (getGeneratorKind(gen) === GEN_NONE) {
        throw new TypeError('预期是一个 Generator 或 AsyncGenerator 对象。');
    }
    return gen;
};

/** 等待 pending，同时响应 signal（signal 已取消则立即 reject）；pending 之后无论成败都已被处理，不会产生未处理的拒绝 */
function awaitWithSignal(pending, signal) {
    if (!signal) {
        return pending;
    }

    return new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        const settle = (fn) => (data) => {
            signal.removeEventListener('abort', onAbort);
            fn(data);
        };

        if (signal.aborted) {
            onAbort();
        } else {
            signal.addEventListener('abort', onAbort, { once: true });
        }

        Promise.resolve(pending).then(settle(resolve), settle(reject));
    });
}

class Trampoline {
    #frames;                 // 调用栈：栈顶是当前执行的生成器
    #isAsync;                // 与 #frames 平行，记录每帧是否是 AsyncGenerator（避免反复判定）
    #maxDepth;
    #signal;
    #sendOk = true;          // 栈顶下次恢复：true → next(val)，false → throw(val)
    #sendVal = undefined;
    #pending = undefined;    // WAIT_VALUE / WAIT_STEP 时待等待的对象
    #result = undefined;     // DONE 时的最终结果

    constructor(entry, { maxDepth = 100_000, signal } = {}) {
        if (maxDepth !== Infinity && (!Number.isInteger(maxDepth) || maxDepth < 1)) {
            throw new RangeError(`maxDepth 必须是大于等于 1 的整数或 Infinity，收到: ${maxDepth}`);
        }
        const kind = getGeneratorKind(entry);
        if (kind === GEN_NONE) {
            throw new TypeError('execute() 预期传入一个 Generator 或 AsyncGenerator 对象。');
        }
        this.#maxDepth = maxDepth;
        this.#signal = signal;
        this.#frames = [entry];
        this.#isAsync = [kind === GEN_ASYNC];
    }

    /** 同步驱动；需要异步等待时交给 #runAsync，返回 Promise */
    run() {
        const status = this.#runSync();
        return status === DONE ? this.#result : this.#runAsync(status);
    }

    /* ---------------------------- 栈操作 ---------------------------- */

    #pop() {
        this.#isAsync.pop();
        return this.#frames.pop();
    }

    #push(gen, isAsync) {
        if (this.#frames.length >= this.#maxDepth) {
            this.#dispose();
            throw new RangeError(`Maximum call stack size exceeded (${this.#maxDepth})`);
        }
        this.#frames.push(gen);
        this.#isAsync.push(isAsync);
    }

    #replaceTop(gen, isAsync) {
        const top = this.#frames.length - 1;
        this.#frames[top] = gen;
        this.#isAsync[top] = isAsync;
    }

    #send(ok, val) {
        this.#sendOk = ok;
        this.#sendVal = val;
    }

    /** 驱动栈顶生成器一步，并立即清空暂存值，避免挂起帧持留大对象 */
    #stepTop() {
        const gen = this.#frames[this.#frames.length - 1];
        const ok = this.#sendOk;
        const val = this.#sendVal;
        this.#sendOk = true;
        this.#sendVal = undefined;
        return ok ? gen.next(val) : gen.throw(val);
    }

    /** 栈顶生成器因未捕获异常终止：弹出它，把异常交给调用者；没有调用者则继续向外抛 */
    #unwind(err) {
        this.#pop();
        if (this.#frames.length === 0) {
            throw err;
        }
        this.#send(false, err);
    }

    /** 放弃执行：吞掉未消费的 #pending 的后续拒绝，再由内向外关闭所有栈帧（触发各自的 finally） */
    #dispose() {
        const pending = this.#pending;
        this.#pending = undefined;
        this.#sendVal = undefined;
        if (pending) {
            Promise.resolve(pending).catch(NOOP);
        }

        while (this.#frames.length > 0) {
            const isAsync = this.#isAsync[this.#isAsync.length - 1];
            const gen = this.#pop();
            try {
                const res = gen.return();
                isAsync && Promise.resolve(res).catch(NOOP);
            } catch {
                // 忽略，确保外层栈帧也能被清理
            }
        }
    }

    #throwIfAborted() {
        const signal = this.#signal;
        if (signal?.aborted) {
            this.#dispose();
            signal.throwIfAborted();
        }
    }

    /* ---------------------------- 驱动 ---------------------------- */

    /**
     * 处理栈顶生成器的一步结果 { done, value }，返回：
     * - RUN        → 已更新栈状态，可继续驱动
     * - WAIT_VALUE → yield 了 thenable，已存入 #pending
     * - DONE       → 调用栈清空，最终结果在 #result
     */
    #consume({ done, value }) {
        if (done) {
            // return <gen>：尾调用，替换栈顶
            const kind = getGeneratorKind(value);
            if (kind !== GEN_NONE) {
                this.#replaceTop(value, kind === GEN_ASYNC);
                return RUN;
            }

            // return <其他值>：弹出栈顶，结果交给调用者或作为最终结果
            this.#pop();
            if (this.#frames.length === 0) {
                this.#result = value;
                return DONE;
            }

            this.#send(true, value);
            return RUN;
        }

        // yield：原始值走快速路径，只有对象/函数才需要进一步判定
        if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
            const kind = getGeneratorKind(value);
            if (kind !== GEN_NONE) {
                this.#push(value, kind === GEN_ASYNC); // yield <gen>：普通调用
                return RUN;
            }

            let isThenable;
            try {
                isThenable = typeof value.then === 'function';
            } catch (err) {
                this.#send(false, err); // 读取 then 抛错，与 await 语义一致：抛回当前帧
                return RUN;
            }

            if (isThenable) {
                this.#pending = value;
                return WAIT_VALUE;
            }
        }

        this.#send(true, value);
        return RUN;
    }

    /**
     * 同步驱动直到：
     * - DONE       → 全部执行完毕
     * - WAIT_VALUE → 遇到 thenable
     * - WAIT_STEP  → 栈顶是 AsyncGenerator，step 返回 Promise
     *
     * 取消检查点：每步之前，以及每次转入等待之前（此时若已取消就不必再等，#pending 由 #dispose 兜底处理）。
     */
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

            let next;
            if (this.#isAsync[this.#isAsync.length - 1]) {
                this.#pending = res;
                next = WAIT_STEP;
            } else {
                next = this.#consume(res);
            }

            if (next === RUN) {
                continue;
            }
            if (next !== DONE) {
                this.#throwIfAborted();
            }
            return next;
        }
    }

    /** 异步驱动：等待 #pending，把结果写回栈后回到同步驱动，循环直到结束 */
    async #runAsync(status) { // WAIT_STEP | WAIT_VALUE
        while (true) {
            const pending = this.#pending;
            this.#pending = undefined;

            let outcome;
            let failed = false;
            try {
                outcome = await awaitWithSignal(pending, this.#signal);
            } catch (err) {
                this.#throwIfAborted(); // 若由取消引起，优先抛出取消原因
                outcome = err;
                failed = true;
            }

            // 注意：#consume 抛出的错误（如 maxDepth 溢出）不在 try 内，不会被误吞或二次 unwind
            let next = RUN;
            if (status === WAIT_VALUE) {
                this.#send(!failed, outcome);   // 成功 → 作为 yield 结果；失败 → 抛入当前帧
            } else if (failed) {
                this.#unwind(outcome);          // AsyncGenerator 未捕获异常而终止
            } else { // WAIT_STEP => step 返回 Promise
                next = this.#consume(outcome);  // outcome 是 { done, value }
            }

            if (next === RUN) {
                next = this.#runSync();
            }
            if (next !== DONE) {
                status = next;
                continue;
            }
            return this.#result;
        }
    }
}

export function execute(entry, options = {}) {
    return new Trampoline(entry, options).run();
}

export function recursive(impl, defaultOpt) {
    if (typeof impl !== 'function') {
        throw new TypeError(`recursive() 预期传入一个函数，收到: ${typeof impl}`);
    }
    const self = (...args) => call(impl, self, ...args);
    self.run = (...args) => execute(self(...args), defaultOpt);
    self.runWith = (runOpt, ...args) => execute(self(...args), { ...defaultOpt, ...runOpt });
    return self;
}


/*---------------------------------------------------------------------------------------*/

function assert(cond, msg) {
    if (!cond) throw new Error(`断言失败: ${msg}`);
}

const delay = (ms, value) => new Promise((r) => setTimeout(() => r(value), ms));

// 收集未处理的 rejection，结尾统一断言（取消路径必须吞掉被放弃的 Promise 的拒绝）
const unhandled = [];
process.on('unhandledRejection', (err) => unhandled.push(err));

console.time('total');

/*******************************************
 * 用例 1：嵌套数组扁平化（纯同步，零微任务开销）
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
 * 用例 2：50 万层链表求和（尾递归 O(1) 空间，同步/异步无缝切换）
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
 * 用例 3：普通递归与 maxDepth 限制（含 runWith）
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
 * 用例 4：100 万层互递归（return call 不受 maxDepth 限制）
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

await delay(20); // 给 unhandledRejection 事件留出触发时机
assert(unhandled.length === 0, `存在未处理的 rejection: ${unhandled.map((e) => e?.message)}`);

console.timeEnd('total');
console.log('\n全部用例执行通过！');

