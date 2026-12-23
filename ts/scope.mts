const noop = () => { }

export interface TimerOptions {
    /** 在 Node / Bun 中不让定时器阻止进程退出 */
    readonly unref?: boolean
}

/**
 * 结构化并发作用域。
 * 释放顺序：中止 signal → 子作用域（后建先释放）→ 自身资源（LIFO）。
 */
export class Scope extends AsyncDisposableStack {
    readonly name?: string
    readonly signal: AbortSignal
    readonly #controller = new AbortController()
    readonly #children = new Set<Scope>()
    readonly #parent?: Scope
    #pending?: Promise<void>

    constructor(parent?: Scope, name?: string) {
        if (parent?.signal.aborted) {
            throw new ReferenceError(`Cannot create child of aborted scope`)
        }
        super()
        this.name = name
        this.#parent = parent
        this.signal = parent
            ? AbortSignal.any([parent.signal, this.#controller.signal])
            : this.#controller.signal
        if (parent) {
            parent.#children.add(this)
        }
    }

    /** 子作用域与当前实例同类，便于继承扩展 */
    child(name?: string): this {
        const Ctor = this.constructor as new (parent: Scope, name?: string) => this
        return new Ctor(this, name)
    }

    /** 一次性定时器，返回幂等的取消函数。作用域中止后调用无效果 */
    timeout(callback: () => void, ms: number, options?: TimerOptions): () => void {
        return this.#schedule(setTimeout, callback, ms, options)
    }

    /** 周期定时器，约定同 timeout */
    interval(callback: () => void, ms: number, options?: TimerOptions): () => void {
        return this.#schedule(setInterval, callback, ms, options)
    }

    /** 到时或作用域中止时 resolve，之后可按需检查 signal.aborted */
    sleep(ms: number, options?: TimerOptions): Promise<void> {
        const { promise, resolve } = Promise.withResolvers<void>()
        this.#schedule(setTimeout, resolve, ms, options, resolve)
        return promise
    }

    debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number, options?: TimerOptions) {
        let cancel: () => void = noop
        const debounced = (...args: A) => {
            cancel()
            cancel = this.timeout(() => fn(...args), ms, options)
        }
        return Object.assign(debounced, { cancel: () => cancel() })
    }

    override disposeAsync(): Promise<void> {
        if (this.#pending) {
            return this.#pending
        }
        if (this.disposed) {
            return Promise.resolve()
        }
        // 先记录 promise 再 abort，abort 监听器里重入时拿到的是同一个
        const { promise, resolve } = Promise.withResolvers<void>()
        this.#pending = promise.finally(() => {
            this.#pending = undefined
        })
        this.#controller.abort()
        resolve(this.#teardown())
        return this.#pending
    }

    override[Symbol.asyncDispose](): Promise<void> {
        return this.disposeAsync()
    }

    override move(): never {
        throw new TypeError(`Scope.move() is not supported`)
    }

    async #teardown(): Promise<void> {
        // 借助原生栈完成 LIFO 执行与 SuppressedError 聚合
        const stack = new AsyncDisposableStack()
        // 清理当前实例自身的释放栈（最先注册，最后执行：子作用域先于自身资源释放）
        // * 也就是你通过 this.defer()、this.use()、this.adopt() 注册的资源「在数据槽中」
        // 1. 不可换成 this.disposeAsync()：它会返回尚未完成的 #pending，造成自己等自己
        // 2. 必须用箭头函数：直接传 super.disposeAsync 会丢失 this，调用时抛 TypeError
        // 3. super 按代码所在的类解析：子类实例执行到这里，调用的仍是
        //    AsyncDisposableStack.prototype.disposeAsync.call(this) this 是该子类实例

        stack.defer(() => super.disposeAsync())
        for (const child of this.#children) {
            stack.defer(() => child.disposeAsync())
        }
        try {
            await stack.disposeAsync()
        } finally {
            if (this.#parent) {
                this.#parent.#children.delete(this)
            }
        }
    }

    /**
     * 定时器的唯一实现。结束或取消时立即摘除监听器，
     * 不向释放栈追加条目，因此长期运行也不会累积。
     */
    #schedule(
        set: typeof setTimeout | typeof setInterval,
        callback: () => void,
        ms: number,
        { unref = false }: TimerOptions = {},
        onAbort: () => void = noop,
    ): () => void {
        if (this.signal.aborted) {
            onAbort()
            return noop
        }
        const cancel = () => {
            // clearTimeout 同样能清除 interval
            clearTimeout(timer)
            this.signal.removeEventListener(`abort`, abort)
        }
        const abort = () => {
            cancel()
            onAbort()
        }
        const timer = set(() => {
            if (set === setTimeout) {
                cancel()
            }
            callback()
        }, ms)

        if (unref) {
            timer?.unref?.()
        }
        this.signal.addEventListener(`abort`, abort, { once: true })
        return cancel
    }
}

