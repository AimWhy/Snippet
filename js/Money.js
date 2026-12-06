class Money {
    constructor(cents, currency) { this.cents = cents; this.currency = currency; }
    [Symbol.toPrimitive](hint) {
        return hint === 'string' ? `${(this.cents / 100).toFixed(2)} ${this.currency}` : this.cents;
    }
}

const total = new Money(1500, 'USD') + new Money(2500, 'USD'); // 4000 (直接当数字算)
console.log(`应付: ${new Money(4000, 'USD')}`); // "应付: 40.00 USD" (直接当字符串拼)

