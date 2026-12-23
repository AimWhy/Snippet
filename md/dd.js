/**
 * 抗休眠漂移、抗后台节流的精准倒计时原语
 * - 锚定绝对截止时间 deadline，每次唤醒重算真实残差，彻底告别递减计数器
 * - 切回前台（visibilitychange）瞬间立即校准，支持返回函数与 AbortSignal 双重取消
 */
export function startCountdown(
    durationMs,
    onTick,
    { step = 1000, now = Date.now, onDone, signal } = {}
) {
    if (signal?.aborted) return () => { };

    const deadline = now() + Math.max(0, durationMs);
    const ac = new AbortController();
    let timerId = null;

    const stop = () => {
        clearTimeout(timerId);
        ac.abort();
    };

    const tick = () => {
        clearTimeout(timerId);
        const remaining = Math.max(0, deadline - now());
        onTick(remaining);

        if (ac.signal.aborted) return;
        if (remaining === 0) {
            stop();
            onDone?.();
            return;
        }

        // 动态对齐下一个整步长边界，自动吸收事件循环抖动与后台节流误差
        const delay = remaining % step || step;
        timerId = setTimeout(tick, delay);
    };

    const onVisible = () => {
        if (document.visibilityState === 'visible') tick();
    };

    globalThis.document?.addEventListener('visibilitychange', onVisible, { signal: ac.signal });
    signal?.addEventListener('abort', stop, { once: true, signal: ac.signal });

    tick();
    return stop;
}

const controller = new AbortController();

// 1. 短信验证码 60 秒倒计时：切后台、锁屏或休眠后切回，秒数瞬间对齐
sendBtn.disabled = true;
startCountdown(
    60_000,
    (ms) => {
        // 使用 Math.ceil 避免 59980ms 刚启动就闪跳为 59s，且仅在真正归零时显示 0
        sendBtn.textContent = `${Math.ceil(ms / 1000)}s 后重发`;
    },
    {
        signal: controller.signal,
        onDone: () => {
            sendBtn.disabled = false;
            sendBtn.textContent = '重新获取验证码';
        },
    }
);

// 2. 抢购活动倒计时（配合服务端时钟偏移，防用户修改本机系统时间）
const serverOffset = serverTimestamp - Date.now();
const formatClock = (ms) => {
    const totalSec = Math.ceil(ms / 1000);
    const h = String(Math.floor(totalSec / 3600)).padStart(2, '0');
    const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
    const s = String(totalSec % 60).padStart(2, '0');
    return `${h}:${m}:${s}`;
};

startCountdown(
    flashSaleEndTime - serverTimestamp,
    (ms) => (clockEl.textContent = formatClock(ms)),
    {
        now: () => Date.now() + serverOffset,
        signal: controller.signal,
        onDone: () => unlockBuyButton(),
    }
);

// 组件卸载时一键清理定时器与 visibilitychange 监听
onUnmount(() => controller.abort());
