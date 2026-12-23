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
 * - Generator 子帧 return 的 Promise 不会被自动等待（只会作为普通值交给调用者），需要等待请写 `return yield p`。
 *   AsyncGenerator 内部请直接用 await，语言本身会等待 yield / return 的 Promise。
 * - 超过 maxDepth 的 RangeError 视为致命错误：先清理整条调用栈再抛出，不会注入到任何生成器的 try/catch 中。
 *   尾调用替换栈帧，不增加深度，因此不受 maxDepth 限制。
 * - 传入 signal 时，取消会清理整条调用栈（触发各帧 finally），并抛出 signal.reason：
 *   在同步阶段发现取消则同步抛出，在异步等待阶段发现取消则 reject。
 *   清理对每个栈帧只调用一次 gen.return()，因此 finally 块内应保持同步清理、不要 yield。
 * - 无论 execute 以何种方式失败（异常、溢出、取消），调用栈都已被清空。
 */

// 栈帧的一步结果（yield 或 return）有且只有 5 种含义，决定调用栈如何变化
const OP_CALL = 0;   // yield <gen>        压栈：普通调用
const OP_TAIL = 1;   // return <gen>       替换栈顶：尾调用
const OP_RETURN = 2; // return <其他值>     弹栈：把值交给调用者，栈空则整体结束
const OP_AWAIT = 3;  // yield <thenable>   栈不变：挂起，等待结果后作为 yield 的值
const OP_SEND = 4;   // yield <其他值>      栈不变：原样作为 yield 的值回传

// 驱动状态
const RUN = 0;        // 可继续同步驱动
const DONE = 1;       // 整个调用栈已结束，最终结果在 #result
// 等待 #pending。含义由栈顶帧的类型决定：
//   · 栈顶是同步 Generator：#pending 是它 yield 出的 thenable，结果作为 yield 表达式的值（失败则抛回该帧）
//   · 栈顶是 AsyncGenerator：#pending 是它 next()/throw() 返回的 Promise，结果是一步 { done, value }（失败即该帧终止）
// 二者不会混淆：AsyncGenerator 内 yield 的 thenable 已被语言自身等待，执行器收不到，所以异步栈顶不会 yield thenable。
const WAIT = 2;

const NOOP = Function.prototype;
const GeneratorPrototype = Object.getPrototypeOf(function* () { }).prototype;
const AsyncGeneratorPrototype = Object.getPrototypeOf(async function* () { }).prototype;
const isFunction = (v) => typeof v === 'function';
const isAsyncGenerator = (v) => AsyncGeneratorPrototype.isPrototypeOf(v);
const isGenerator = (v) => GeneratorPrototype.isPrototypeOf(v) || isAsyncGenerator(v);

/**
 * 把栈帧的一步结果归类为 OP_*。只读、不改栈；
 * 唯一可能抛错的是读取 yield 值的 .then（getter 抛错），由调用方抛回当前帧。
 */
function classify(done, value) {
    if (done) return isGenerator(value) ? OP_TAIL : OP_RETURN;

    // 原始值走快速路径，只有对象/函数才需要进一步判定
    if (value === null || (typeof value !== 'object' && !isFunction(value))) return OP_SEND;
    if (isGenerator(value)) return OP_CALL;
    return isFunction(value.then) ? OP_AWAIT : OP_SEND;
}

export const call = (fn, ...args) => {
    const gen = fn(...args);
    if (!isGenerator(gen)) {
        throw new TypeError('预期是一个 Generator 或 AsyncGenerator 对象。');
    }
    return gen;
};

function makeAbortable(pending, signal) {
    return !signal ? pending : new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const abort = () => { reject(signal.reason); };
        signal.addEventListener("abort", abort, { once: true });
        const remove = () => { signal.removeEventListener("abort", abort); }
        Promise.resolve(pending).then(resolve, reject).finally(remove);
    });
}

class Trampoline {
    #frames;                 // 调用栈：栈顶是当前执行的生成器
    #maxDepth;
    #signal;
    #sendOk = true;          // 栈顶下次恢复：true → next(val)，false → throw(val)
    #sendVal = void 0;
    #pending = void 0;    // WAIT 时待等待的对象（含义见 WAIT 的注释）
    #result = void 0;     // DONE 时的最终结果
    #isAsyncAtTopMemo = void 0;

    constructor(entry, { maxDepth = 100_000, signal } = {}) {
        if (maxDepth !== Infinity && (!Number.isInteger(maxDepth) || maxDepth < 1)) {
            throw new RangeError(`maxDepth 必须是大于等于 1 的整数或 Infinity，收到: ${maxDepth}`);
        }
        if (!isGenerator(entry)) {
            throw new TypeError('execute() 预期传入一个 Generator 或 AsyncGenerator 对象。');
        }
        this.#maxDepth = maxDepth;
        this.#signal = signal;
        this.#frames = [];
        this.#push(entry);
    }

    /** 同步驱动；需要异步等待时交给 #runAsync，返回 Promise */
    run() {
        return this.#runSync() === DONE ? this.#result : this.#runAsync();
    }

