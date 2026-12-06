class AutoCleanBus {
    #listeners = new Set();
    // 引擎底层保证：当 listener 实体被 GC 时，自动执行清理回调
    #registry = new FinalizationRegistry((weakRef) => {
        this.#listeners.delete(weakRef);
    });

    subscribe(subscriberObj, handler) {
        const ref = new WeakRef(subscriberObj);
        const entry = { ref, handler };
        this.#listeners.add(entry);
        // 绑定生命周期：监听 subscriberObj 的死亡，死后把 entry 传给清理器
        this.#registry.register(subscriberObj, entry);
        // 连 unsubscribe 函数都不用返回了！
    }

    emit(payload) {
        for (const entry of this.#listeners) {
            const target = entry.ref.deref();
            if (target) entry.handler.call(target, payload);
        }
    }
}
const bus = new AutoCleanBus();

// 业务侧：只管用，完全不用写 unmount / off 清理逻辑，零内存泄漏
function createWidget(bus) {
    const widget = { name: 'Chart' };
    bus.subscribe(widget, function (data) { console.log(this.name, data); });
    // 函数结束 widget 出作用域，一旦 GC 触发，bus 内部自动将其移除
}

