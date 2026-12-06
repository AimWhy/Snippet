let pending = false;
const dirtySet = new Set();

function scheduleRender(component) {
    dirtySet.add(component);
    if (pending) {
        return;
    }

    pending = true;
    // 引擎保证：本轮所有同步修改结束后、浏览器重绘前精确执行一次
    queueMicrotask(() => {
        pending = false;
        dirtySet.forEach(c => c.render());
        dirtySet.clear();
    });
}

export { scheduleRender };

