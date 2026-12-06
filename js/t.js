/**
 * 基于 Generator 的 trampoline 执行器。
 *
 * - yield call(fn, ...args) / yield self(...args)         普通调用：压入新栈帧，返回后回到当前栈帧
 * - return tailCall(fn, ...args) / return self.tail(...)  尾调用：当前帧结束后直接替换为新栈帧，空间 O(1)
 * - yield <Promise>                                       等待异步结果（遇到 Promise 才切换为异步）
 * - yield <其他值>                                         原样作为 yield 表达式的结果回传
 *
 * execute() 在全程同步时直接返回结果；一旦出现 Promise，则返回 Promise。
 */

const FRAME_KIND = Symbol('trampoline.frame');
const CALL_KIND = Symbol('trampoline.call');
const TAIL_KIND = Symbol('trampoline.tail');
const PENDING = Symbol('trampoline.pending');

export const call = (fn, ...args) => ({ [FRAME_KIND]: CALL_KIND, fn, args });
export const tailCall = (fn, ...args) => ({ [FRAME_KIND]: TAIL_KIND, fn, args });

export const isCallFrame = (v) => !!v && typeof v === 'object' && v[FRAME_KIND] === CALL_KIND;
export const isTailFrame = (v) => !!v && typeof v === 'object' && v[FRAME_KIND] === TAIL_KIND;

export const isPromiseLike = (v) =>
    !!v && (typeof v === 'object' || typeof v === 'function') && typeof v.then === 'function';

export const isGeneratorObject = (v) =>
    !!v && typeof v === 'object' && v[Symbol.toStringTag] === 'Generator';

export const isAsyncGeneratorObject = (v) =>
    !!v && typeof v === 'object' && v[Symbol.toStringTag] === 'AsyncGenerator';

function toGenerator(entry) {
    let gen = entry;
    if (entry && typeof entry === 'object' && FRAME_KIND in entry) {
        const { fn, args } = entry; // 解构后调用，避免 this 绑定到帧对象
        if (typeof fn !== 'function') {
            throw new TypeError(`预期调用目标是一个函数，收到: ${typeof fn}`);
        }
        gen = fn(...args);
    }

    if (isAsyncGeneratorObject(gen)) {
        throw new TypeError('不支持 AsyncGenerator (async function*)。请直接使用 function* 和 yield promise');
    }
    if (!isGeneratorObject(gen)) {
        throw new TypeError('预期是一个生成器对象，或者是一个会生成该对象的调用/尾部帧。');
    }
    return gen;
}

class CallStack {
    #frames;
    #resumeOk = true;
    #resumeVal = undefined;
    #pending = undefined;

