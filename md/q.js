export function beginTransaction(parent) {
    const undos = [];
    let done = false;

    const commit = () => {
        if (done) return;
        done = true;
        // 若存在父事务，提交时将补偿链上移给父事务托管（天然实现嵌套 Savepoint）
        if (parent) {
            undos.forEach((fn) => parent.undo(fn));
        }
        undos.length = 0;
    };

    const rollbackSync = () => {
        if (done) return;
        done = true;
        const errors = [];
        while (undos.length) {
            try {
                undos.pop()();
            } catch (e) {
                errors.push(e);
            }
        }
        if (errors.length) {
            throw new AggregateError(errors, 'Rollback failed');
        }
    };

    const rollback = async () => {
        if (done) return;
        done = true;
        const errors = [];
        while (undos.length) {
            try {
                await undos.pop()();
            } catch (e) {
                errors.push(e);
            }
        }
        if (errors.length) {
            throw new AggregateError(errors, 'Rollback failed');
        }
    };

    return {
        undo(fn) {
            if (done) {
                throw new Error('Transaction already settled');
            }
            undos.push(fn);
        },
        commit,
        rollback,
        [Symbol.dispose]: rollbackSync,      // 配合 using（同步回滚）
        [Symbol.asyncDispose]: rollback,     // 配合 await using（异步回滚）
    };
}


const store = { balance: 100 };

async function pay(amount) {
    await using tx = beginTransaction();

    store.balance -= amount;
    tx.undo(() => { store.balance += amount; });

    if (store.balance < 0) return false; // 提前 return，未 commit -> 自动回滚！

    await chargeRemoteAPI(amount);       // 若这里抛错 -> 自动回滚！

    tx.commit();                         // 只有走到这里才真正生效
    return true;
}


const store = { balance: 100, coupons: [] };

await using tx = beginTransaction();
store.balance -= 30;
tx.undo(() => { store.balance += 30; });

// 子事务：独立作用域，失败只回滚自己；成功则把 undo 合并进外层 tx
try {
    await using sub = beginTransaction(tx);
    store.coupons.push('VIP');
    sub.undo(() => { store.coupons.pop(); });

    throw new Error('优惠券发放失败');
    sub.commit();
} catch {
    // sub 离开 try 块时已自动回滚，store.coupons 恢复为空
}

tx.commit(); // 外层正常提交，最终 { balance: 70, coupons: [] }


