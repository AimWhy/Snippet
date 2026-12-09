Symbol.dispose ??= Symbol.for("Symbol.dispose");
Symbol.asyncDispose ??= Symbol.for("Symbol.asyncDispose");

let current = new Map();
/** 切换当前 frame，返回一个 Disposable，dispose 时还原 */
function enterFrame(next) {
    const prev = current;
    current = next;
    return { [Symbol.dispose]() { current = prev; } };
}
export class Variable {
    #default;
    constructor(opts = {}) {
        this.name = opts.name ?? "";
        this.#default = opts.defaultValue;
    }
    get() {
        return current.has(this) ? current.get(this) : this.#default;
    }
    run(value, fn, ...args) {
        using _ = enterFrame(new Map(current).set(this, value));
        return fn(...args); // 无论是否抛错，退出时都会还原
    }
}
export class Snapshot {
    #frame = current;
    run(fn, ...args) {
        using _ = enterFrame(this.#frame);
        return fn(...args);
    }
    static wrap(fn) {
        const snap = new Snapshot();
        return function (...args) {
            return snap.run(() => fn.apply(this, args));
        };
    }
    static restore() {
        const origCurrent = current;
        return function () {
            current = origCurrent;
        }
    }
}

const wrapIfFn = (f) => typeof f === "function" ? Snapshot.wrap(f) : f;

// ---------- 异步边界 patch：注册时捕获，执行时恢复 ----------
const origThen = Promise.prototype.then;
Promise.prototype.then = function (onFul, onRej) {
    return origThen.call(this, wrapIfFn(onFul), wrapIfFn(onRej));
};

// catch / finally 按规范内部调用 this.then，因此自动覆盖
const origQM = globalThis.queueMicrotask;
globalThis.queueMicrotask = (cb) => origQM(Snapshot.wrap(cb));
for (const name of ["setTimeout", "setInterval"]) {
    const orig = globalThis[name];
    globalThis[name] = (cb, ...rest) => orig(wrapIfFn(cb), ...rest);
}

