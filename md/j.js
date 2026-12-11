const shared = (start, stop) => {
    let n = 0, res;

    return () => {
        let done = false;

        if (n++ === 0) {
            res = start();
        }

        return () => {
            if (!done) {
                done = true;
                if (--n === 0) {
                    stop(res);
                }
            }
        };
    };
};

// dispose() 可以明确切断父子联系
export class SignalController {
    static any(signals) { return new SignalController(...signals); }

    #ac = new AbortController();
    #unbinds = [];

    constructor(...parents) {
        this.signal = this.#ac.signal;
        const sigs = parents.map((p) => p?.signal ?? p).filter(Boolean);

        // 先检查：只要有一个已中止，直接中止，不做任何绑定
        const aborted = sigs.find((s) => s.aborted);
        if (aborted) {
            return this.#ac.abort(aborted.reason);
        }

        for (const sig of sigs) {
            const fn = () => this.abort(sig.reason);
            sig.addEventListener("abort", fn, { once: true });
            this.#unbinds.push(() => sig.removeEventListener("abort", fn));
        }
    }

    fork() { return new SignalController(this); }
    dispose() { this.#unbinds.splice(0).forEach((fn) => fn()); }
    abort(reason) { this.dispose(); this.#ac.abort(reason); }

    onAbort(cb) {
        if (this.signal.aborted) {
            cb(this.signal.reason);
            return Function.prototype;
        }
        const fn = () => cb(this.signal.reason);
        this.signal.addEventListener("abort", fn, { once: true });
        return () => this.signal.removeEventListener("abort", fn);
    }
}

const parent = new SignalController();
// 聚合：父节点取消 或 3 秒超时，任一触发即中止
const merged = SignalController.any([parent, AbortSignal.timeout(3000)]);

try {
    await fetch("/api", { signal: merged.signal });
} finally {
    merged.dispose(); // 正常结束时解绑所有上游，防止泄漏
}

