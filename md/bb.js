export function secureRandomInt(n) {
    if (!Number.isSafeInteger(n) || n < 1 || n > 0x100000000) {
        throw new RangeError("n must be an integer in [1, 2^32]");
    }
    const limit = 0x100000000 - (0x100000000 % n); // 最大的 n 的整数倍
    const buf = new Uint32Array(1);
    let val;
    do {
        crypto.getRandomValues(buf);
        val = buf[0];
    } while (val >= limit); // 拒绝落在"尾巴"区间的值

    return val % n;
}

/**
 * 基于双栈（in / out）的高吞吐 FIFO 队列
 * - 入队与出队均摊时间复杂度严格 O(1)，彻底消除 Array.shift() 的 O(N^2) 雪崩
 * - 连续数组存储，无链表节点包装对象的额外 GC 压力
 */
export class Queue {
    #in = [];
    #out = [];

    constructor(iterable) {
        if (iterable) {
            for (const item of iterable) this.#in.push(item);
        }
    }

    get size() {
        return this.#in.length + this.#out.length;
    }

    enqueue(value) {
        this.#in.push(value);
        return this;
    }

    dequeue() {
        if (!this.#out.length && this.#in.length) {
            this.#out = this.#in.toReversed();
            this.#in.length = 0;
        }
        return this.#out.pop();
    }

    peek() {
        return this.#out.length ? this.#out.at(-1) : this.#in.at(0);
    }

    clear() {
        this.#in.length = 0;
        this.#out.length = 0;
    }
}

