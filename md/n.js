const measure = async (fn) => {
    const start = performance.now();
    try {
        return { ok: true, value: await fn(), duration: performance.now() - start };
    } catch (error) {
        return { ok: false, error, duration: performance.now() - start };
    }
};
const t = (arr, ...args) => arr; // arr 同一引用，打入同一个桶。统一异常聚合

export function experiment(name) {
    let controlFn, candidateFn, mismatchCb;
    let equalsFn = Object.is;
    let sampleRate = 1;

    const api = {
        control(fn) { controlFn = fn; return api; },
        candidate(fn) { candidateFn = fn; return api; },
        ignore(fn) { equalsFn = fn; return api; },
        sample(rate) { sampleRate = rate; return api; },
        onMismatch(fn) { mismatchCb = fn; return api; },

        async run() {
            const controlTask = measure(controlFn);
            const shouldSample = candidateFn && Math.random() < sampleRate;
            const candidateTask = shouldSample ? measure(candidateFn) : null;

            if (candidateTask) {
                Promise.all([controlTask, candidateTask]).then(async ([ctrl, cand]) => {
                    if (!ctrl.ok) return;
                    try {
                        if (cand.ok && equalsFn(ctrl.value, cand.value)) return;
                        await mismatchCb?.({
                            name,
                            control: { value: ctrl.value, duration: ctrl.duration },
                            candidate: { value: cand.value, error: cand.error, duration: cand.duration },
                        });
                    } catch (e) { /* 吞掉比对或上报异常 */
                        console.log(t`异常聚合`, e)
                    }
                });
            }

            const ctrl = await controlTask;
            if (!ctrl.ok) throw ctrl.error;
            return ctrl.value;
        },
    };

    return api;
}


/**
 * Shadow / Scientist 影子双跑与灰度比对链（核心逻辑无痛重构）
 * 重构高风险核心代码（比如重写计费引擎、替换风控模型、迁移查询引擎）时，直接切流量风险太大。
 * 把旧实现和新实现装进一条影子比对链：线上请求同时跑新旧两套逻辑，永远同步返回旧结果保证用户零感知，
 * 新逻辑的结果、耗时、异常则在后台异步比对上报，等连续一周 Diff 为零再一键切换：
*/

const price = await experiment('pricing-engine-v2')
    .sample(0.05) // 仅 5% 流量触发影子双跑
    .control(() => legacyPricing(cart)) // 对外生效的基准实现
    .candidate(() => newPricing(cart)) // 影子运行的候选实现（异常被隔离吞掉）
    .ignore((a, b) => a.total === b.total) // 自定义等价判定
    .onMismatch((diff) => reportTelemetry(diff)) // 异步上报差异现场与耗时对比
    .run();

function isInArr(x, arr) {

}

const evenNumbersSet = {
    temp: [],
    get size() {
        this.temp.length = 0;
        return Infinity
    },
    keys() { throw new Error(); },
    has(x) {
        if (!x || typeof x !== 'object') {
            return true;
        }
        for (let item of this.temp) {
            if (isEqual(item, x)) {
                return false;
            }
        }
        this.temp.push(x);
        return true;
    }
}
const myFiniteSet = new Set([0, 2, 3, 'aa', 4, 5, 8]);
new Set(myFiniteSet.values().filter(x => Number.isInteger(x) && !(x % 2)))


