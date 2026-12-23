const isObjectKey = (k) => (typeof k === 'object' && k !== null) || typeof k === 'function';
export class CompositeMap {
    constructor() {
        this.root = {};
    }
    walk(keys, create) {
        let node = this.root;
        for (const key of keys) {
            // 对象/函数走 WeakMap，原始值（含 null）走 Map
            const branch = isObjectKey(key)
                ? (node.objects ??= create ? new WeakMap() : undefined)
                : (node.primitives ??= create ? new Map() : undefined);

            if (!branch) {
                return undefined;
            }

            let next = branch.get(key);
            if (!next) {
                if (!create) {
                    return undefined;
                }
                next = {};
                branch.set(key, next);
            }
            node = next;
        }
        return node;
    }
    get(keys) {
        return this.walk(keys, false)?.value;
    }
    has(keys) {
        return Boolean(this.walk(keys, false)?.hasValue);
    }
    set(keys, value) {
        const node = this.walk(keys, true);
        node.hasValue = true;
        node.value = value;
        return this;
    }
    delete(keys) {
        const node = this.walk(keys, false);
        if (!node?.hasValue) {
            return false;
        }
        node.hasValue = false;
        node.value = undefined;
        return true;
    }
}


// 1. 混合复合键：[对象引用, 原始值]
const permCache = new CompositeMap();
const user = { id: 42 };
permCache.set([user, 'admin'], true);
permCache.get([user, 'admin']); // true
permCache.has([user, 'guest']); // false

// 2. 极简多参函数记忆化（零序列化，天然防内存泄漏）
function memoize(fn) {
    const cache = new CompositeMap();
    return (...args) => {
        if (cache.has(args)) {
            return cache.get(args);
        }

        const res = fn(...args);
        cache.set(args, res);
        return res;
    };
}


