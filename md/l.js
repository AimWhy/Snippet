function createBatcher(batchFetch) {
    let queue = new Map();
    return (id) => new Promise((resolve, reject) => {
        if (!queue.size) {
            queueMicrotask(async () => {
                const current = queue;
                queue = new Map();
                const results = await batchFetch([...current.keys()]);
                current.forEach((cbs, key) => cbs.forEach((cb) => cb(results[key])));
            });
        }
        queue.getOrInsertComputed(id, () => []).push(resolve);
    });
}

// 同一轮事件循环内并发调用，底层自动合并为 1 次 batchFetch([1, 2])
const [u1, u2, u1Again] = await Promise.all([loadUser(1), loadUser(2), loadUser(1)]);