    /* ---------------------------- 栈操作 ---------------------------- */
    #markDirty() {
        this.#isAsyncAtTopMemo = void 0;
    }

    #isAsyncAtTop() { // 这里避免了水平验证，垂直验证暂未引入缓存「待定，目前感觉没必要」
        if (this.#isAsyncAtTopMemo === void 0) {
            const last = this.#frames[this.#frames.length - 1];
            this.#isAsyncAtTopMemo = isAsyncGenerator(last);
        }
        return this.#isAsyncAtTopMemo;
    }

    #pop() {
        this.#markDirty();
        return this.#frames.pop();
    }

    #push(gen) {
        if (this.#frames.length >= this.#maxDepth) {
            this.#dispose();
            throw new RangeError(`Maximum call stack size exceeded (${this.#maxDepth})`);
        }
        this.#markDirty();
        this.#frames.push(gen);
    }

    #replaceTop(gen) {
        this.#markDirty();
        const top = this.#frames.length - 1;
        this.#frames[top] = gen;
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
        this.#sendVal = void 0;
        return ok ? gen.next(val) : gen.throw(val);
    }

    /** 栈顶生成器因未捕获异常终止：弹出它，把异常交给调用者；没有调用者则继续向外抛 */
    #unwind(err) {
        this.#pop();
        if (this.#frames.length === 0) throw err;
        this.#send(false, err);
    }

    /** 放弃执行：吞掉未消费的 #pending 的后续拒绝，再由内向外关闭所有栈帧（触发各自的 finally） */
    #dispose() {
        const pending = this.#pending;
        this.#pending = void 0;
        this.#sendVal = void 0;
        if (pending) Promise.resolve(pending).catch(NOOP);

        while (this.#frames.length > 0) {
            const isAsync = this.#isAsyncAtTop();
            const gen = this.#pop();
            try {
                const res = gen.return();
                if (isAsync) Promise.resolve(res).catch(NOOP);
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
     * 处理栈顶生成器的一步结果 { done, value }：先归类（classify），再按 OP_* 修改调用栈。返回：
     * - RUN        → 已更新栈状态，可继续驱动
     * - WAIT        → yield 了 thenable，已存入 #pending
     * - DONE       → 调用栈清空，最终结果在 #result
     */
    #consume({ done, value }) {
        let op;
        try {
            op = classify(done, value);
        } catch (err) {
            this.#send(false, err); // 读取 then 抛错，与 await 语义一致：抛回当前帧
            return RUN;
        }

        // 注意：栈操作在 try 之外，push 的 maxDepth 溢出不会被上面的 catch 误吞
        switch (op) {
            case OP_CALL:
                this.#push(value);
                return RUN;
            case OP_TAIL:
                this.#replaceTop(value);
                return RUN;
            case OP_RETURN:
                this.#pop();
                if (this.#frames.length === 0) {
                    this.#result = value;
                    return DONE;
                }
                this.#send(true, value);
                return RUN;
            case OP_AWAIT:
                this.#pending = value;
                return WAIT;
            default: // OP_SEND
                this.#send(true, value);
                return RUN;
        }
    }

    /**
     * 同步驱动直到：
     * - DONE → 全部执行完毕
     * - WAIT → 遇到 thenable，或栈顶是 AsyncGenerator（step 返回 Promise）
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
            if (this.#isAsyncAtTop()) {
                this.#pending = res;
                next = WAIT;
            } else {
                next = this.#consume(res);
            }

            if (next === RUN) continue;
            if (next !== DONE) this.#throwIfAborted();
            return next;
        }
    }

    /** 异步驱动：等待 #pending，按栈顶帧类型把结果写回栈，再回到同步驱动，循环直到结束 */
    async #runAsync() {
        while (true) {
            const pending = this.#pending;
            this.#pending = void 0;

            let outcome;
            let failed = false;
            try {
                outcome = await makeAbortable(pending, this.#signal);
            } catch (err) {
                this.#throwIfAborted(); // 若由取消引起，优先抛出取消原因
                outcome = err;
                failed = true;
            }

            // 注意：#consume 抛出的错误（如 maxDepth 溢出）不在 try 内，不会被误吞或二次 unwind
            let next = RUN;
            if (!this.#isAsyncAtTop()) {
                this.#send(!failed, outcome);   // 同步栈顶：成功 → 作为 yield 结果；失败 → 抛入该帧
            } else if (failed) {
                this.#unwind(outcome);          // 异步栈顶：AsyncGenerator 未捕获异常而终止
            } else {
                next = this.#consume(outcome);  // 异步栈顶：outcome 是 { done, value }
            }

            if (next === RUN) next = this.#runSync();
            if (next === DONE) return this.#result;
        }
    }
}

export function execute(entry, options = {}) {
    return new Trampoline(entry, options).run();
}

// 用法：const [a, b] = yield all([fetchA(), fetchB()], { signal });
export const all = (gens, options) => Promise.all(gens.map((g) => execute(g, options)));

export function recursive(impl, defaultOpt) {
    if (!isFunction(impl)) {
        throw new TypeError(`recursive() 预期传入一个函数，收到: ${typeof impl}`);
    }
    const self = (...args) => call(impl, self, ...args);
    self.run = (...args) => execute(self(...args), defaultOpt);
    self.runWith = (runOpt, ...args) => execute(self(...args), { ...defaultOpt, ...runOpt });
    return self;
}



/* import { perform, call, all, withHandlers, execute, recursive } from './trampoline.mjs'; */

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
    handlers: { short(_, ctl) { leakedCtl = ctl; return 'done'; } },
});
assert(shortOut === 'done' && caught(() => leakedCtl.resume(1))?.message === 'Continuation already settled', '12.9 短路后应封口 ctl');
console.log('12.7-12.9 扩展边界校验通过');

// 所有用例结束后统一检查未处理的 rejection
await delay(20);
assert(unhandled.length === 0, `存在未处理的 rejection: ${unhandled.map((e) => e?.message)}`);

console.timeEnd('total');
console.log('\n全部用例执行通过！');

