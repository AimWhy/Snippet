type PrimitiveMap = {
    string: string;
    number: number;
    boolean: boolean;
    function: Function;
    object: object;
};
type PrimitiveType = keyof PrimitiveMap;
type ValidatorFn<T = unknown> = (value: unknown) => boolean;
type Validator<T = unknown> = PrimitiveType | ValidatorFn<T>;

type ContextKey<T> = symbol & { readonly __type?: T };
type ContextEntries<T extends unknown[]> = {
    [K in keyof T]: readonly [ContextKey<T[K]>, NoInfer<T[K]>];
};

// ES2023+ 支持非注册 Symbol 作为 WeakMap 键，避免内存泄漏
const validators = new WeakMap<WeakKey, Validator>();

// 重载：传基础类型名可自动推导 T；传校验函数或不传则支持显式泛型
export function createKey<K extends PrimitiveType>(
    desc: string,
    validator: K
): ContextKey<PrimitiveMap[K]>;
export function createKey<T>(
    desc: string,
    validator?: ValidatorFn<T>
): ContextKey<T>;
export function createKey<T>(
    desc: string,
    validator?: Validator<T>
): ContextKey<T> {
    const key = Symbol(desc) as ContextKey<T>;
    if (validator !== undefined) {
        validators.set(key as unknown as WeakKey, validator);
    }
    return key;
}

const assertValid = (key: symbol, value: unknown): void => {
    const rule = validators.get(key as unknown as WeakKey);
    if (rule === undefined) return; // 未注册校验器，放行任意值

    const valid =
        typeof rule === 'string'
            ? rule === 'object'
                ? value !== null && typeof value === 'object'
                : typeof value === rule
            : rule(value);

    if (!valid) {
        throw new TypeError(
            `[Context] Invalid value for key "${key.description ?? 'anonymous'}"`
        );
    }
};

export interface Context {
    get<T>(key: ContextKey<T>): T | undefined;
    with<T>(key: ContextKey<T>, value: T): Context;
    with<T extends unknown[]>(...entries: ContextEntries<T>): Context;
}

const createContext = (store: Record<symbol, unknown>): Context => ({
    get: (key) => store[key] as any,
    with(...args: any[]): Context {
        const next = Object.create(store);
        if (typeof args[0] === 'symbol') {
            assertValid(args[0], args[1]);
            next[args[0]] = args[1];
        } else {
            for (const [k, v] of args) {
                assertValid(k, v);
                next[k] = v;
            }
        }
        return createContext(next);
    },
});

export const rootContext = createContext(Object.create(null));



// 1. 传基础类型名：自动推导为 ContextKey<string>，运行时校验 typeof === 'string'
const TraceId = createKey('traceId', 'string');

// 2. 传校验函数：支持 instanceof、范围检查或接入 Zod/Valibot
const Signal = createKey<AbortSignal>('signal', (v) => v instanceof AbortSignal);
const Timeout = createKey<number>('timeout', (v) => typeof v === 'number' && v > 0);

// 3. 不传校验器：任意值，不写入 WeakMap，零校验开销
const Meta = createKey<Record<string, unknown>>('meta');

// 正常派生
const ctx = rootContext.with(
    [TraceId, 'req-9527'],
    [Signal, new AbortController().signal],
    [Timeout, 3000],
    [Meta, { region: 'ap-northeast-1' }]
);

// 运行时拦截（即使绕过 TS 类型检查或传入外部不可信数据）
ctx.with(Timeout, -1); // TypeError: [Context] Invalid value for key "timeout"





type EventMap = Record<string, unknown>;
export function createEventBus<E extends EventMap>() {
    const target = new EventTarget();

    return {
        on<K extends keyof E & string>(
            type: K,
            listener: (payload: E[K]) => void,
            options?: AddEventListenerOptions
        ) {
            const handler = (e: Event) => listener((e as CustomEvent<E[K]>).detail);
            target.addEventListener(type, handler, options);
            // 保留手动解绑作为兜底，但推荐通过 options.signal 自动回收
            return () => target.removeEventListener(type, handler, options);
        },

        emit<K extends keyof E & string>(
            type: K,
            ...args: E[K] extends void ? [] : [payload: E[K]]
        ) {
            target.dispatchEvent(new CustomEvent(type, { detail: args[0] }));
        },
    };
}

// 1. 集中声明事件契约（支持无载荷的 void 事件）
type AppEvents = {
    'user:login': { id: string; name: string };
    'user:logout': void;
};

const bus = createEventBus<AppEvents>();

// 2. 绑定生命周期 signal（如组件卸载、请求中止）
const ac = new AbortController();

bus.on('user:login', (user) => {
    throw new Error(`监听器 A 异常: ${user.name}`);
}, { signal: ac.signal });

bus.on('user:login', (user) => {
    // 异常隔离：监听器 A 抛错不会阻断此处执行
    console.log('监听器 B 正常收到:', user.id);
}, { signal: ac.signal });

// 3. 强类型触发
bus.emit('user:login', { id: 'u-1', name: 'Alice' });
bus.emit('user:logout'); // void 事件无需传第二个参数

// 4. 作用域销毁：一行代码批量解绑该作用域下的所有监听器，零泄漏
ac.abort();

