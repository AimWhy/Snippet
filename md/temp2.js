/**
 * 基于 Generator / AsyncGenerator 的 Trampoline + 意图中断（Effect）执行器。
 *
 * 生成器内可用的写法：
 * - yield call(fn, ...args) / yield self(...args) / yield gen()   普通调用：压入新栈帧
 * - return call(fn, ...args) / return self(...) / return gen()    尾调用：替换栈顶，O(1) 栈空间
 * - yield Effect.of(type, payload) / yield Effect.all([...])      意图中断：交由 options.handlers 解释执行
 * - yield <thenable>                                              等待异步结果
 * - yield <其他值>                                                 原样作为 yield 表达式的值回传
 *
 * 返回值：全程同步时直接返回结果；一旦出现 thenable、异步 handler 或 AsyncGenerator，则返回 Promise。
 *
 * 错误与取消约定：
 * - 业务错误（handler 抛错 / Promise 拒绝）：注入当前帧，可被 try/catch/finally 捕获。
 * - 致命错误（maxDepth 溢出、InterpreterError / HandlerNotFoundError）：先清理整条调用栈再直接抛出，不进业务 catch。
 * - AbortSignal 取消：
 *   · 入口启动前已取消：直接抛出 signal.reason，不进入任何 try/finally。
 *   · 运行中取消：将 signal.reason 注入当前栈帧，允许沿途 catch / finally（含异步清理 Effect）完整执行；
 *     清理阶段传入 handler 的 ctx 为 { signal: undefined, isCleaningUp: true }。
 *   · 若取消时栈顶是正阻塞在内部 await 的 AsyncGenerator，则直接弹出并 return 清理该帧，将取消原因抛给外层帧。
 */

// ============================================================================
// 1. 意图原语与错误类型
// ============================================================================

const EFFECT_BRAND = Symbol('Effect');
const ALL_EFFECT = Symbol('Effect.all');

export class InterpreterError extends Error {
    constructor(message) {
        super(message);
        this.name = 'InterpreterError';
    }
}

export class HandlerNotFoundError extends InterpreterError {
    constructor(type) {
        super(`No interpreter handler registered for effect "${String(type)}"`);
        this.name = 'HandlerNotFoundError';
        this.effectType = type;
    }
}

export function isEffect(value) {
    return value !== null && typeof value === 'object' && value[EFFECT_BRAND] === true;
}

export const Effect = {
    of(type, payload) {
        return Object.freeze({ [EFFECT_BRAND]: true, type, payload });
    },
    all(effects) {
        if (!Array.isArray(effects)) {
            throw new InterpreterError('Effect.all() expects an array of Effects');
        }
        return Object.freeze({
            [EFFECT_BRAND]: true,
            type: ALL_EFFECT,
            payload: Object.freeze([...effects]),
        });
    },
};

export function createDryRun(stubHandlers = {}) {
    const trace = [];
    const handlers = new Proxy(stubHandlers, {
        get(target, prop) {
            if (typeof prop === 'symbol') return target[prop];
            return (payload, ctx) => {
                const hasStub = typeof target[prop] === 'function';
                const simulatedResult = hasStub ? target[prop](payload, ctx) : undefined;
                trace.push({ type: prop, payload, simulatedResult, stubbed: hasStub });
                return simulatedResult;
            };
        },
    });
    return { handlers, trace };
}

// ============================================================================
// 2. Trampoline 状态机与工具函数
// ============================================================================

const OP_CALL = 0;   // yield <gen>        压栈
const OP_TAIL = 1;   // return <gen>       替换栈顶（尾调用）
const OP_RETURN = 2; // return <其他值>     弹栈
const OP_AWAIT = 3;  // yield <thenable>   挂起等待
const OP_SEND = 4;   // yield <其他值>      原样回传
const OP_EFFECT = 5; // yield <Effect>     交由 handlers 解释

// 驱动状态
const RUN = 0;        // 可继续同步驱动
const DONE = 1;       // 全部执行完毕，结果在 #result
const WAIT_VALUE = 2; // 等待 yield 的 thenable 或异步 Effect handler 结果（栈顶帧暂停在 yield 处）
const WAIT_STEP = 3;  // 等待 AsyncGenerator 自身 next()/throw() 的 Promise（栈顶帧正执行内部 await）

