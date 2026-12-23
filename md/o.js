/**
 * 创建一个受时间与能力双重约束的执行边界
 * @param {Record<string, Function>} rawCaps - 外部授予的原始能力集合
 * @param {AbortSignal} [parentSignal] - 可选的父级取消信号
 */
export async function runInScope(rawCaps, fn, parentSignal) {
    const controller = new AbortController();
    const { signal } = controller;

    // 1. 级联取消：父级死亡，子级立刻陪葬
    const onParentAbort = () => controller.abort(parentSignal.reason);
    if (parentSignal) {
        if (parentSignal.aborted) {
            controller.abort(parentSignal.reason);
        } else {
            parentSignal.addEventListener('abort', onParentAbort, { once: true });
        }
    }

    const cleanups = [];
    const children = new Set();

    // 2. 能力封装：用 Proxy.revocable 给每个能力绑上“定时炸弹”
    const revocableCaps = {};
    for (const [name, capFn] of Object.entries(rawCaps)) {
        const { proxy, revoke } = Proxy.revocable(capFn, {
            apply(target, thisArg, args) {
                if (signal.aborted) {
                    throw new Error(`Capability "${name}" used after scope aborted.`);
                }
                return Reflect.apply(target, thisArg, args);
            }
        });
        revocableCaps[name] = proxy;
        cleanups.push(revoke); // Scope 退出时自动吊销
    }
    Object.freeze(revocableCaps);

    // 3. 暴露给边界内部的受控上下文
    const scope = Object.freeze({
        signal,
        cap: revocableCaps,

        // 注册资源回收（LIFO）
        defer(cleanupFn) {
            cleanups.push(cleanupFn);
        },

        // 派生子任务：强制绑定当前生命周期，且只允许传入能力子集（权限衰减）
        fork(allowedCapNames, taskFn) {
            const subCaps = {};
            for (const name of allowedCapNames) {
                if (!(name in revocableCaps)) {
                    throw new Error(`Privilege escalation denied: "${name}" not in scope.`);
                }
                subCaps[name] = revocableCaps[name];
            }
            const p = runInScope(subCaps, taskFn, signal).finally(() => children.delete(p));
            children.add(p);
            return p;
        }
    });

    try {
        return await fn(scope);
    } finally {
        // 4. 边界销毁协议：取消 -> 等子任务收尸 -> 逆序清理 & 吊销能力
        if (!signal.aborted) {
            controller.abort(new Error('Scope exited'));
        }
        if (parentSignal) {
            parentSignal.removeEventListener('abort', onParentAbort);
        }

        await Promise.allSettled(children);

        const errors = [];
        while (cleanups.length > 0) {
            try {
                await cleanups.pop()();
            } catch (err) {
                errors.push(err);
            }
        }
        if (errors.length > 0) {
            throw new AggregateError(errors, 'Scope teardown failed');
        }
    }
}

/**
 * 假设我们要写一个“拉取用户数据并上报埋点”的逻辑，同时防止某个子模块偷偷把网络请求能力泄露出去：
*/

let leakedFetch; // 模拟恶意或疏忽导致的闭包泄露
await runInScope(
    // 顶层注入：明确赋予这两个能力，除此之外一无所有
    {
        http: (url, opts) => fetch(url, opts),
        log: (msg) => console.log(`[APP] ${msg}`)
    },
    async (scope) => {
        scope.cap.log('主流程启动');
        scope.defer(() => console.log('[CLEANUP] 释放本地连接'));

        // 派生子任务：只授予 http 能力，剥夺 log 能力
        const task = scope.fork(['http'], async (sub) => {
            leakedFetch = sub.cap.http; // 试图把能力偷渡到外部
            // sub.cap.log('hi') -> undefined，物理上不可调用
            return sub.cap.http('https://api.example.com/data', { signal: sub.signal });
        });

        await task;
    }
);

// 离开 Scope 后，哪怕拿到了泄露的引用，调用也会立刻被引擎拦截：
// TypeError: Cannot perform 'apply' on a proxy that has been revoked
leakedFetch('https://evil.com');

/**
 * ****************************************************************************************
 */

/**
 * 创建一个受因果协议约束的状态机句柄
 * @param {Record<string, Record<string, { to: string, run?: Function }>>} spec - 协议拓扑定义
 * @param {string} initialState - 初始状态名
 * @param {object} initialData - 初始状态数据
 */
