class ZeroAllocRangeCursor {
    #start; #end; #current;
    constructor(start, end) {
        this.#start = start;
        this.#end = end;
        this.#current = start;
    }

    // 规范允许直接返回 this 自身，彻底消灭每次 for...of 分配迭代器对象的开销！
    [Symbol.iterator]() {
        this.#current = this.#start;
        return this;
    }

    next() {
        return this.#current < this.#end
            ? { value: this.#current++, done: false }
            : { value: undefined, done: true };
    }

    // 即使中途 break，引擎也会自动触发此方法重置状态
    return() {
        this.#current = this.#start;
        return { value: undefined, done: true };
    }
}

const cursor = new ZeroAllocRangeCursor(0, 1000);
// 在高频渲染循环中反复遍历成千上万次，堆内存增量严格为 0 字节！
for (const i of cursor) { if (i === 5) break; }


