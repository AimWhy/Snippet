const abortRegistry = new WeakMap();

function spawnCancelable(asyncTaskFn, parentSignal) {
    const controller = new AbortController();
    const combinedSignal = parentSignal ?
        AbortSignal.any([parentSignal, controller.signal])
        : controller.signal;
    const promise = Promise.resolve().then(() => {
        return asyncTaskFn(combinedSignal);
    }).finally(() => {
        abortRegistry.delete(promise);
    });
    abortRegistry.set(promise, controller);
    return promise;
}

// 外部只需持有这一个标准 Promise 引用，随时可触发底层取消信号！
function cancelTask(promise, reason = 'Cancelled') {
    abortRegistry.get(promise)?.abort(reason);
}

// 业务侧：像管理普通 Promise 变量一样管理最新任务
let latestSearchTask = null;
function onSearchInput(query) {
    if (latestSearchTask) {
        cancelTask(latestSearchTask); // 一键熔断上一次未完成的请求
    }
    latestSearchTask = spawnCancelable((signal) => fetch(`/api/search?q=${query}`, { signal }));
}

