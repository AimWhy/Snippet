export type Off = Disposable & (() => void)
export type AsyncOff = AsyncDisposable & (() => Promise<void>)

function toOff(stack: DisposableStack): Off {
    const run = () => stack.dispose()
    return Object.assign(run, { [Symbol.dispose]: run })
}

function toAsyncOff(stack: AsyncDisposableStack): AsyncOff {
    const run = () => stack.disposeAsync()
    return Object.assign(run, { [Symbol.asyncDispose]: run })
}

export function off(fn: () => void): Off {
    const stack = new DisposableStack()
    stack.defer(fn)
    return toOff(stack)
}

export function asyncOff(fn: () => Promise<void>): AsyncOff {
    const stack = new AsyncDisposableStack()
    stack.defer(fn)
    return toAsyncOff(stack)
}

export function moveOff(stack: DisposableStack): Off
export function moveOff(stack: AsyncDisposableStack): AsyncOff
export function moveOff(stack: DisposableStack | AsyncDisposableStack): Off | AsyncOff
export function moveOff(stack: DisposableStack | AsyncDisposableStack): Off | AsyncOff {
    const moved = stack.move()
    return moved instanceof AsyncDisposableStack ? toAsyncOff(moved) : toOff(moved)
}

export function moveInto<X extends object>(stack: DisposableStack, object: X): Disposable & X
export function moveInto<X extends object>(stack: AsyncDisposableStack, object: X): AsyncDisposable & X
export function moveInto<X extends object>(stack: DisposableStack | AsyncDisposableStack, object: X) {
    // 必须提前检查：否则 move() 抛错时 object 已被修改
    if (stack.disposed) {
        throw new ReferenceError(`stack is already disposed`)
    }

    const [wrapper, key, otherKey] = stack instanceof AsyncDisposableStack
        ? [new AsyncDisposableStack(), Symbol.asyncDispose, Symbol.dispose]
        : [new DisposableStack(), Symbol.dispose, Symbol.asyncDispose]

    // Reflect.get 对非对象会直接抛 TypeError，无需另行校验
    if (Reflect.get(object, otherKey) != null) {
        throw new TypeError(`object already implements ${String(otherKey)}`)
    }

    const prev: (() => void) | null | undefined = Reflect.get(object as object, key)
    if (prev != null) {
        // 先登记，LIFO 下最后执行；prev 不是函数时这里抛 TypeError
        wrapper.defer(prev.bind(object))
    }

    // 先挂载、后转移：defineProperty 失败时，原 stack 的资源不受影响
    Object.defineProperty(object, key, {
        value: wrapper instanceof AsyncDisposableStack ? () => wrapper.disposeAsync() : () => wrapper.dispose(),
        configurable: true,
        writable: true,
    })
    wrapper.defer(moveOff(stack))

    return object
}


//================================ 测试用例 ============================================

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

function tracked() {
    const log: string[] = []
    const push = (name: string) => () => { log.push(name) }
    return { log, push }
}

const fail = (message: string) => () => { throw new Error(message) }

describe(`off / asyncOff`, () => {
    test(`手动调用与 dispose 合计只执行一次`, () => {
        const { log, push } = tracked()
        const dispose = off(push(`a`))
        dispose()
        dispose()
        dispose[Symbol.dispose]()
        assert.deepEqual(log, [`a`])
    })

    test(`支持 using`, () => {
        const { log, push } = tracked()
        {
            using _ = off(push(`a`))
            assert.deepEqual(log, [])
        }
        assert.deepEqual(log, [`a`])
    })

    test(`支持 await using，且只执行一次`, async () => {
        const { log, push } = tracked()
        {
            await using dispose = asyncOff(async () => push(`a`)())
            await dispose()
        }
        assert.deepEqual(log, [`a`])
    })

    test(`同步抛错转为 rejected Promise`, async () => {
        await assert.rejects(asyncOff(fail(`x`))(), { message: `x` })
    })

    test(`释放进行中再次调用不会等待（已知限制）`, async () => {
        const { promise, resolve } = Promise.withResolvers<void>()
        let done = false
        const dispose = asyncOff(async () => {
            await promise
            done = true
        })
        const first = dispose()
        await dispose()
        assert.equal(done, false)
        resolve()
        await first
        assert.equal(done, true)
    })
})

describe(`moveOff`, () => {
    test(`转移所有权，按 LIFO 释放`, () => {
        const { log, push } = tracked()
        const stack = new DisposableStack()
        stack.defer(push(`a`))
        stack.defer(push(`b`))
        const dispose = moveOff(stack)
        assert.equal(stack.disposed, true)
        assert.deepEqual(log, [])
        dispose()
        assert.deepEqual(log, [`b`, `a`])
    })

    test(`异步 stack 返回 AsyncOff`, async () => {
        const { log, push } = tracked()
        const stack = new AsyncDisposableStack()
        stack.defer(push(`a`))
        const dispose = moveOff(stack)
        assert.equal(Symbol.asyncDispose in dispose, true)
        await dispose()
        assert.deepEqual(log, [`a`])
    })

    test(`已释放的 stack 抛 ReferenceError`, () => {
        const stack = new DisposableStack()
        stack.dispose()
        assert.throws(() => moveOff(stack), ReferenceError)
    })
})

describe(`moveInto`, () => {
    test(`返回原对象，先释放 stack 再调用原方法，保留 this`, () => {
        const { log, push } = tracked()
        const stack = new DisposableStack()
        stack.defer(push(`moved`))
        const target = { name: `prev`, [Symbol.dispose]() { log.push(this.name) } }
        const result = moveInto(stack, target)
        assert.equal(result, target)
        result[Symbol.dispose]()
        result[Symbol.dispose]()
        assert.deepEqual(log, [`moved`, `prev`])
    })

    test(`多次挂载，后挂载的先释放`, async () => {
        const { log, push } = tracked()
        const target = {}
        const [first, second] = [new AsyncDisposableStack(), new AsyncDisposableStack()]
        first.defer(push(`first`))
        second.defer(push(`second`))
        moveInto(first, target)
        await moveInto(second, target)[Symbol.asyncDispose]()
        assert.deepEqual(log, [`second`, `first`])
    })

    test(`两处抛错时聚合为 SuppressedError`, () => {
        const stack = new DisposableStack()
        stack.defer(fail(`moved`))
        const result = moveInto(stack, { [Symbol.dispose]: fail(`prev`) })
        assert.throws(() => result[Symbol.dispose](), (e: SuppressedError) =>
            e instanceof SuppressedError
            && e.error.message === `prev`
            && e.suppressed.message === `moved`)
    })

    const invalid: [string, object][] = [
        [`冻结对象`, Object.freeze({})],
        [`已实现另一种协议`, { [Symbol.asyncDispose]() { } }],
        [`原属性不是函数`, { [Symbol.dispose]: 1 }],
    ]
    for (const [name, target] of invalid) {
        test(`${name}：抛 TypeError，stack 资源保留`, () => {
            const { log, push } = tracked()
            const stack = new DisposableStack()
            stack.defer(push(`a`))
            assert.throws(() => moveInto(stack, target), TypeError)
            assert.equal(stack.disposed, false)
            stack.dispose()
            assert.deepEqual(log, [`a`])
        })
    }

    test(`非对象抛 TypeError`, () => {
        assert.throws(() => moveInto(new DisposableStack(), 1 as never), TypeError)
    })

    test(`stack 已释放时不修改对象`, () => {
        const stack = new DisposableStack()
        stack.dispose()
        const target = {}
        assert.throws(() => moveInto(stack, target), ReferenceError)
        assert.equal(Symbol.dispose in target, false)
    })
})
