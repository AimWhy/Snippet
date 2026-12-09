const i = (arr, ...args) => arr;

function createSerialQueue(lanes = 1) {
    const map = new WeakMap();
    const isRef = v => typeof v === 'symbol' || Array.isArray(v);
    const tails = Array.from({ length: lanes }, (_, i) => Promise.resolve(i));
    let picker = Promise.resolve();

    return (task, name) => {
        const { promise, resolve, reject } = Promise.withResolvers();

        const entry = {
            cancelled: false,
            cancel() {
                this.cancelled = true;
                reject(new Error('Cancelled'));
            },
        };

        if (isRef(name)) {
            map.get(name)?.cancel();
            map.set(name, entry);
        }

        picker = picker.then(async () => {
            if (entry.cancelled) return;

            const i = await Promise.race(tails);

            // tails[i] 此刻必然已 settled，直接同步启动任务
            tails[i] = (async (index) => {
                try { resolve(await task()); }
                catch (e) { reject(e); }   // 吞掉异常，tail 永不 reject
                return index;
            })(i);
        });

        return promise.finally(() => { // 只清理属于自己的记录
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


