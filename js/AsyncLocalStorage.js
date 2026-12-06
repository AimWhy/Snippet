// 传统胶水：每一层函数签名都被污染
// async function createOrder(orderData, { traceId, dbTx, currentUser }) { ... }

// 引擎级破局：利用异步 Job 调度钩子绑定隐式上下文
const requestContext = new AsyncLocalStorage(); // 浏览器端对应 AsyncContext.Variable

// 入口处（如网关中间件或顶层事件）：包裹一次，整条异步树自动继承
app.use((req, res, next) => {
    requestContext.run({ traceId: req.headers['x-trace-id'], user: req.user }, next);
});

// 深层业务代码：零参数依赖，随时随地安全获取“当前异步调用链”的隔离状态
async function chargeUser(amount) {
    await fetch('/payment-gateway'); // 哪怕跨越了无数个 await 和微任务切换
    const { traceId, user } = requestContext.getStore(); // 引擎保证这里拿到的绝不会串台！
    console.log(`[${traceId}] 扣款 ${amount}，操作人: ${user.id}`);
}

