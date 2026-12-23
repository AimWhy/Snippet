const toDescriptor = (desc) => (typeof desc === 'string' ? { name: desc } : desc);

async function getStatus(descriptor) {
    if (!navigator.permissions?.query) return null;
    try {
        return await navigator.permissions.query(toDescriptor(descriptor));
    } catch {
        return null; // 浏览器不支持该权限名或处于非安全上下文（非 HTTPS）
    }
}

/**
 * 静默探测敏感权限状态：'granted' | 'prompt' | 'denied' | 'unsupported'
 * 支持传简写字符串（'geolocation'）或完整描述符（{ name: 'push', userVisibleOnly: true }）
 */
export async function queryPermission(descriptor) {
    const status = await getStatus(descriptor);
    return status ? status.state : 'unsupported';
}

/**
 * 订阅权限的实时状态变更（含用户在地址栏手动切换），通过 AbortSignal 自动清理监听
 */
export async function watchPermission(descriptor, onChange, { signal } = {}) {
    const status = await getStatus(descriptor);
    const state = status ? status.state : 'unsupported';

    if (signal?.aborted) return state;
    onChange(state);

    status?.addEventListener('change', () => onChange(status.state), { signal });
    return state;
}

const controller = new AbortController();

// 1. 页面挂载时静默监听：绝不触发系统弹窗，且用户在地址栏改回“允许”时 UI 自动恢复
watchPermission(
    'geolocation',
    (state) => {
        locateBtn.dataset.perm = state;
        deniedBanner.hidden = state !== 'denied';
    },
    { signal: controller.signal }
);

// 2. 用户主动点击后按真实状态分流处理
locateBtn.addEventListener('click', async () => {
    const state = await queryPermission('geolocation');

    if (state === 'denied') {
        // 已被永久拒绝：不再发起注定失败的 API 调用，直接展示地址栏开启指引
        return showEnablePermissionGuide('定位');
    }

    if (state === 'prompt') {
        // 尚未授权：先用业务弹窗说明用途，用户确认后再唤起系统授权框
        const agreed = await confirmDialog('开启定位后可自动匹配附近 3 公里内的门店，是否继续？');
        if (!agreed) return;
    }

    // granted 或 unsupported（降级兜底）：直接调用真实能力
    navigator.geolocation.getCurrentPosition(onSuccess, onError);
});

// 组件卸载时统一回收监听
onUnmount(() => controller.abort());

export async function withPermissionGate(descriptor, action, { onPrompt, onDenied } = {}) {
    const state = await queryPermission(descriptor);
    if (state === 'denied') return onDenied?.();
    if (state === 'prompt' && onPrompt && !(await onPrompt())) return;
    return action();
}

// 调用示例：
await withPermissionGate('notifications', () => Notification.requestPermission(), {
    onPrompt: () => confirmDialog('开启消息通知，第一时间接收订单状态变更？'),
    onDenied: () => showEnablePermissionGuide('通知'),
});



const store = globalThis.cookieStore;

/**
 * 基于原生 Cookie Store API 的异步 Cookie 原语
 * - 全程异步非阻塞，返回结构化对象，无需正则解析
 * - 同时适用于 Window 与 Service Worker（需运行在 HTTPS / localhost 安全上下文）
 */
export const cookies = {
    async get(name) {
        const item = await store.get(name);
        return item ? item.value : null;
    },

    /** 支持直接传 maxAge（秒），自动换算为标准 expires 毫秒时间戳 */
    set(name, value, { maxAge, path = '/', sameSite = 'lax', ...rest } = {}) {
        const opts = { name, value: String(value), path, sameSite, ...rest };
        if (maxAge != null) opts.expires = Date.now() + maxAge * 1000;
        return store.set(opts);
    },

    delete(name, options) {
        return store.delete(
            typeof options === 'string' ? { name, path: options } : { name, ...options }
        );
    },

    /**
     * 精准订阅指定 Cookie 的实时变更（含跨标签页修改、过期与服务端 Set-Cookie）
     * names 为空时监听全部变更；通过 AbortSignal 自动回收监听
     */
    watch(names, onChange, { signal } = {}) {
        const target = names ? new Set(Array.isArray(names) ? names : [names]) : null;
        const pick = (list) => (target ? list.filter((c) => target.has(c.name)) : list);

        store.addEventListener(
            'change',
            ({ changed, deleted }) => {
                const hitChanged = pick(changed);
                const hitDeleted = pick(deleted);
                if (hitChanged.length || hitDeleted.length) {
                    onChange({ changed: hitChanged, deleted: hitDeleted });
                }
            },
            { signal }
        );
    },
};

const controller2 = new AbortController();

// 1. 异步读写：不阻塞主线程，且自动处理属性结构
await cookies.set('theme', 'dark', { maxAge: 86400 * 30 });
const theme = await cookies.get('theme'); // 'dark'

// 2. 实时监听：其他标签页切换主题或服务端下发 Set-Cookie 时自动触发，告别 setInterval 轮询
cookies.watch(
    ['theme', 'session_hint'],
    ({ changed, deleted }) => {
        for (const c of changed) {
            if (c.name === 'theme') applyTheme(c.value);
        }
        if (deleted.some((c) => c.name === 'session_hint')) {
            redirectToLogin();
        }
    },
    { signal: controller2.signal }
);

// 组件卸载时统一清理监听
onUnmount(() => controller2.abort());