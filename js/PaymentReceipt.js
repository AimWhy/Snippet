class PaymentReceipt {
    #amount;
    #verifiedAt;

    constructor(amount) {
        this.#amount = amount;
        this.#verifiedAt = Date.now();
    }

    // 静态工厂方法兼任唯一“验钞机”
    static settle(receipt) {
        // 引擎底层保证：就算外部用 Proxy 包装、Object.create 继承、或展开运算符复制，
        // 只要不是由本构造函数亲手创建的物理实例，这里 100% 返回 false
        if (!(#verifiedAt in receipt)) {
            throw new SecurityError('检测到伪造或被代理包装的支付凭证！');
        }
        return `已安全结算 ${receipt.#amount} 元`;
    }
}

const valid = new PaymentReceipt(500);
const fakeProxy = new Proxy(valid, {});
PaymentReceipt.settle(valid);     // "已安全结算 500 元"
PaymentReceipt.settle(fakeProxy); // 抛出 SecurityError！无需一行属性校验胶水

