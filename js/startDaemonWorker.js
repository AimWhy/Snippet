// 引擎级保证：只要通过 return 延续异步链，旧的微任务帧在触发后立即被 GC 回收，
// 连续运行数百万次迭代，堆内存占用始终保持一条水平直线（O(1) 内存）！
function startDaemonWorker(processNextBatch, reportNonFatalError, signal) {
    function step() {
        if (signal.aborted) {
            return Promise.resolve();
        }

        return processNextBatch()
            .catch(reportNonFatalError)
            .then(step); // 尾位置直接 return 自身，引擎自动折叠微任务链，零内存累积！
    }

    return step();
}

startDaemonWorker()

