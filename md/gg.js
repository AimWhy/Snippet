const perform = (effect, payload) => ({ effect, payload });

function withHandlers(genFn, handlers) {
    const gen = genFn();

    function run(input) {
        const { value, done } = gen.next(input);
        if (done) return value;

        let resumed = false;
        const resume = v => {
            resumed = true;
            return run(v);
        };

        const out = handlers[value.effect](value.payload, resume);
        const result = resumed ? out : resume(out);
        return result;
    }

    return run();
}

// ---- 调试用例 ----
function* main() {
    const a = yield perform('A'); // 隐式
    const b = yield perform('B'); // 显式，最外层
    const c = yield perform('C'); // 显式，内层
    return a + b + c;
}

const result = withHandlers(main, {
    A: () => 1,
    B: (_, resume) => `B(${resume(2)})`,
    C: (_, resume) => `C(${resume(3)})`,
});

