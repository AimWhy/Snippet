/**
 * Promise.race 结合 AbortSignal 事件的“零泄漏外部取消竞速原语”
*/

function makeAbortable(legacyAsyncPromise, signal) {
    if (!signal) return legacyAsyncPromise;
    if (signal.aborted) return Promise.reject(signal.reason);

    let onAbort;
    const abortPromise = new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
    });

    // 无论 legacyAsyncPromise 最终正常完成还是信号先触发中止，立即摘除监听器防止任何内存泄漏！
    return Promise.race([legacyAsyncPromise, abortPromise]).finally(() => {
        signal.removeEventListener('abort', onAbort);
    });
}

// 业务侧：直接让不支持 AbortSignal 的老旧异步接口拥有瞬间响应取消的能力！
const res = await makeAbortable(legacyDatabaseQuery(), AbortSignal.timeout(1500));

