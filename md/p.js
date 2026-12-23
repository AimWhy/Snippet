export class Transaction {
    #checkpoints = []; // 嵌套事务检查点栈: { undoIndex, commitIndex }
    #undoStack = [];   // 补偿/回滚操作栈 (LIFO)
    #commitStack = []; // 提交后钩子队列 (FIFO)
    #busy = false;     // 防止 commit / rollback 过程中重入

    /** 当前事务嵌套深度（0 表示未开启） */
    get depth() {
        return this.#checkpoints.length;
    }

    /** 是否处于活跃事务中 */
    get isActive() {
        return this.#checkpoints.length > 0;
    }

    #assertActive(action) {
        if (this.#busy) throw new Error(`Cannot ${action} while transaction is settling.`);
        if (!this.isActive) throw new Error(`Cannot ${action}: no active transaction.`);
    }

    /**
     * 开启事务（如果在活跃事务内再次调用，则自动创建一个嵌套 Savepoint）
     */
    async beginTransaction() {
        if (this.#busy) throw new Error('Cannot beginTransaction while transaction is settling.');
        this.#checkpoints.push({
            undoIndex: this.#undoStack.length,
            commitIndex: this.#commitStack.length,
        });
        return this.depth;
    }

    /**
     * 注册一个回滚补偿函数（用于手动接入任意状态或外部资源）
     */
    registerUndo(undoFn) {
        this.#assertActive('registerUndo');
        if (typeof undoFn !== 'function') throw new TypeError('undoFn must be a function.');
        this.#undoStack.push(undoFn);
    }

    /**
     * 注册提交成功后的回调（仅在最外层事务真正提交时按 FIFO 执行）
     */
    onCommit(hookFn) {
        this.#assertActive('onCommit');
        if (typeof hookFn !== 'function') throw new TypeError('hookFn must be a function.');
        this.#commitStack.push(hookFn);
    }

    /**
     * 原子执行一对“正向操作 + 逆向补偿”
     * 正向操作成功后再压入补偿函数，并把正向结果透传给补偿函数
     */
    async execute(doFn, undoFn) {
        this.#assertActive('execute');
        const result = await doFn();
        if (undoFn) {
            this.#undoStack.push(() => undoFn(result));
        }
        return result;
    }

    /**
     * 提交当前层级事务
     * - 嵌套事务：合并进父事务，不触发 onCommit，保留回滚能力给父级
     * - 最外层事务：清空补偿栈，依次执行 onCommit 钩子
     */
    async commit() {
        this.#assertActive('commit');
        this.#busy = true;
        try {
            this.#checkpoints.pop();

            // 仍处于外层事务包裹中，直接合并，等待最外层决定最终命运
            if (this.#checkpoints.length > 0) return;

            // 最外层提交：丢弃所有补偿记录，提取并清空提交钩子
            this.#undoStack.length = 0;
            const hooks = this.#commitStack.splice(0);

            const errors = [];
            for (const hook of hooks) {
                try {
                    await hook();
                } catch (err) {
                    errors.push(err);
                }
            }
            if (errors.length > 0) {
                throw new AggregateError(errors, 'Transaction committed, but onCommit hooks failed.');
            }
        } finally {
            this.#busy = false;
        }
    }

    /**
     * 回滚当前层级事务（按 LIFO 逆序执行补偿，并丢弃本层注册的 onCommit 钩子）
     */
    async rollback() {
        this.#assertActive('rollback');
        this.#busy = true;
        try {
            const { undoIndex, commitIndex } = this.#checkpoints.pop();

            // 丢弃本层及内层产生的待提交钩子
            this.#commitStack.length = commitIndex;

            // 按后进先出（LIFO）逆序执行补偿，单个失败不阻断其余回滚
            const errors = [];
            while (this.#undoStack.length > undoIndex) {
                const undo = this.#undoStack.pop();
                try {
                    await undo();
                } catch (err) {
                    errors.push(err);
                }
            }

            if (errors.length > 0) {
                throw new AggregateError(errors, `Rollback failed with ${errors.length} error(s).`);
            }
        } finally {
            this.#busy = false;
        }
    }

    /**
     * 托管式执行（自动 beginTransaction -> commit / 异常自动 rollback）
     */
    async run(fn) {
        await this.beginTransaction();
        let result;
        try {
            result = await fn(this);
        } catch (err) {
            try {
                await this.rollback();
            } catch (rollbackErr) {
                throw new AggregateError([err, rollbackErr], 'Transaction and rollback both failed.');
            }
            throw err;
        }
        await this.commit();
        return result;
    }
}

const store = { balance: 100, coupons: [] };
const tx = new Transaction();

await tx.beginTransaction();
try {
    // 步骤 1：扣减余额（正向 + 补偿成对注册）
    await tx.execute(
        () => { store.balance -= 30; },
        () => { store.balance += 30; }
    );

    // 注册提交后的副作用（比如发通知、写审计日志）
    tx.onCommit(() => console.log('[Event] 订单支付完成，当前余额:', store.balance));

    // 步骤 2：嵌套子事务（Savepoint）
    await tx.beginTransaction();
    try {
        await tx.execute(
            () => { store.coupons.push('VIP-10'); },
            () => { store.coupons.pop(); }
        );
        throw new Error('优惠券风控拦截');
    } catch (subErr) {
        // 仅回滚子事务：撤销 coupons.push，保留外层的 balance 扣减
        await tx.rollback();
        console.warn('子事务已回滚:', subErr.message);
    }

    // 外层提交：触发 onCommit
    await tx.commit();
} catch (err) {
    await tx.rollback();
}

console.log(store); // { balance: 70, coupons: [] }




function snapshotUndo(tx, container, key) {
    const prev = structuredClone(container[key]);
    tx.registerUndo(() => { container[key] = prev; });
}

const app = { state: { count: 1, items: ['a'] } };
const tx2 = new Transaction();

try {
    await tx2.run(async (t) => {
        snapshotUndo(t, app, 'state');

        app.state.count = 99;
        app.state.items.push('b');

        throw new Error('校验失败，触发自动回滚');
    });
} catch (err) {
    console.log('捕获异常:', err.message);
}

console.log(app.state); // { count: 1, items: ['a'] } —— 完好无损

