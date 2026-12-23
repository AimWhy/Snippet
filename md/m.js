/**
 * 编译器级增量计算引擎 (Early-Cutoff DAG)
 * 它的核心在于为每个节点分离两个版本号：
 *  - verifiedAt（验证版本）：该节点最后一次确认“当前缓存值有效”时的全局版本号。
 *  - changedAt（变更版本）：该节点的输出值最后一次发生实质性变化时的全局版本号。
 */
class IncrementalRuntime {
    constructor() {
        this.revision = 1; // 全局单调递增版本号
        this.stack = [];   // 当前正在计算的节点栈（用于自动依赖追踪与环检测）
    }

    /**
     * 创建输入节点 (Leaf / Source)
     */
    input(initialValue, equals = Object.is) {
        return new InputNode(this, initialValue, equals);
    }

    /**
     * 创建派生计算节点 (Derived / Memo)
     */
    memo(computeFn, equals = Object.is) {
        return new MemoNode(this, computeFn, equals);
    }
}

class InputNode {
    constructor(runtime, value, equals) {
        this.runtime = runtime;
        this.value = value;
        this.equals = equals;
        this.changedAt = runtime.revision;
    }

    get() {
        // 如果在某个 Memo 计算中被读取，自动注册为它的依赖
        const current = this.runtime.stack[this.runtime.stack.length - 1];
        if (current) {
            current.recordDep(this);
        }
        return this.value;
    }

    set(newValue) {
        if (this.equals(this.value, newValue)) return;
        this.value = newValue;
        this.runtime.revision += 1;
        this.changedAt = this.runtime.revision;
    }

    // Input 节点无需向上验证，始终是最新的
    verify() { }
}

class MemoNode {
    constructor(runtime, computeFn, equals) {
        this.runtime = runtime;
        this.computeFn = computeFn;
        this.equals = equals;
        this.changedAt = 0;  // 输出值真正发生变化的全局版本

        this.value = undefined;
        this.hasValue = false;
        this.verifiedAt = 0; // 上次验证通过的全局版本
        this.deps = [];      // 按读取顺序记录依赖（支持动态分支依赖）
    }

    recordDep(node) {
        if (!this.deps.includes(node)) {
            this.deps.push(node);
        }
    }

    get() {
        const current = this.runtime.stack[this.runtime.stack.length - 1];
        if (current) {
            current.recordDep(this);
        }

        this.verify();
        return this.value;
    }

    verify() {
        const currentRev = this.runtime.revision;

        // 1. O(1) 快速路径：当前全局版本下已经验证过，直接复用缓存
        if (this.verifiedAt === currentRev) {
            return;
        }

        // 2. 检查是否需要重算
        let needsRecompute = !this.hasValue;

        if (!needsRecompute) {
            for (const dep of this.deps) {
                // 递归验证上游依赖（拉取模式 Pull-based）
                dep.verify();

                // 核心判断：只有上游的输出真正变了，才触发本节点重算
                if (dep.changedAt > this.verifiedAt) {
                    needsRecompute = true;
                    break; // 发现一个变更即可中断检查（后续依赖可能因条件分支而改变）
                }
            }
        }

        // 3. 执行重算与早停比对
        if (needsRecompute) {
            if (this.runtime.stack.includes(this)) {
                throw new Error("Circular dependency detected in DAG");
            }

            const prevDeps = this.deps;
            this.deps = []; // 清空旧依赖，重新收集本次执行的动态依赖

            let nextValue;
            this.runtime.stack.push(this);
            try {
                nextValue = this.computeFn();
            } catch (err) {
                this.deps = prevDeps; // 异常时恢复依赖快照
                throw err;
            } finally {
                this.runtime.stack.pop();
            }

            // 核心早停 (Early-Cutoff)：
            // 首次计算，或新旧值不相等时，才更新 value 和 changedAt
            if (!this.hasValue || !this.equals(this.value, nextValue)) {
                this.value = nextValue;
                this.hasValue = true;
                this.changedAt = currentRev;
            }
            // 若新旧值相等：changedAt 保持原样！下游将感知不到变化
        }

        // 4. 无论是否重算，当前版本已验证完毕
        this.verifiedAt = currentRev;
    }
}

/*******-----------------------------------------------*******/


const db = new IncrementalRuntime();

// 1. 定义计算链：rawInput -> parsed -> expensiveRender
const rawInput = db.input(" 42 ");

const parsed = db.memo(() => {
    console.log("🔄 [parsed] 正在解析字符串...");
    return parseInt(rawInput.get().trim(), 10);
});

const expensiveRender = db.memo(() => {
    console.log("🔥 [expensiveRender] 执行昂贵布局/渲染计算...");
    return `Rendered Value: ${parsed.get() * 10}`;
});

// --- 场景 1：首次求值 ---
console.log("输出 1:", expensiveRender.get());
// 输出：
// 🔄 [parsed] 正在解析字符串...
// 🔥 [expensiveRender] 执行昂贵布局/渲染计算...
// 输出 1: Rendered Value: 420

// --- 场景 2：上游变更，但中间结果等价（触发 Early-Cutoff） ---
console.log("\n--- 修改输入为 '42' ---");
rawInput.set("42");
console.log("输出 2:", expensiveRender.get());
// 输出：
// 🔄 [parsed] 正在解析字符串...
// （注意：expensiveRender 完全没有执行！）
// 输出 2: Rendered Value: 420

// --- 场景 3：上游变更，中间结果实质变化 ---
console.log("\n--- 修改输入为 '100' ---");
rawInput.set("100");
console.log("输出 3:", expensiveRender.get());
// 输出：
// 🔄 [parsed] 正在解析字符串...
// 🔥 [expensiveRender] 执行昂贵布局/渲染计算...
// 输出 3: Rendered Value: 1000


