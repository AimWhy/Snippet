export class Hub {
    #queue = new Map();      // key -> data，Map 保持插入顺序，同 key 覆盖但位置不变
    #waiters = [];           // 挂起的等待者，先来先服务
    #scheduled = false;
    #closed = false;

    // 事件完成：放进就绪队列。给 key 则合并，不给则每条独立
    push(data, key = Symbol()) {
        if (this.#closed) return;

        this.#queue.set(key, data);

        if (this.#scheduled) return;

        this.#scheduled = true;
        queueMicrotask(() => {           // 等本 tick 的 push 都到齐再唤醒，天然合批
            this.#scheduled = false;
            while (this.#waiters.length && this.#queue.size) {
                const w = this.#waiters.shift();
                clearTimeout(w.timer);
                w.resolve(this.#take(w.max));
            }
        });
    }

    // 取一批就绪事件。timeout: -1 一直等，0 不等，>0 毫秒
    wait(max = Infinity, timeout = -1) {
        if (this.#queue.size || timeout === 0 || this.#closed)
            return Promise.resolve(this.#take(max));

        return new Promise(resolve => {
            const w = { max, resolve, timer: 0 };
            if (timeout > 0)
                w.timer = setTimeout(() => {
                    this.#waiters.splice(this.#waiters.indexOf(w), 1);
                    resolve([]);
                }, timeout);
            this.#waiters.push(w);
        });
    }

    // for await (const batch of hub) { ... }
    async *[Symbol.asyncIterator]() {
        while (!this.#closed) {
            const batch = await this.wait();
            if (batch.length) yield batch;
        }
    }

    close() {
        this.#closed = true;
        this.#queue.clear();
        for (const w of this.#waiters.splice(0)) {
            clearTimeout(w.timer); w.resolve([]);
        }
    }

    #take(max) {
        const out = [];
        for (const [k, v] of this.#queue) {
            if (out.length >= max) break;
            this.#queue.delete(k);
            out.push(v);
        }
        return out;
    }

    // ---------- 数据源适配：把各种"会完成的东西"接进来 ----------
    on(target, type, key) {                       // DOM 事件 / EventTarget / Worker / SW
        const fn = e => this.push(e, key);
        target.addEventListener(type, fn);
        return () => target.removeEventListener(type, fn);   // 返回取消函数
    }
    promise(p, key) {                             // Promise
        p.then(
            value => this.push({ ok: true, value }, key),
            error => this.push({ ok: false, error }, key)
        );
    }
}

