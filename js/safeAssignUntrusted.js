// 传统胶水：深合并外部 JSON 前必须写一套复杂的危险键名黑名单过滤器
// 引擎级破局：在无原型对象上执行合并，__proto__ 失去特殊内部槽魔力，变成人畜无害的普通键！
function safeAssignUntrusted(untrustedJson) {
    const safeStore = Object.create(null);
    const parsed = JSON.parse(untrustedJson);

    for (const [k, v] of Object.entries(parsed)) {
        safeStore[k] = v; // 哪怕 k === '__proto__'，也绝不会修改任何对象的原型链！
    }
    return safeStore;
}

