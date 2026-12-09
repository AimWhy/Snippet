function i(arr, ...args) {
    return arr;
}

function createSerialQueue() {
    let tail = Promise.resolve();
    const map = new WeakMap();
    const isRef = v => typeof v === 'symbol' || Array.isArray(v);

    return (task, name) => {
        isRef(name) && map.get(name)?.reject(new Error('Cancelled'));

        const { promise, resolve, reject } = Promise.withResolvers();

        isRef(name) && map.set(name, { resolve, reject });

        tail = tail.then(() => task()).then(resolve, reject);
        return promise;
    };
}

const key = Symbol('a');
const enqueue = createSerialQueue();
enqueue(() => saveDraft(v1), key); // 按调用顺序严格串行执行，互不竞态
enqueue(() => saveDraft(v2), key);

enqueue(() => saveDraft(v3), i`key`);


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