    get depth() { return this.#frames.length; }

    constructor(entry, { maxDepth = 100_000, signal } = {}) {
        if (maxDepth !== Infinity && (!Number.isInteger(maxDepth) || maxDepth < 1)) {
            throw new RangeError(`maxDepth 必须是大于等于 1 的整数或 Infinity，收到: ${maxDepth}`);
        }
        this.signal = signal;
        this.maxDepth = maxDepth;
        this.#frames = [toGenerator(entry)];
    }

    pop() {
        return this.#frames.pop();
    }

    push(gen) {
        if (this.#frames.length >= this.maxDepth) {
            this.cleanup();
            throw new RangeError(`Maximum call stack size exceeded (${this.maxDepth})`);
        }
        this.#frames.push(gen);
    }

    /** 设定栈顶下次恢复时的正常返回值 */
    resolve(value) {
        this.#resumeOk = true;
        this.#resumeVal = value;
    }

    /** 设定栈顶下次恢复时要抛入的异常 */
    reject(error) {
        this.#resumeOk = false;
        this.#resumeVal = error;
    }

    replaceTop(gen) {
        this.#frames[this.#frames.length - 1] = gen;
    }

    setPending(promise) {
        this.#pending = promise;
    }

    takePending() {
        const pending = this.#pending;
        this.#pending = undefined;
        return pending;
    }

    /** 驱动栈顶生成器执行一步，并立即释放暂存值，避免挂起帧持留大对象 */
    step() {
        const gen = this.#frames[this.#frames.length - 1];
        const ok = this.#resumeOk;
        const val = this.#resumeVal;
        this.#resumeOk = true;
        this.#resumeVal = undefined;
        return ok ? gen.next(val) : gen.throw(val);
    }

    /** 栈顶生成器已因异常终止：弹出它，把异常交给调用者；没有调用者则继续向外抛 */
    unwind(err) {
        this.#frames.pop();
        if (this.#frames.length === 0) throw err;
        this.reject(err);
    }

    cleanup() {
        this.#resumeVal = undefined;
        this.#pending = undefined;
        while (this.#frames.length > 0) {
            const gen = this.#frames.pop();
            try {
                gen.return();
            } catch {
                // 忽略，确保外层栈帧也能被清理
            }
        }
    }

    throwIfAborted() {
        if (this.signal?.aborted) {
            this.cleanup();
            this.signal.throwIfAborted();
        }
    }
}

/* ------------------------------------------------------------------ *
 * 单步指令处理
 * ------------------------------------------------------------------ */

/** 处理 yield call(...)：压栈。spawn 失败时，把错误抛回发起调用的那一帧。 */
function pushCall(stack, frame) {
    let gen;
    try {
        gen = toGenerator(frame);
    } catch (err) {
        stack.reject(err);
        return;
    }
    stack.push(gen); // 深度溢出会在这里抛出致命 RangeError
}

/** 处理 return tailCall(...)：旧栈帧已自然结束，直接用新栈帧替换。 */
function replaceTail(stack, frame) {
    let next;
    try {
        next = toGenerator(frame);
    } catch (err) {
        stack.unwind(err); // 旧栈帧已终止，错误交给调用者
        return;
    }
    stack.replaceTop(next);
}

/**
 * 同步驱动调用栈，直到：
 * - 全部执行完毕          → 直接返回最终结果
 * - 遇到需要等待的 Promise → 存入 stack 并返回 PENDING 哨兵
 */
function runSync(stack) {
    while (true) {
        stack.throwIfAborted();

        let result;
        try {
            result = stack.step();
        } catch (err) {
            stack.unwind(err); // 生成器未捕获异常而终止
            continue;
        }

        if (result.done) {
            const val = result.value;
            if (isTailFrame(val)) {
                replaceTail(stack, val);
                continue;
            }

            stack.pop();
            if (stack.depth === 0) {
                return val;
            }

            stack.resolve(val);
            continue;
        }

        const yielded = result.value;

        // 快速路径：原始类型直接回传，跳过后续对象检查
        if (yielded === null || (typeof yielded !== 'object' && typeof yielded !== 'function')) {
            stack.resolve(yielded);
            continue;
        }

        // 先判内部帧标记，避免对 call/tailCall 帧触发 .then 属性查找
        const kind = yielded[FRAME_KIND];
        if (kind === CALL_KIND) {
            pushCall(stack, yielded);
            continue;
        }

        if (kind === TAIL_KIND) {
            stack.reject(new TypeError('tailCall 只能配合 return 使用（return tailCall(...)），请勿 yield'));
            continue;
        }

        // 防御性读取 .then：若自定义 getter 抛错，交回当前帧处理而非中断整个栈
        let isThenable;
        try {
            isThenable = typeof yielded.then === 'function';
        } catch (err) {
            stack.reject(err);
            continue;
        }

        if (isThenable) {
            stack.setPending(yielded);
            return PENDING;
        }

        stack.resolve(yielded); // 普通对象/函数：同步回传
    }
}

/* ------------------------------------------------------------------ *
 * 异步驱动
 * ------------------------------------------------------------------ */

function awaitWithSignal(promise, signal) {
    if (!signal) return promise;

    const settled = Promise.resolve(promise);

    if (signal.aborted) {
        settled.catch(() => { });
        return Promise.reject(signal.reason);
    }

    return new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        const cleanup = () => signal.removeEventListener('abort', onAbort);

        signal.addEventListener('abort', onAbort, { once: true });
        settled.then(
            (val) => { cleanup(); resolve(val); },
            (err) => { cleanup(); reject(err); },
        );
    });
}

async function runAsync(stack) {
    while (true) {
        const pending = stack.takePending();
        try {
            stack.resolve(await awaitWithSignal(pending, stack.signal));
        } catch (err) {
            stack.throwIfAborted(); // 若是被取消，则清理并抛出 signal.reason
            stack.reject(err);
        }

        const out = runSync(stack);
        if (out === PENDING) {
            continue;
        }
        return out;
    }
}

export function execute(entry, options = {}) {
    const { signal } = options;
    if (signal?.aborted) {
        // 预取消时直接短路，避免触发 call/tailCall 的 spawn 副作用
        if (isGeneratorObject(entry)) {
            try { entry.return(); } catch { }
        }
        signal.throwIfAborted();
    }

    const stack = new CallStack(entry, options);
    const out = runSync(stack);
    return out === PENDING ? runAsync(stack) : out;
}

export function recursive(impl) {
    if (typeof impl !== 'function') {
        throw new TypeError(`recursive() 预期传入一个函数，收到: ${typeof impl}`);
    }
    const self = (...args) => call(impl, self, ...args);
    self.tail = (...args) => tailCall(impl, self, ...args);
    self.run = (...args) => execute(self(...args));
    self.runWith = (options, ...args) => execute(self(...args), options);
    return self;
}