export const createScope = (name?: string): Scope => new Scope(undefined, name)

// ===============================================================================

export interface DisposeErrorContext {
    readonly phase: `react-unmount` | `signal` | `app-exit` | `manual`
    readonly scope?: Scope
}

export type DisposeErrorSink = (error: unknown, context: DisposeErrorContext) => void

// 挂在 globalThis 上，使模块的多份副本共享同一个 sink{接收器}
const SINK_KEY: unique symbol = Symbol.for(`@scope/disposeErrorSink`)
const host = globalThis as typeof globalThis & { [SINK_KEY]?: { sink: DisposeErrorSink } }
const registry = (host[SINK_KEY] ??= {
    sink: (error, { phase, scope }) => {
        console.error(`[scope dispose error] phase=${phase} scope=${scope?.name ?? `?`}`, error)
    },
})

export function setDisposeErrorSink(sink: DisposeErrorSink): void {
    registry.sink = sink
}

/** 供 fire-and-forget 场景使用，永不抛出 */
export function reportDisposeError(error: unknown, context: DisposeErrorContext): void {
    try {
        registry.sink(error, context)
    } catch {
        // 上报失败不能打断清理流程
    }
}

/** 为任意对象附加释放协议，dispose 最多执行一次 */
export function disposable<T extends object>(value: T, dispose: (value: T) => Promise<void>): T & AsyncDisposable
export function disposable<T extends object>(value: T, dispose: (value: T) => void): T & Disposable
export function disposable<T extends object>(value: T, dispose: (value: T) => unknown): T {
    let released = false
    let result: unknown
    const release = () => {
        if (!released) {
            released = true
            result = dispose(value)
        }
        return result
    }
    return Object.assign(value, {
        [Symbol.dispose]() {
            const pending = release()
            if (pending instanceof Promise) {
                pending.catch((error) => reportDisposeError(error, { phase: `manual` }))
            }
        },
        async [Symbol.asyncDispose]() {
            await release()
        },
    })
}

// ===============================================================================

export class ContextKey<T> {
    constructor(
        readonly name: string,
        readonly fallback?: T,
    ) { }
}

/** 在 Scope 之上增加沿父链查找的上下文值 */
export class ContextScope extends Scope {
    readonly #values = new Map<ContextKey<unknown>, unknown>()
    readonly #outer?: ContextScope

    constructor(outer?: ContextScope, name?: string) {
        super(outer, name)
        this.#outer = outer
    }

    set<T>(key: ContextKey<T>, value: T): this {
        this.#values.set(key, value)
        return this
    }

    get<T>(key: ContextKey<T>): T | undefined {
        if (this.#values.has(key)) {
            return this.#values.get(key) as T
        }
        return this.#outer ? this.#outer.get(key) : key.fallback
    }
}

export type Task<T> = () => Generator<unknown, T, unknown>

let current: ContextScope | undefined

/** 只在任务的同步执行片段内有效 */
export function useScope(): ContextScope {
    if (!current) {
        throw new ReferenceError(`useScope() called outside of a task`)
    }
    return current
}

/** 同步地在指定上下文中执行 fn */
export function runIn<R>(scope: ContextScope, fn: () => R): R {
    const previous = current
    current = scope
    try {
        return fn()
    } finally {
        current = previous
    }
}

/** 绑定当前上下文，用于事件监听、定时器等回调 */
export function bind<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
    const scope = useScope()
    return (...args) => runIn(scope, () => fn(...args))
}

/** 带类型的等待：const user = yield* wait(fetchUser()) */
export function* wait<T>(value: T): Generator<unknown, Awaited<T>, unknown> {
    return (yield value) as Awaited<T>
}

/** 在 parent 的子作用域中运行任务，结束后自动释放 */
export async function spawn<T>(parent: ContextScope, task: Task<T>): Promise<T> {
    await using scope = parent.child()
    const iterator = runIn(scope, task)
    let step = runIn(scope, () => iterator.next())
    while (!step.done) {
        try {
            const value = await abortable(step.value, scope.signal)
            step = runIn(scope, () => iterator.next(value))
        } catch (error) {
            step = runIn(scope, () => iterator.throw(error))
        }
    }
    return step.value
}

/** 中止时立即以 signal.reason 拒绝（底层操作需自行接收 signal 才会真正停止） */
function abortable(value: unknown, signal: AbortSignal): Promise<unknown> {
    const { promise, resolve, reject } = Promise.withResolvers<unknown>()
    const abort = () => reject(signal.reason)
    if (signal.aborted) {
        abort()
    } else {
        signal.addEventListener(`abort`, abort, { once: true })
    }
    Promise.resolve(value).then(resolve, reject).finally(() => signal.removeEventListener(`abort`, abort))
    return promise
}