export function createProtocol(spec, initialState, initialData = {}) {
    function mint(stateName, data) {
        const transitions = spec[stateName];
        if (!transitions) throw new Error(`Unknown protocol state: "${stateName}"`);

        let consumed = false;
        const target = Object.create(null);

        // 暴露只读的当前状态名与数据快照
        Object.defineProperty(target, '$state', { value: stateName, enumerable: true });
        Object.defineProperty(target, '$data', { value: Object.freeze({ ...data }), enumerable: true });

        const { proxy, revoke } = Proxy.revocable(target, {
            get(t, prop, receiver) {
                return Reflect.get(t, prop, receiver);
            }
        });

        // 只挂载当前状态合法的跃迁方法
        for (const [action, { to, run }] of Object.entries(transitions)) {
            target[action] = (...args) => {
                // 防御纵深：即便调用方提前解构缓存了方法引用，依然拦截重入
                if (consumed) {
                    throw new Error(`Protocol violation: "${action}" called on consumed "${stateName}" handle.`);
                }

                // 1. 跃迁前立刻消费并吊销旧句柄（彻底消灭双击/竞态重入）
                consumed = true;
                revoke();

                // 2. 计算新状态数据，并铸造下一阶段的全新句柄
                const nextData = run ? run(data, ...args) : data;
                return mint(to, nextData);
            };
        }

        Object.freeze(target);
        return proxy;
    }

    return mint(initialState, initialData);
}

const OrderProtocol = {
    Draft: {
        addItem: { to: 'Draft', run: (d, item) => ({ ...d, items: [...d.items, item] }) },
        submit: { to: 'Submitted', run: (d) => ({ ...d, submittedAt: Date.now() }) }
    },
    Submitted: {
        pay: { to: 'Paid', run: (d, txId) => ({ ...d, txId }) },
        cancel: { to: 'Cancelled' }
    },
    Paid: {
        ship: { to: 'Shipped', run: (d, tracking) => ({ ...d, tracking }) }
    },
    Shipped: {},
    Cancelled: {}
};

// 1. 初始处于 Draft 状态
const draft0 = createProtocol(OrderProtocol, 'Draft', { items: [] });
const draft1 = draft0.addItem('Mechanical Keyboard');

// 结构上不可达：Draft 状态下物理上就没有 ship 方法
console.log(draft1.ship); // undefined

// 2. 合法跃迁：Draft -> Submitted
const submitted = draft1.submit();

// 3. 拦截重放/并发竞态：旧句柄 draft1 已被吊销，任何访问或二次提交都会立刻炸裂
// TypeError: Cannot perform 'get' on a proxy that has been revoked
draft1.submit();

// 4. 终态封口：Shipped 没有任何出口，协议自然终结
const paid = submitted.pay('TX_9981');
const shipped = paid.ship('SF_1024');





let activeTracker = null;

/**
 * 拓扑图的源头节点（外部输入边界）
 */
export function source(initialValue) {
    let value = initialValue;
    let version = 0;

    const node = {
        get version() { return version; },
        get() {
            if (activeTracker) activeTracker.set(node, version);
            return value;
        },
        set(nextValue) {
            if (Object.is(value, nextValue)) return;
            value = nextValue;
            version++;
        }
    };
    return node;
}

/**
 * 拓扑图的派生节点（声明式因果边界 + 早停防火墙）
 */
export function computed(fn) {
    let value;
    let version = 0;
    let initialized = false;
    let depVersions = new Map();

    function isStale() {
        if (!initialized) return true;
        const prevTracker = activeTracker;
        activeTracker = null; // 校验阶段暂停收集，防止上游污染外层依赖
        try {
            for (const [dep, seenVersion] of depVersions) {
                dep.get(); // 向上游拉取校验，触发上游的早停或重算
                if (dep.version !== seenVersion) return true;
            }
            return false;
        } finally {
            activeTracker = prevTracker;
        }
    }

    const node = {
        get version() { return version; },
        get() {
            // 1. 只有上游版本号真正变化时，才触发重算
            if (isStale()) {
                const prevTracker = activeTracker;
                const nextDeps = new Map();
                activeTracker = nextDeps;
                let nextValue;
                try {
                    nextValue = fn();
                } finally {
                    activeTracker = prevTracker;
                }

                depVersions = nextDeps;
                // 2. 早停核心：算出的结果没变，就不递增版本号，截断下游波动
                if (!initialized || !Object.is(value, nextValue)) {
                    value = nextValue;
                    version++;
                    initialized = true;
                }
            }

            if (activeTracker) activeTracker.set(node, version);
            return value;
        }
    };
    return node;
}


