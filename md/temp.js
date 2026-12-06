function v(...args) {
    return new Proxy(Function.prototype, {
        get(target, p, receiver) {

        },
        set(target, p, newValue, receiver) {

        },
        deleteProperty(target, p) {

        },
        apply(target, thisArg, [obj, op]) {
            console.log('apply', obj);
        }
    });
}

v({ value: 'a' }).a.b.c(o, Reflect.get);
v({}).a.b.c(o, Reflect.get);