const NOOP = Function.prototype;
const GeneratorPrototype = Object.getPrototypeOf(function* () { }).prototype;
const AsyncGeneratorPrototype = Object.getPrototypeOf(async function* () { }).prototype;
const isFunction = (v) => typeof v === 'function';
const isAsyncGenerator = (v) => AsyncGeneratorPrototype.isPrototypeOf(v);
const isGenerator = (v) => GeneratorPrototype.isPrototypeOf(v) || isAsyncGenerator(v);
const isThenable = (v) =>
    v !== null && (typeof v === 'object' || isFunction(v)) && isFunction(v.then);

function classify(done, value) {
    if (done) return isGenerator(value) ? OP_TAIL : OP_RETURN;

    if (value === null || (typeof value !== 'object' && !isFunction(value))) return OP_SEND;
    if (isEffect(value)) return OP_EFFECT;
    if (isGenerator(value)) return OP_CALL;
    return isFunction(value.then) ? OP_AWAIT : OP_SEND;
}

/** 递归预校验 Effect 及嵌套 Effect.all，确保缺失 handler 时不产生部分副作用 */
function validateEffect(effect, handlers) {
    if (!isEffect(effect)) {
        throw new InterpreterError('Every item inside Effect.all() must be an Effect');
    }
    if (effect.type === ALL_EFFECT) {
        for (const child of effect.payload) {
            validateEffect(child, handlers);
        }
        return;
    }
    if (!handlers || !isFunction(handlers[effect.type])) {
        throw new HandlerNotFoundError(effect.type);
    }
}

/** 执行已校验的 Effect：全同步时直接返回值/数组，任一分支异步时升级为 Promise */
function invokeEffect(effect, handlers, ctx) {
    if (effect.type === ALL_EFFECT) {
        const list = effect.payload;
        const len = list.length;
        const results = new Array(len);
        let hasAsync = false;

        try {
            for (let i = 0; i < len; i++) {
                const res = invokeEffect(list[i], handlers, ctx);
                if (isThenable(res)) hasAsync = true;
                results[i] = res;
            }
        } catch (err) {
            if (hasAsync) {
                for (let i = 0; i < len; i++) {
                    if (isThenable(results[i])) Promise.resolve(results[i]).catch(NOOP);
                }
            }
            throw err;
        }

        return hasAsync ? Promise.all(results) : results;
    }

    return handlers[effect.type](effect.payload, ctx);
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
        signal.addEventListener('abort', abort, { once: true });
        const remove = () => { signal.removeEventListener('abort', abort); };
        Promise.resolve(pending).then(resolve, reject).finally(remove);
    });
}

// ============================================================================
// 3. Trampoline 核心执行器
// ============================================================================

class Trampoline {
    #frames;
    #maxDepth;
    #signal;
    #handlers;
    #started = false;
    #abortInjected = false;
    #sendOk = true;
    #sendVal = void 0;
    #pending = void 0;
    #result = void 0;
    #isAsyncAtTopMemo = void 0;

    constructor(entry, { maxDepth = 100_000, signal, handlers } = {}) {
        if (maxDepth !== Infinity && (!Number.isInteger(maxDepth) || maxDepth < 1)) {
            throw new RangeError(`maxDepth 必须是大于等于 1 的整数或 Infinity，收到: ${maxDepth}`);
        }
        if (!isGenerator(entry)) {
            throw new TypeError('execute() 预期传入一个 Generator 或 AsyncGenerator 对象。');
        }
        this.#maxDepth = maxDepth;
        this.#signal = signal;
        this.#handlers = handlers;
        this.#frames = [];
        this.#push(entry);
    }

    run() {
        const state = this.#runSync();
        return state === DONE ? this.#result : this.#runAsync(state);
    }

    /* ---------------------------- 栈操作 ---------------------------- */

