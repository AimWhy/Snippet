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

export function isThenable(value) {
    return (
        value !== null &&
        (typeof value === 'object' || typeof value === 'function') &&
        typeof value.then === 'function'
    );
}

/**
 * 创建意图对象：Effect.of('db.get', { id: 1 })
 * 并行意图组合：Effect.all([e1, e2])
 */
export const Effect = {
    of(type, payload) {
        return Object.freeze({ [EFFECT_BRAND]: true, type, payload });
    },
    all(effects) {
        return Object.freeze({ [EFFECT_BRAND]: true, type: ALL_EFFECT, payload: effects });
    },
};

// ============================================================================
// 2. 异步解释器（生产环境：支持并行 Effect.all、AbortSignal 与 finally 清理）
// ============================================================================

async function resolveEffectAsync(effect, handlers, ctx) {
    if (effect.type === ALL_EFFECT) {
        return Promise.all(
            effect.payload.map((child) => {
                if (!isEffect(child)) {
                    throw new InterpreterError('Every item inside Effect.all() must be an Effect');
                }
                return resolveEffectAsync(child, handlers, ctx);
            })
        );
    }

    const handler = handlers[effect.type];
    if (typeof handler !== 'function') {
        throw new HandlerNotFoundError(effect.type);
    }

    return await handler(effect.payload, ctx);
}

export async function runAsync(workflow, handlers, { signal } = {}) {
    signal?.throwIfAborted();

    const gen = typeof workflow === 'function' ? workflow() : workflow;
    let step = gen.next();
    let abortInjected = false;

    while (!step.done) {
        // 若在两步之间发生取消，将取消原因注入 Generator，使其自然进入 catch / finally 清理
        if (signal?.aborted && !abortInjected) {
            abortInjected = true;
            step = gen.throw(signal.reason);
            continue;
        }

        const effect = step.value;
        if (!isEffect(effect)) {
            throw new InterpreterError(`Yielded value is not an Effect: ${String(effect)}`);
        }

        let outcome;
        let failed = false;

        try {
            // 若已处于取消后的 finally 清理阶段，不再透传已终止的 signal，确保释放锁/回滚能跑完
            outcome = await resolveEffectAsync(effect, handlers, {
                signal: abortInjected ? undefined : signal,
                isCleaningUp: abortInjected,
            });
        } catch (err) {
            // 解释器配置错误直接向外抛，绝不能被业务代码里的 try/catch 吞掉
            if (err instanceof InterpreterError) throw err;
            if (signal?.aborted && err === signal.reason) {
                abortInjected = true;
            }
            outcome = err;
            failed = true;
        }

        step = failed ? gen.throw(outcome) : gen.next(outcome);
    }

    return step.value;
}

// ============================================================================
// 3. 纯同步解释器（单元测试：零 async/await、确定性瞬时执行）
// ============================================================================

function resolveEffectSync(effect, handlers) {
    if (effect.type === ALL_EFFECT) {
        // 预先校验全部子意图，避免部分执行后才发现缺失 handler
        for (const child of effect.payload) {
            if (!isEffect(child)) {
                throw new InterpreterError('Every item inside Effect.all() must be an Effect');
            }
            if (child.type !== ALL_EFFECT && typeof handlers[child.type] !== 'function') {
                throw new HandlerNotFoundError(child.type);
            }
        }
        return effect.payload.map((child) => resolveEffectSync(child, handlers));
    }

    const handler = handlers[effect.type];
    if (typeof handler !== 'function') {
        throw new HandlerNotFoundError(effect.type);
    }

    const result = handler(effect.payload);
    if (isThenable(result)) {
        throw new InterpreterError(
            `runSync received a Promise/Thenable from handler "${String(effect.type)}". Use runAsync instead.`
        );
    }
    return result;
}

export function runSync(workflow, handlers) {
    const gen = typeof workflow === 'function' ? workflow() : workflow;
    let step = gen.next();

    while (!step.done) {
        const effect = step.value;
        if (!isEffect(effect)) {
            throw new InterpreterError(`Yielded value is not an Effect: ${String(effect)}`);
        }

        let outcome;
        let failed = false;

        try {
            outcome = resolveEffectSync(effect, handlers);
        } catch (err) {
            if (err instanceof InterpreterError) throw err;
            outcome = err;
            failed = true;
        }

        step = failed ? gen.throw(outcome) : gen.next(outcome);
    }

    return step.value;
}

// ============================================================================
// 4. Dry-Run / 审计解释器（拦截并记录整条意图链，不执行真实副作用）
// ============================================================================

