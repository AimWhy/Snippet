/**
 * 按真实完成顺序流式产出结果（类 Python asyncio.as_completed）
 * 默认采用 allSettled 语义：单条失败不中断流，且避免未捕获的 UnhandledRejection
 */
export async function* asCompleted(iterable, { failFast = false } = {}) {
    const pending = new Set();
    let index = 0;

    for (const item of iterable) {
        const i = index++;
        const p = Promise.resolve(item).then(
            (value) => ({ p, index: i, status: 'fulfilled', value }),
            (reason) => ({ p, index: i, status: 'rejected', reason })
        );
        pending.add(p);
    }

    while (pending.size > 0) {
        const { p, ...result } = await Promise.race(pending);
        pending.delete(p);
        if (failFast) {
            if (result.status === 'rejected') {
                throw result.reason;
            } else {
                yield result.value;
            }
        } else {
            yield result;
        }
    }
}

const controller = new AbortController();
const urls = ['/api/sales', '/api/users', '/api/orders', '/api/slow-report'];

const tasks = urls.map((url) =>
    fetch(url, { signal: controller.signal }).then((r) => r.json())
);

try {
    for await (const res of asCompleted(tasks)) {
        if (res.status === 'fulfilled') {
            renderWidget(res.index, res.value); // 先到先渲染，彻底消除慢尾阻塞
        } else {
            renderError(res.index, res.reason); // 单模块降级，不影响其余模块
        }

        // 随时可基于业务条件提前终止，并自动进入 finally 清理
        if (shouldStopEarly(res)) break;
    }
} finally {
    controller.abort(); // 统一取消未完成的在途请求
    hideGlobalSpinner(); // 统一收口结束态
}



/**
 * 多源异步流多路复用器（谁先到达先消费）
 * - 单条流消费完再拉取下一条，保留天然背压（Backpressure）
 * - 任一源流抛错或消费端 break 提前退出时，统一调用其余活跃流的 .return() 防止资源泄露
 */
export async function* mergeAsync(iterables) {
    const pending = new Map();
    const active = new Set();

    const pull = (iter) => {
        pending.set(
            iter,
            iter.next().then(
                (res) => ({ iter, res }),
                (err) => ({ iter, err, failed: true })
            )
        );
    };

    for (const iterable of iterables) {
        const iter = iterable[Symbol.asyncIterator]();
        active.add(iter);
        pull(iter);
    }

    try {
        while (pending.size > 0) {
            const { iter, res, err, failed } = await Promise.race(pending.values());
            pending.delete(iter);

            if (failed) {
                active.delete(iter);
                throw err;
            }
            if (res.done) {
                active.delete(iter);
                continue;
            }

            yield res.value;
            pull(iter);
        }
    } finally {
        await Promise.allSettled([...active].map((it) => it.return?.()));
    }
}
/***************************************************/

/**
 * 在任务入队边界捕获调用点快照，执行期抛错时通过原生 cause 链串联因果栈
 * - enabled=false 时直接返回原函数，生产热路径零开销
 * - 兼容同步抛错与异步 Rejection，且完整保留原始业务错误实例于 err.cause
 */
export function withCallerStack(fn, enabled = true, omit = withCallerStack) {
    if (!enabled) return fn;

    const origin = new Error('Enqueued at');
    Error.captureStackTrace?.(origin, omit);

    return async (...args) => {
        try {
            return await fn(...args);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const chained = new Error(msg, { cause: err });
            const callerFrames = origin.stack?.replace(/^[^\n]*\n/, '');

            if (callerFrames) {
                chained.stack = `${chained.name}: ${chained.message}\n${callerFrames}`;
            }
            throw chained;
        }
    };
}

class TaskQueue {
    #queue = [];

    enqueue(task, { trace = true } = {}) {
        // 传入 this.enqueue 作为 omit，将队列内部帧一并裁剪，栈顶直指业务调用点
        const wrapped = withCallerStack(task, trace, this.enqueue);

        return new Promise((resolve, reject) => {
            this.#queue.push(() => wrapped().then(resolve, reject));
            queueMicrotask(() => this.#flush());
        });
    }

    #flush() {
        while (this.#queue.length) this.#queue.shift()();
    }
}

// 业务调用点
const queue = new TaskQueue();

async function submitOrder(orderId) {
    return queue.enqueue(async () => {
        throw new RangeError(`Order ${orderId} amount invalid`);
    });
}

submitOrder('ORD-42').catch(console.error);




/**
 * 常用文件头魔数表（null 表示跳过该偏移字节，统一适配 RIFF / ftyp 等容器格式）
 */
export const MAGIC_SIGNATURES = [
    ['image/png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
    ['image/jpeg', [0xff, 0xd8, 0xff]],
    ['image/gif', [0x47, 0x49, 0x46, 0x38]], // GIF87a / GIF89a
    ['image/webp', [0x52, 0x49, 0x46, 0x46, null, null, null, null, 0x57, 0x45, 0x42, 0x50]],
    ['image/bmp', [0x42, 0x4d]],
    ['application/pdf', [0x25, 0x50, 0x44, 0x46]], // %PDF
    ['application/zip', [0x50, 0x4b, 0x03, 0x04]], // 含 docx / xlsx / pptx 等 OOXML 容器
    ['application/gzip', [0x1f, 0x8b]],
    ['audio/wav', [0x52, 0x49, 0x46, 0x46, null, null, null, null, 0x57, 0x41, 0x56, 0x45]],
    ['audio/mpeg', [0x49, 0x44, 0x33]],       // ID3 标签头
    ['video/mp4', [null, null, null, null, 0x66, 0x74, 0x79, 0x70]], // ....ftyp
];

/**
 * 仅切片读取文件头前 N 个字节，基于二进制魔数识别真实 MIME
 */
export async function detectFileMime(file, signatures = MAGIC_SIGNATURES) {
    const maxBytes = signatures.reduce((max, [, sig]) => Math.max(max, sig.length), 0);
    const bytes = new Uint8Array(await file.slice(0, maxBytes).arrayBuffer());

    for (const [mime, sig] of signatures) {
        if (bytes.length >= sig.length && sig.every((b, i) => b === null || bytes[i] === b)) {
            return mime;
        }
    }
    return null;
}

/**
 * 校验文件真实 MIME 是否命中业务白名单
 */
export async function verifyFileType(file, allowedMimes, signatures = MAGIC_SIGNATURES) {
    const realMime = await detectFileMime(file, signatures);
    return realMime !== null && allowedMimes.includes(realMime);
}

const ALLOWED_AVATAR_MIMES = ['image/png', 'image/jpeg', 'image/webp'];

inputEl.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    // 即便用户把 malware.exe 改名为 avatar.png，也会在发起网络请求前被瞬间拦截
    const realMime = await detectFileMime(file);
    if (!realMime || !ALLOWED_AVATAR_MIMES.includes(realMime)) {
        toast.error(`非法文件类型（检测到：${realMime ?? '未知二进制'}）`);
        inputEl.value = '';
        return;
    }

    await uploadAvatar(file, realMime);
});