/*****************************************************************************/

function deepFreeze(obj) {
    if (obj === null || typeof obj !== 'object' || Object.isFrozen(obj)) return obj;
    Object.freeze(obj);
    for (const val of Object.values(obj)) deepFreeze(val);
    return obj;
}

/**
 * 创建一个受不变量包络保护的事务性状态边界
 * @param {object} initialState - 初始状态
 * @param {Record<string, (next: any, prev: any) => boolean>} invariants - 不变量规则表
 */
export function createEnvelope(initialState, invariants) {
    const rules = Object.entries(invariants);

    function assertInvariants(next, prev) {
        const violations = [];
        for (const [name, check] of rules) {
            try {
                if (!check(next, prev)) {
                    violations.push(new Error(`Invariant violated: "${name}"`));
                }
            } catch (err) {
                violations.push(new Error(`Invariant "${name}" threw: ${err.message}`));
            }
        }
        if (violations.length > 0) {
            throw new AggregateError(
                violations,
                `Commit rejected: ${violations.length} invariant(s) broken`
            );
        }
    }

    // 1. 出生即合法：防止构造出“天生残疾”的初始状态
    let state = deepFreeze(structuredClone(initialState));
    assertInvariants(state, state);

    let inTransaction = false;

    return Object.freeze({
        // 只暴露不可变快照，彻底封死旁路修改
        get state() { return state; },

        // 2. 事务性跃迁：草稿隔离 -> 执行意图 -> 全量校验 -> 原子提交/回滚
        transact(intentFn) {
            if (inTransaction) throw new Error('Re-entrant transaction denied.');
            inTransaction = true;
            try {
                const draft = structuredClone(state);
                const returned = intentFn(draft);
                const candidate = returned === undefined ? draft : structuredClone(returned);

                // 提交瞬间统一验收：同时传入新旧状态，支持静态约束与跃迁守恒律
                assertInvariants(candidate, state);

                state = deepFreeze(candidate);
                return state;
            } finally {
                inTransaction = false;
            }
        }
    });
}

const sumBalances = (s) => Object.values(s.accounts).reduce((a, b) => a + b, 0);

const ledger = createEnvelope(
    { accounts: { alice: 100, bob: 50 }, history: [] },
    {
        // 静态不变量：任何账户余额绝不能为负
        nonNegativeBalance: (next) =>
            Object.values(next.accounts).every((bal) => bal >= 0),

        // 跃迁守恒律：无论怎么转，池子里的总钱数前后必须严格相等
        conservationOfMoney: (next, prev) =>
            sumBalances(next) === sumBalances(prev),

        // 单调性不变量：审计日志只允许追加，绝不允许删减或篡改历史
        appendOnlyHistory: (next, prev) =>
            next.history.length >= prev.history.length &&
            prev.history.every((entry, i) => entry === next.history[i])
    }
);

// 1. 合法转账：事务内部先扣款（此时暂时打破守恒律），再入账，提交时整体收敛
ledger.transact((draft) => {
    draft.accounts.alice -= 30;
    draft.accounts.bob += 30;
    draft.history.push('alice -> bob: 30');
});
console.log(ledger.state.accounts); // { alice: 70, bob: 80 }

// 2. 非法操作：超额扣款 + 忘记入账 -> 提交瞬间被包络拦截，聚合报告所有违规项
try {
    ledger.transact((draft) => {
        draft.accounts.alice -= 200; // 既透支，又凭空蒸发了 200
    });
} catch (err) {
    // AggregateError: Commit rejected: 2 invariant(s) broken
    //   - Invariant violated: "nonNegativeBalance"
    //   - Invariant violated: "conservationOfMoney"
    console.error(err.message, err.errors.map((e) => e.message));
}

// 3. 原子回滚验证：状态毫发无损，且物理上禁止绕过包络直接篡改
console.log(ledger.state.accounts); // 依然是 { alice: 70, bob: 80 }
// ledger.state.accounts.alice = 99999; // TypeError: Cannot assign to read only property

