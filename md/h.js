/**
 * 最小堆（优先队列）。
 *  - key 小的先出；key 相同则先插入的先出（FIFO），保证顺序确定。
 *  - push / pop 均为 O(log n)，peek 为 O(1)。
 */

/** a 是否应排在 b 前面：key 更小，或 key 相同但插入更早 */
function isBefore(a, b) {
    return a.key < b.key || (a.key === b.key && a.order < b.order);
}

export class MinHeap {
    #nodes = []; // 完全二叉树按层存进数组：下标 i 的父节点 (i-1)>>1，子节点 2i+1 / 2i+2
    #insertCount = 0; // 自增序号，用来在 key 相同时区分先后

    get size() {
        return this.#nodes.length;
    }

    /** 插入一个值，key 决定优先级（越小越先出） */
    push(key, value) {
        this.#nodes.push({ key, order: this.#insertCount++, value });
        this.#siftUp(this.#nodes.length - 1);
    }

    /** 取出并返回 key 最小的值；堆为空返回 undefined */
    pop() {
        const nodes = this.#nodes;
        if (nodes.length === 0) return undefined;

        const rootNode = nodes[0];
        const lastNode = nodes.pop();
        if (nodes.length > 0) {
            nodes[0] = lastNode; // 把最后一个节点放到根，再向下调整
            this.#siftDown(0);
        }
        return rootNode.value;
    }

    /** 查看 key 最小的值，但不取出 */
    peek() {
        return this.#nodes[0]?.value;
    }

    /** 查看最小的 key，但不取出 */
    peekKey() {
        return this.#nodes[0]?.key;
    }

    /** 新节点放在末尾，只要比父节点小就和父节点交换，一路上浮 */
    #siftUp(index) {
        const nodes = this.#nodes;
        while (index > 0) {
            const parentIndex = (index - 1) >> 1;
            if (!isBefore(nodes[index], nodes[parentIndex])) break;
            [nodes[index], nodes[parentIndex]] = [nodes[parentIndex], nodes[index]];
            index = parentIndex;
        }
    }

    /** 从 index 开始，和较小的子节点交换，一路下沉，直到比两个子节点都小 */
    #siftDown(index) {
        const nodes = this.#nodes;
        for (; ;) {
            const leftIndex = 2 * index + 1;
            const rightIndex = 2 * index + 2;
            let smallestIndex = index;

            if (leftIndex < nodes.length && isBefore(nodes[leftIndex], nodes[smallestIndex])) {
                smallestIndex = leftIndex;
            }
            if (rightIndex < nodes.length && isBefore(nodes[rightIndex], nodes[smallestIndex])) {
                smallestIndex = rightIndex;
            }
            if (smallestIndex === index) return;

            [nodes[index], nodes[smallestIndex]] = [nodes[smallestIndex], nodes[index]];
            index = smallestIndex;
        }
    }
}


/**
 * 全局时钟：最小堆 + 一个主定时器。
 * 任务临近到期(lookAhead 内)才创建短期 setTimeout 保证精度；队列空了主定时器自动停止。
 */
export class Scheduler {
    #queue = new MinHeap(); // key = 任务触发时间
    #mainTimer = null;
    #step;
    #lookAhead;

    constructor(step = 100) {
        this.#step = step;
        this.#lookAhead = step * 2;
    }

    setTimeout(fn, ms) {
        return this.#add(fn, ms > 0 ? ms : 0);
    }

    setInterval(fn, ms) {
        ms = ms > 1 ? ms : 1;
        return this.#add(fn, ms, ms);
    }

    #add(fn, ms, every) {
        const task = { fn, every, time: performance.now() + ms, timer: null, dead: false };
        // 惰性删除：只打标记，堆里的残留项冒到堆顶时再丢弃
        task.cancel = () => {
            task.dead = true;
            clearTimeout(task.timer);
        };
        this.#enqueue(task);
        return task;
    }

    #enqueue(task) {
        this.#queue.push(task.time, task);
        this.#mainTimer ??= setTimeout(this.#loop, 0);
    }

    #loop = () => {
        const queue = this.#queue;
        const now = performance.now();
        while (queue.size && (queue.peek().dead || queue.peekKey() <= now + this.#lookAhead)) {
            const task = queue.pop();
            if (!task.dead) {
                task.timer = setTimeout(() => this.#run(task), Math.ceil(task.time - now));
            }
        }
        this.#mainTimer = queue.size ? setTimeout(this.#loop, this.#step) : null;
    };

    #run(task) {
        if (task.dead) return;
        Promise.resolve()
            .then(task.fn) // 同步抛错 / async 拒绝都统一在这里捕获；async 回调会等它结束
            .catch((e) => console.error('[Scheduler]', e))
            .then(() => {
                if (!task.every || task.dead) return;
                task.time = Math.max(task.time + task.every, performance.now() + 1); // 定点对齐，落后则跳过
                this.#enqueue(task);
            });
    }
}

export const clock = new Scheduler();


/** 看门狗：按周期对"某个 class 的所有实例"或"某个实例"执行任意 handler。 */
export class Watchdog {
    #refs = new Set(); // WeakRef 持有，不阻止 GC

    constructor(timer = clock) {
        this.timer = timer;
    }

    track(obj) {
        this.#refs.add(new WeakRef(obj));
        return obj;
    }

    /** 包装 class，之后 new 出的实例（含子类）自动登记。请用返回值去 new */
    instrument(Cls) {
        return new Proxy(Cls, {
            construct: (target, args, newTarget) => this.track(Reflect.construct(target, args, newTarget)),
        });
    }

    /** target: class 或实例；handler(instance) 可为 async。返回的句柄用 .cancel() 停止 */
    add(target, interval, handler) {
        const isClass = typeof target === 'function';
        const ref = isClass ? null : new WeakRef(target);

        const task = this.timer.setInterval(async () => {
            for (const obj of isClass ? this.#instances(target) : [ref.deref()]) {
                if (!obj) return task.cancel(); // 单实例目标已被回收
                try {
                    await handler(obj);
                } catch (e) {
                    console.error('[Watchdog]', e);
                }
            }
        }, interval);
        return task;
    }

    #instances(Cls) {
        const out = [];
        for (const ref of this.#refs) {
            const o = ref.deref();
            if (!o) this.#refs.delete(ref);
            else if (o instanceof Cls) out.push(o);
        }
        return out;
    }
}

