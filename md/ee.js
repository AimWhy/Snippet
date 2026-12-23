/**
 * Stale-While-Revalidate，基于 Cache Storage API + HTTP 条件请求。
 * 主线程 / Worker 均可用；异步、非阻塞、二进制安全。
 */

const CACHED_AT = 'x-cached-at'; // Cache API 无元数据槽位，用自定义头存写入时间

export function createSWR({
    cacheName = 'api-v1',
    freshFor = 0,          // ms：缓存年龄小于此值时跳过后台协商
    fetcher = fetch,       // 可注入：加鉴权、重试、埋点等
} = {}) {
    const cacheP = caches.open(cacheName);
    const inflight = new Map(); // url -> Promise，合并并发的重复协商

    const age = res => Date.now() - Number(res.headers.get(CACHED_AT) || 0);

    /** Response 头不可变：重建并打上时间戳后写入缓存 */
    async function store(cache, req, res) {
        const headers = new Headers(res.headers);
        headers.set(CACHED_AT, String(Date.now()));
        const entry = new Response(await res.blob(), { status: 200, headers });
        await cache.put(req, entry.clone());
        return entry;
    }

    /**
     * 网络协商。返回值：
     *   Response(ok)  新数据，已入缓存
     *   null          304，数据未变，仅刷新时间戳
     *   Response(!ok) 4xx/5xx，不入缓存，交由调用方决定
     */
    function revalidate(cache, req, cached) {
        if (inflight.has(req.url)) return inflight.get(req.url);

        const task = (async () => {
            const headers = new Headers(req.headers);
            const etag = cached?.headers.get('ETag');
            const lastMod = cached?.headers.get('Last-Modified');
            if (etag) headers.set('If-None-Match', etag);
            else if (lastMod) headers.set('If-Modified-Since', lastMod);

            // no-cache：强制协商，避免 HTTP 缓存层把旧响应喂回来
            const res = await fetcher(new Request(req, { headers, cache: 'no-cache' }));

            if (res.status === 304 && cached) {
                await store(cache, req, cached.clone());
                return null;
            }
            return res.ok ? store(cache, req, res) : res;
        })().finally(() => inflight.delete(req.url));

        inflight.set(req.url, task);
        return task;
    }

    /**
     * @param input  URL 或 Request
     * @param opts.init      同 fetch 的 init
     * @param opts.freshFor  覆盖实例默认值
     * @param opts.onUpdate  后台拿到【变化的】新数据时回调（收到 Response 副本）
     * 有缓存：秒回旧数据；无缓存：等网络；网络失败且无缓存才抛错。
     * 非 GET 请求直接透传，不走缓存。
     */
    return async function swrFetch(input, { init, freshFor: ttl = freshFor, onUpdate } = {}) {
        const req = new Request(input, init);
        if (req.method !== 'GET') return fetcher(req);

        const cache = await cacheP;
        const cached = await cache.match(req);

        if (cached) {
            if (age(cached) >= ttl) {
                revalidate(cache, req, cached)
                    .then(res => res?.ok && onUpdate?.(res.clone()))
                    .catch(() => { }); // 离线 / 回调异常：旧数据继续用
            }
            return cached;
        }

        return (await revalidate(cache, req, null)).clone();
    };
}

/** 清理不在白名单内的旧版本缓存（升级 cacheName 后调用） */
export async function dropOldCaches(keep = []) {
    const names = await caches.keys();
    await Promise.all(names.filter(n => !keep.includes(n)).map(n => caches.delete(n)));
}

/* ───────────── 使用示例 ───────────── */

const swr = createSWR({ cacheName: 'api-v1', freshFor: 30_000 });
const render = res => res.json().then(updateUI);

swr('/api/feed', { onUpdate: render }).then(render);

// 版本升级后：
// dropOldCaches(['api-v1', 'assets-v1']);