    #markDirty() {
        this.#isAsyncAtTopMemo = void 0;
    }

    #isAsyncAtTop() {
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
        this.#frames[this.#frames.length - 1] = gen;
    }

    #send(ok, val) {
        this.#sendOk = ok;
        this.#sendVal = val;
    }

    #stepTop() {
        const gen = this.#frames[this.#frames.length - 1];
        const ok = this.#sendOk;
        const val = this.#sendVal;
        this.#sendOk = true;
        this.#sendVal = void 0;
        return ok ? gen.next(val) : gen.throw(val);
    }

    #unwind(err) {
        this.#pop();
        if (this.#frames.length === 0) throw err;
        this.#send(false, err);
    }

    /** 硬清理（用于致命错误或预取消）：吞掉在途 pending 并由内向外关闭所有栈帧 */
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

    /** 优雅取消检查：未启动时直接抛出；已启动时将取消原因注入栈顶进入清理流程 */
    #handleAbortInSync() {
        const signal = this.#signal;
        if (!signal?.aborted || this.#abortInjected) return false;

        if (!this.#started) {
            this.#dispose();
            signal.throwIfAborted();
        }

        const pending = this.#pending;
        this.#pending = void 0;
        if (pending) Promise.resolve(pending).catch(NOOP);

        this.#abortInjected = true;
        this.#send(false, signal.reason);
        return true;
    }

    /** 弹出正在阻塞于内部 await 的 AsyncGenerator，并把取消原因向上传递 */
    #abortBusyAsyncTop(reason) {
        const gen = this.#pop();
        try {
            Promise.resolve(gen.return()).catch(NOOP);
        } catch {
            // 忽略
        }
        if (this.#frames.length === 0) throw reason;
        this.#send(false, reason);
    }

    /* ---------------------------- 驱动 ---------------------------- */

    #consume({ done, value }) {
        let op;
        try {
            op = classify(done, value);
        } catch (err) {
            this.#send(false, err);
            return RUN;
        }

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
                return WAIT_VALUE;
            case OP_EFFECT:
                return this.#handleEffect(value);
            default: // OP_SEND
                this.#send(true, value);
                return RUN;
        }
    }

    #handleEffect(effect) {
        // 1. 预校验：配置错误属于致命错误，清理栈后直接向外抛
        try {
            validateEffect(effect, this.#handlers);
        } catch (err) {
            this.#dispose();
            throw err;
        }

        // 2. 执行 handler：业务抛错注入当前帧，显式抛出的 InterpreterError 视为致命
        const ctx = {
            signal: this.#abortInjected ? undefined : this.#signal,
            isCleaningUp: this.#abortInjected,
        };
        let res;
        try {
            res = invokeEffect(effect, this.#handlers, ctx);
        } catch (err) {
            if (err instanceof InterpreterError) {
                this.#dispose();
                throw err;
            }
            this.#send(false, err);
            return RUN;
        }

        // 3. 根据返回值决定同步回传或挂起等待
        let asyncRes;
        try {
            asyncRes = isThenable(res);
        } catch (err) {
            this.#send(false, err);
            return RUN;
        }

        if (asyncRes) {
            this.#pending = res;
            return WAIT_VALUE;
        }
        this.#send(true, res);
        return RUN;
    }

    #runSync() {
        while (true) {
            this.#handleAbortInSync();

            this.#started = true;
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
                next = WAIT_STEP;
            } else {
                next = this.#consume(res);
            }

            if (next === RUN) continue;
            if (next === DONE) return DONE;

            // 转入等待前若刚好触发取消，立即在同步阶段注入
            if (this.#handleAbortInSync()) {
                if (next === WAIT_STEP) this.#abortBusyAsyncTop(this.#signal.reason);
                continue;
            }
            return next;
        }
    }

    async #runAsync(waitState) {
        while (true) {
            const pending = this.#pending;
            this.#pending = void 0;
            const activeSignal = this.#abortInjected ? undefined : this.#signal;

            let outcome;
            let failed = false;
            try {
                outcome = await makeAbortable(pending, activeSignal);
            } catch (err) {
                if (err instanceof InterpreterError) {
                    this.#dispose();
                    throw err;
                }
                if (!this.#abortInjected && this.#signal?.aborted) {
                    Promise.resolve(pending).catch(NOOP);
                    this.#abortInjected = true;
                    outcome = this.#signal.reason;
                    failed = true;
                } else {
                    outcome = err;
                    failed = true;
                }
            }

            let next = RUN;
            if (waitState === WAIT_VALUE) {
                this.#send(!failed, outcome);
            } else if (failed) {
                if (this.#abortInjected && outcome === this.#signal?.reason) {
                    this.#abortBusyAsyncTop(outcome);
                } else {
                    this.#unwind(outcome);
                }
            } else {
                next = this.#consume(outcome);
            }

            if (next === RUN) next = this.#runSync();
            if (next === DONE) return this.#result;
            waitState = next;
        }
    }
}

export function execute(entry, options = {}) {
    return new Trampoline(entry, options).run();
}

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

