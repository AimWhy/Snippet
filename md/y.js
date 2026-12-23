/**
 * opfs.js —— 浏览器本地大文件读写（OPFS + Worker 内 FileSystemSyncAccessHandle）
 * 零依赖单文件。主线程用 async API，内部自动把同步 I/O 放进 Worker 执行。
 *
 * 用法：
 *   import { opfs } from './opfs.js';
 *   await opfs.write('models/a.bin', await (await fetch(url)).blob()); // Blob/Stream 自动分块，不爆内存
 *   const head = await opfs.read('models/a.bin', { at: 0, len: 1024 }); // 随机偏移读 -> Uint8Array
 *   await opfs.append('log.txt', 'hello\n');
 *
 *   const f = await opfs.open('db.sqlite');   // 长期持有句柄，适合高频随机读写
 *   await f.write(buf, 4096); await f.read(4096, 512); await f.close();
 */

// ───────── Worker 端（会被 toString 后注入 Blob Worker，必须自包含）─────────
function workerMain() {
    const split = (p) => p.split('/').filter(Boolean);
    const cd = async (parts, create) => {
        let d = await navigator.storage.getDirectory();
        for (const s of parts) d = await d.getDirectoryHandle(s, { create });
        return d;
    };
    const fileOf = async (path, create) => {
        const s = split(path), name = s.pop();
        return (await cd(s, create)).getFileHandle(name, { create });
    };

    // 句柄池：同一路径引用计数复用（SyncAccessHandle 对同一文件是独占的）
    const files = new Map();
    const acquire = (path, create) => {
        let e = files.get(path);
        if (!e) {
            e = { refs: 0, h: fileOf(path, create).then((f) => f.createSyncAccessHandle()) };
            files.set(path, e);
            e.h.catch(() => files.delete(path));
        }
        e.refs++;
        return e.h;
    };
    const release = async (path) => {
        const e = files.get(path);
        if (e && --e.refs <= 0) {
            files.delete(path);
            const h = await e.h;
            h.flush(); h.close();
        }
    };
    const run = async (path, create, fn) => {
        const h = await acquire(path, create);
        try { return fn(h); } finally { await release(path); }
    };

    const ops = {
        open: async (p) => { await acquire(p, true); },
        close: (p) => release(p),
        size: (p) => run(p, false, (h) => h.getSize()),
        flush: (p) => run(p, false, (h) => h.flush()),
        truncate: (p, { size = 0 }) => run(p, true, (h) => { h.truncate(size); h.flush(); }),
        read: (p, { at = 0, len }) => run(p, false, (h) => {
            const n = len ?? h.getSize() - at;
            const buf = new Uint8Array(Math.max(0, n));
            const got = h.read(buf, { at });
            return got < n ? buf.slice(0, got) : buf;
        }),
        // at 缺省 => 整体覆盖；append => 追加；否则写到指定偏移
        write: (p, { data, at, append }) => run(p, true, (h) => {
            if (append) at = h.getSize();
            else if (at == null) { h.truncate(0); at = 0; }
            const n = h.write(data, { at });
            h.flush();
            return n;
        }),
        stat: async (p) => { const f = await (await fileOf(p, false)).getFile(); return { size: f.size, mtime: f.lastModified }; },
        file: async (p) => (await fileOf(p, false)).getFile(), // 惰性 File，可直接 URL.createObjectURL
        list: async (p) => {
            const out = [];
            for await (const [name, h] of (await cd(split(p))).entries()) out.push({ name, kind: h.kind });
            return out;
        },
        remove: async (p) => {
            const s = split(p), name = s.pop();
            await (await cd(s)).removeEntry(name, { recursive: true });
        },
    };

    onmessage = async ({ data: { id, op, args } }) => {
        try {
            const res = await ops[op](args.path ?? '', args);
            postMessage({ id, res }, res instanceof Uint8Array ? [res.buffer] : []);
        } catch (e) {
            postMessage({ id, err: { name: e.name, message: e.message } });
        }
    };
}

// ───────── 主线程端：RPC ─────────
let worker, seq = 0;
const pending = new Map();

const call = (op, args = {}) => new Promise((resolve, reject) => {
    if (!worker) {
        const url = URL.createObjectURL(new Blob([`(${workerMain})()`], { type: 'text/javascript' }));
        worker = new Worker(url);
        worker.onmessage = ({ data: { id, res, err } }) => {
            const p = pending.get(id); pending.delete(id);
            err ? p.reject(Object.assign(new Error(err.message), { name: err.name })) : p.resolve(res);
        };
    }
    const id = ++seq;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, op, args });
});

const toBytes = (d) =>
    typeof d === 'string' ? new TextEncoder().encode(d) : d instanceof ArrayBuffer ? new Uint8Array(d) : d;

/** 写入：string / ArrayBuffer / TypedArray / Blob / ReadableStream。返回写入字节数 */
async function write(path, data, o = {}) {
    if (data instanceof Blob) data = data.stream();
    if (!(data instanceof ReadableStream)) return call('write', { path, data: toBytes(data), ...o });

    // 流式：持有句柄，逐块写入，内存占用 = 单个 chunk
    const reader = data.getReader();
    let at = o.at, total = 0;
    await call('open', { path });
    try {
        for (let c; !(c = await reader.read()).done;) {
            const n = await call('write', { path, data: c.value, at, append: o.append });
            total += n;
            if (!o.append) at = (at ?? 0) + n;
        }
        if (!total && o.at == null && !o.append) await call('truncate', { path });
    } finally {
        await call('close', { path });
    }
    return total;
}

const handle = (path) => ({
    path,
    read: (at, len) => call('read', { path, at, len }),
    write: (data, at = 0) => write(path, data, { at }),
    size: () => call('size', { path }),
    truncate: (size = 0) => call('truncate', { path, size }),
    flush: () => call('flush', { path }),
    close: () => call('close', { path }),
});

export const opfs = {
    /** 当前环境是否支持 */
    supported: () => !!navigator.storage?.getDirectory && typeof Worker !== 'undefined',
    /** 申请持久化，避免浏览器在存储压力下清掉数据 */
    persist: () => navigator.storage.persist(),
    /** { usage, quota } */
    usage: () => navigator.storage.estimate(),

    write,
    append: (path, data) => write(path, data, { append: true }),
    read: (path, { at = 0, len } = {}) => call('read', { path, at, len }),
    text: async (path) => new TextDecoder().decode(await call('read', { path })),
    /** 长期持有句柄（高频随机读写用），用完务必 close() */
    open: async (path) => (await call('open', { path }), handle(path)),

    size: (path) => call('size', { path }),
    truncate: (path, size = 0) => call('truncate', { path, size }),
    stat: (path) => call('stat', { path }),
    exists: (path) => call('stat', { path }).then(() => true, (e) => e.name === 'NotFoundError' ? false : Promise.reject(e)),
    /** 返回惰性 File（不读入内存），可用于 URL.createObjectURL / <video> / slice() */
    file: (path) => call('file', { path }),
    list: (dir = '') => call('list', { path: dir }),
    /** 删除文件或整个目录（递归） */
    remove: (path) => call('remove', { path }),
};

