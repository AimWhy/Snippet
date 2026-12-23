const MAX_DENSE_BITS = 2 ** 32;

class BitSet {
    constructor(capacity = 256) {
        if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > MAX_DENSE_BITS) {
            throw new RangeError('capacity 必须是 1 ~ 2^32 的整数');
        }
        this.words = new Uint32Array(Math.ceil(capacity / 32));
        this.bits = this.words.length * 32; // 当前容量（位）。下标 >= bits 的位恒为 0
    }

    /** 容量翻倍，直到能容纳下标 i；已有数据原样拷贝 */
    _grow(i) {
        if (i >= MAX_DENSE_BITS) throw new RangeError("dense 最多 2^32 位，更大请用 type: 'sparse'");
        const need = (i >>> 5) + 1;
        let len = this.words.length;
        while (len < need) len *= 2;
        len = Math.min(len, MAX_DENSE_BITS / 32);
        const words = new Uint32Array(len);
        words.set(this.words);
        this.words = words;
        this.bits = len * 32;
    }

    get(i) { return i < this.bits && (this.words[i >>> 5] & (1 << (i & 31))) !== 0; }
    set(i) { if (i >= this.bits) this._grow(i); this.words[i >>> 5] |= 1 << (i & 31); }
    clear(i) { if (i < this.bits) this.words[i >>> 5] &= ~(1 << (i & 31)); }
    flip(i) { if (i >= this.bits) this._grow(i); this.words[i >>> 5] ^= 1 << (i & 31); }
}

