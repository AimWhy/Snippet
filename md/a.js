class BitSet {
    get capacity() {
        return this.words.length << 5;
    }

    constructor(capacity = 32) {
        this.words = new Uint32Array(Math.max(1, (capacity + 31) >>> 5));
    }

    _check(i) {
        if (!Number.isInteger(i) || i < 0 || i > 0xFFFFFFFF) {
            throw new RangeError(`invalid bit index: ${i}`);
        }
    }

    _grow(i) {
        const need = (i >>> 5) + 1;
        if (need <= this.words.length) return;
        const next = new Uint32Array(Math.max(need, this.words.length * 2));
        next.set(this.words);
        this.words = next;
    }

    get(i) {
        this._check(i);
        const w = i >>> 5;
        return w < this.words.length ? (this.words[w] >>> (i & 31)) & 1 : 0;
    }

    set(i) {
        this._check(i);
        this._grow(i);
        this.words[i >>> 5] |= 1 << (i & 31);
        return this;
    }

    clear(i) {
        this._check(i);
        const w = i >>> 5;
        if (w < this.words.length) this.words[w] &= ~(1 << (i & 31));
        return this;
    }

    toggle(i) {
        this._check(i);
        this._grow(i);
        this.words[i >>> 5] ^= 1 << (i & 31);
        return this;
    }

    reset() {
        this.words.fill(0);
        return this;
    }

    isEmpty() {
        return this.words.every(w => w === 0);
    }
}

