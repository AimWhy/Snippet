export function disposeRpc(value) {
    if (value && (typeof value === 'object' || typeof value === 'function')) {
        const disposable = value;
        disposable[Symbol.dispose]?.();
    }
}

export function scopedRpc(acquire) {
    return new Proxy({}, {
        get(_target, method) {
            // A client is not a promise and must not trigger an RPC during assimilation.
            if (method === 'then' || typeof method !== 'string') {
                return undefined;
            }

            return async (...args) => {
                const target = await acquire();
                try {
                    const call = Reflect.get(target, method);
                    const result = await Reflect.apply(call, target, args);
                    try {
                        return structuredClone(result);
                    } finally {
                        disposeRpc(result);
                    }
                } finally {
                    disposeRpc(target);
                }
            };
        },
    });
}