/********************************* 用例 *******************************/

function assert(cond, msg) {
    if (!cond) throw new Error(`断言失败: ${msg}`);
}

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
assert(JSON.stringify(flat1) === '[1,2,3,4]', '扁平化结果应为 [1,2,3,4]');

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
    return self.tail(node.next, acc + val);
});

const syncSum = sumTail.run(syncTree);
const asyncSum = await sumTail.run(asyncTree);
console.log('2. sumTail sync:', syncSum);
console.log('2. sumTail async:', asyncSum);
assert(syncSum === 500_000, '同步链表求和应为 500000');
assert(asyncSum === 1_000_000, '异步链表求和应为 1000000');

/*******************************************
 * 用例 3：普通递归与 maxDepth 限制（含 runWith 与 Infinity）
 *******************************************/
const depthCount = recursive(function* (self, node) {
    if (!node) return 0;
    return 1 + (yield self(node.next));
});

function* mainPipeline(tree) {
    const depth = yield depthCount(tree);
    return `Total depth: ${depth}`;
}

// 50 万层非尾递归：支持显式调大 maxDepth 或设为 Infinity
const msg = execute(mainPipeline(syncTree), { maxDepth: 600_000 });
console.log('3. mainPipeline:', msg);
assert(msg === 'Total depth: 500000', '深度统计应为 500000');

// 超出 maxDepth 时清理栈帧并抛出 RangeError
let overflowErr;
try {
    depthCount.runWith({ maxDepth: 1000 }, syncTree);
} catch (err) {
    overflowErr = err;
    console.log('3. 捕获栈溢出:', err.name, err.message);
}
assert(overflowErr instanceof RangeError, '超出 maxDepth 应抛出 RangeError');

// 非法 maxDepth 校验
let invalidDepthErr;
try {
    execute(depthCount(null), { maxDepth: 0 });
} catch (err) {
    invalidDepthErr = err;
    console.log('3. 非法 maxDepth 校验:', err.name, err.message);
}
assert(invalidDepthErr instanceof RangeError, '非法 maxDepth 应抛出 RangeError');

/*******************************************
 * 用例 4：100 万层互递归（return tailCall 不受 maxDepth 限制）
 *******************************************/
function* isEven(n) {
    if (n === 0) return true;
    return tailCall(isOdd, n - 1);
}

function* isOdd(n) {
    if (n === 0) return false;
    return tailCall(isEven, n - 1);
}

const evenRes = execute(isEven(1_000_000), { maxDepth: 1 });
console.log('4. isEven(1_000_000):', evenRes);
assert(evenRes === true, '1000000 应为偶数');

/*******************************************
 * 用例 5：异步分页拉取与错误重试
 *******************************************/
let page3Failures = 0;

function mockFetchPage(page) {
    return new Promise((resolve, reject) => {
        setTimeout(() => {
            if (page === 3 && page3Failures < 2) {
                page3Failures++;
                reject(new Error(`第 ${page} 页网络超时 (第 ${page3Failures} 次)`));
                return;
            }
            resolve({
                items: [`item-${page}-a`, `item-${page}-b`],
                nextPage: page < 5 ? page + 1 : null,
            });
        }, 50);
    });
}

function* fetchAllPages(page, acc = []) {
    try {
        const data = yield mockFetchPage(page);
        const nextAcc = acc.concat(data.items);
        if (!data.nextPage) return nextAcc;
        return tailCall(fetchAllPages, data.nextPage, nextAcc);
    } catch (err) {
        console.warn(`5. 拉取失败 (${err.message})，正在重试第 ${page} 页...`);
        return tailCall(fetchAllPages, page, acc);
    }
}

const allItems = await execute(fetchAllPages(1));
console.log('5. 拉取完成:', allItems);
assert(allItems.length === 10 && page3Failures === 2, '应重试 2 次并拉取全部 10 条数据');

/*******************************************
 * 用例 6：同步/异步透明的业务逻辑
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

const syncFetchUser = () => ({
    name: 'Alice',
    getProfile: () => ({ role: 'Admin' }),
});

const asyncFetchUser = async () => ({
    name: 'Bob',
    getProfile: async () => ({ role: 'Editor' }),
});

const syncName = execute(getUserDisplayName(syncFetchUser, 1));
const asyncName = await execute(getUserDisplayName(asyncFetchUser, 2));
console.log('6. syncName:', syncName);
console.log('6. asyncName:', asyncName);
assert(syncName === 'Alice (Admin)', '同步结果应直接返回字符串');
assert(asyncName === 'Bob (Editor)', '异步结果应解析为 Bob (Editor)');

/*******************************************
 * 用例 7：AbortSignal 异步取消、同步取消与预取消短路
 *******************************************/
