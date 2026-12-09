function withAbort(pending, signal) {
    let abort;
    const cancelled = new Promise((_resolve, reject) => {
        abort = () => reject(signal.reason ?? new Error("Cancelled"));
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) {
            abort();
        }
    });

    return Promise.race([pending, cancelled]).finally(() => {
        signal.removeEventListener("abort", abort);
    });
}

function _createTimeoutProxy() {

    return async (...args) => {
        const timedOut = Symbol();
        const workerProxy = self._worker.value.proxy;
        const call = (workerProxy)[prop](...args);
        let timeoutHandle;
        const timeoutPromise = new Promise(resolve => {
            timeoutHandle = setTimeout(() => resolve(timedOut), ms);
        });
        try {
            const result = await Promise.race([call, timeoutPromise]);
            if (result === timedOut) {
                self._restart();
                throw new ParserWorkerTimeoutError();
            }
            return result;
        } finally {
            clearTimeout(timeoutHandle);
        }
    };
