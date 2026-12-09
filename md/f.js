function i(arr, ...args) {
    return arr;
}

function createSerialQueue() {
    let tail = Promise.resolve();
    const map = new WeakMap();
    const isRef = v => typeof v === 'symbol' || Array.isArray(v);

    return (task, name) => {
        const { promise, resolve, reject } = Promise.withResolvers();
        const entry = { resolve, reject };

        // 取消同 key 的上一个
        if (isRef(name) && map.has(name)) {
            map.get(name).reject(new Error('Cancelled'));
        }

        isRef(name) && map.set(name, entry);

        tail = tail.then(() => task()).then(resolve, reject);

        return promise.finally(() => {
            // 仅当 map 里还是自己的记录时才删除
            if (isRef(name) && map.get(name) === entry) {
                map.delete(name);
            }
        });
    };
}

const saveDraft = (value) => new Promise(resolve => setTimeout(() => resolve(value), 1000));
const key = Symbol('a');
const enqueue = createSerialQueue();
enqueue(() => saveDraft(11), key).then(console.log); // 按调用顺序严格串行执行，互不竞态
enqueue(() => saveDraft(22), key).then(console.log);

enqueue(() => saveDraft(33), i`key`).then(console.log);


/**********************************************************************/

class Fallback {
    static of(fn) { return new Fallback([fn]); }

    #steps;
    constructor(steps) { this.#steps = steps; }

    async #unwrap() {
        const errors = [];
        for (const step of this.#steps) {
            try {
                const val = await step();
                if (val != null) return val; // 命中非空值即短路返回
                errors.push(new Error('Empty result'));
            } catch (err) {
                errors.push(err);
            }
        }
        throw new AggregateError(errors, 'All fallback providers failed');
    }

    orElse(fn) { return new Fallback([...this.#steps, fn]); }

    unwrapOr(defaultValue) {
        return this.#unwrap().catch(() => defaultValue);
    }

    // 实现 Thenable，支持直接 await 链本身（全失败时抛出 AggregateError）
    then(onFulfilled, onRejected) {
        return this.#unwrap().then(onFulfilled, onRejected);
    }
}

const fromMemory = (key) => Fallback.of(() => memoryCache.get(key));

// 1. 带默认兜底（永不抛错）
const config = await fromMemory('cfg')
    .orElse(() => fromIndexedDB('cfg'))
    .orElse(() => fetchPrimaryAPI('/cfg', { timeout: 1500 }))
    .orElse(() => fetchFallbackCDN('/cfg.json'))
    .unwrapOr(DEFAULT_CONFIG);

// 2. 不给默认值，直接 await：全部失败时抛出 AggregateError，可排查每一级失败原因
const strictConfig = await fromMemory('cfg')
    .orElse(() => fetchPrimaryAPI('/cfg'));