// 7.1 异步超时取消
let asyncCleaned = false;
function* longTask() {
    try {
        console.log('7.1 异步任务开始...');
        yield new Promise((resolve) => setTimeout(resolve, 5000));
        return 'done';
    } finally {
        asyncCleaned = true;
        console.log('7.1 异步取消：执行 finally 清理资源');
    }
}

const asyncController = new AbortController();
setTimeout(() => asyncController.abort(new Error('请求超时')), 150);

try {
    await execute(longTask(), { signal: asyncController.signal });
    assert(false, '异步取消不应正常完成');
} catch (err) {
    console.log('7.1 异步链路已中断:', err.message);
    assert(err.message === '请求超时' && asyncCleaned, '应抛出超时原因并触发 finally');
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
        console.log('7.2 同步取消：执行 finally 清理资源');
    }
}

const syncController = new AbortController();
try {
    execute(syncAbortTask(syncController), { signal: syncController.signal });
    assert(false, '同步取消不应正常完成');
} catch (err) {
    console.log('7.2 捕获同步中断:', err.message);
    assert(err.message === '同步阶段主动取消' && syncCleaned, '应抛出同步取消原因并触发 finally');
}

// 7.3 预取消短路（不触发入口帧的 spawn 副作用）
let spawned = false;
const preAborted = new AbortController();
preAborted.abort(new Error('入口前已取消'));

try {
    execute(
        call(() => {
            spawned = true;
            return (function* () { return 'never'; })();
        }),
        { signal: preAborted.signal },
    );
    assert(false, '预取消不应继续执行');
} catch (err) {
    console.log('7.3 预取消短路:', err.message, 'spawned =', spawned);
    assert(err.message === '入口前已取消' && spawned === false, '预取消不应调用入口函数');
}

/*******************************************
 * 用例 8：return tailCall 配合 finally 异步清理与返回值覆盖
 *******************************************/
// 8.1 finally 中执行异步 yield 后，再平滑切换到下一帧
const trace = [];
function* withAsyncFinally(n) {
    try {
        trace.push(`enter-${n}`);
        if (n === 0) return 'ok';
        return tailCall(withAsyncFinally, n - 1);
    } finally {
        yield Promise.resolve();
        trace.push(`cleanup-${n}`);
    }
}

const asyncFinallyRes = await execute(withAsyncFinally(2));
console.log('8.1 finally 异步清理:', asyncFinallyRes, trace);
assert(
    asyncFinallyRes === 'ok' &&
    JSON.stringify(trace) === '["enter-2","cleanup-2","enter-1","cleanup-1","enter-0","cleanup-0"]',
    '每层应先完成异步 finally 清理再进入下一尾调用帧',
);

// 8.2 finally 显式 return 遵循 JS 原生语义，覆盖原 tailCall
function* finallyOverride() {
    try {
        return tailCall(isEven, 10);
    } finally {
        return 'overridden';
    }
}

const overrideRes = execute(finallyOverride());
console.log('8.2 finally 覆盖返回值:', overrideRes);
assert(overrideRes === 'overridden', 'finally 中的 return 应覆盖 tailCall');

/*******************************************
 * 用例 9：误用与异常边界防护
 *******************************************/
// 9.1 误用 yield tailCall：快速报错并允许当前帧捕获
function* misuseYieldTail() {
    try {
        yield tailCall(isEven, 2);
    } catch (err) {
        return `已拦截误用: ${err.message}`;
    }
}

const misuseRes = execute(misuseYieldTail());
console.log('9.1 yield tailCall 拦截:', misuseRes);
assert(misuseRes.startsWith('已拦截误用:'), '误写 yield tailCall 应抛回 TypeError');

// 9.2 传入 AsyncGenerator：明确报错
async function* asyncGen() {
    yield 1;
}
let asyncGenErr;
try {
    execute(asyncGen());
} catch (err) {
    asyncGenErr = err;
    console.log('9.2 AsyncGenerator 拦截:', err.name, err.message);
}
assert(asyncGenErr instanceof TypeError, 'AsyncGenerator 应抛出 TypeError');

// 9.3 恶意 .then getter 抛错：交回当前帧 catch，而非破坏整个调用栈
function* poisonedThenable() {
    const evil = {
        get then() {
            throw new Error('读取 .then 失败');
        },
    };
    try {
        yield evil;
    } catch (err) {
        return `安全捕获: ${err.message}`;
    }
}

const poisonedRes = execute(poisonedThenable());
console.log('9.3 异常 .then getter 防护:', poisonedRes);
assert(poisonedRes === '安全捕获: 读取 .then 失败', 'getter 异常应交回当前生成器捕获');

console.log('\n全部 9 组用例执行通过！');