export function createDryRun(stubHandlers = {}) {
    const trace = [];

    const handlers = new Proxy(stubHandlers, {
        get(target, prop) {
            if (typeof prop === 'symbol') return target[prop];
            return (payload) => {
                const hasStub = typeof target[prop] === 'function';
                const simulatedResult = hasStub ? target[prop](payload) : undefined;
                trace.push({ type: prop, payload, simulatedResult, stubbed: hasStub });
                return simulatedResult;
            };
        },
    });

    return { handlers, trace };
}


/*********************************************************************/
/**  实战演示：同一份业务代码，三种解释方式  **/

// 业务意图字典
const Ops = {
    acquireLock: (key) => Effect.of('lock.acquire', { key }),
    releaseLock: (token) => Effect.of('lock.release', { token }),
    getOrder: (id) => Effect.of('db.getOrder', { id }),
    getUser: (id) => Effect.of('db.getUser', { id }),
    charge: (userId, amount) => Effect.of('payment.charge', { userId, amount }),
    markPaid: (orderId, txId) => Effect.of('db.markPaid', { orderId, txId }),
    log: (msg, meta) => Effect.of('log.info', { msg, meta }),
};

// 纯业务流程：支持原生 try / catch / finally 与 yield* 子流程组合
function* checkoutFlow(orderId) {
    const lockToken = yield Ops.acquireLock(`order:${orderId}`);

    try {
        // 并发读取订单与用户信息
        const [order, user] = yield Effect.all([
            Ops.getOrder(orderId),
            Ops.getUser('u_42'),
        ]);

        if (order.status === 'PAID') return { skipped: true };

        const receipt = yield Ops.charge(user.id, order.amount);
        yield Ops.markPaid(order.id, receipt.txId);
        yield Ops.log('checkout_success', { orderId, txId: receipt.txId });

        return { skipped: false, txId: receipt.txId };
    } catch (err) {
        yield Ops.log('checkout_failed', { orderId, reason: err.message });
        throw err;
    } finally {
        // 无论是正常结束、业务抛错还是外部 AbortSignal 取消，锁一定会被释放
        yield Ops.releaseLock(lockToken);
    }
}



// 1. 生产环境（runAsync 挂载真实 IO）

const prodHandlers = {
    'lock.acquire': ({ key }, { signal }) => redis.lock(key, { signal }),
    'lock.release': ({ token }) => redis.unlock(token), // 清理阶段自动忽略旧 signal
    'db.getOrder': ({ id }, { signal }) => db.orders.findById(id, { signal }),
    'db.getUser': ({ id }, { signal }) => db.users.findById(id, { signal }),
    'payment.charge': ({ userId, amount }, { signal }) => stripe.charge(userId, amount, { signal }),
    'db.markPaid': ({ orderId, txId }) => db.orders.markPaid(orderId, txId),
    'log.info': ({ msg, meta }) => logger.info(msg, meta),
};

const result = await runAsync(checkoutFlow('ord_99'), prodHandlers, {
    signal: AbortSignal.timeout(5000),
});



// 2. 纯同步单元测试（runSync：无需 vi.mock、无需 async、精准验证异常回滚）

const released = [];
const logs = [];

// 测试：扣款失败时，是否记录失败日志并释放了锁
try {
    runSync(checkoutFlow('ord_99'), {
        'lock.acquire': () => 'tok_1',
        'lock.release': ({ token }) => released.push(token),
        'db.getOrder': () => ({ id: 'ord_99', status: 'PENDING', amount: 199 }),
        'db.getUser': () => ({ id: 'u_42' }),
        'payment.charge': () => { throw new Error('INSUFFICIENT_FUNDS'); },
        'db.markPaid': () => { throw new Error('Should never be called'); },
        'log.info': (entry) => logs.push(entry),
    });
} catch (err) {
    console.assert(err.message === 'INSUFFICIENT_FUNDS');
}

console.assert(released[0] === 'tok_1');               // 锁已释放
console.assert(logs[0].msg === 'checkout_failed');     // 异常日志已记录



// 3. Dry-Run 演练与审计（只提供读操作桩，自动记录所有写意图）

const dryRun = createDryRun({
    'lock.acquire': () => 'dry_tok',
    'db.getOrder': () => ({ id: 'ord_99', status: 'PENDING', amount: 199 }),
    'db.getUser': () => ({ id: 'u_42' }),
    'payment.charge': () => ({ txId: 'dry_tx_001' }),
});

runSync(checkoutFlow('ord_99'), dryRun.handlers);

// 直接打印出整条流程将要触发的副作用清单（db.markPaid、log.info、lock.release 均未真正执行）
console.table(dryRun.trace);

