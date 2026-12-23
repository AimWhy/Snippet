const canBeHeldWeakly = (key) => Object(key) === key || (typeof key === `symbol` && Symbol.keyFor(key) === undefined);
for (const Collection of [Map, WeakMap]) {
  const proto = Collection.prototype;
  const methods = {
    getOrInsert(key, defaultValue) {
      if (!this.has(key)) {
        this.set(key, defaultValue);
      }
      return this.get(key);
    },
    getOrInsertComputed(key, callback) {
      if (typeof callback !== `function`) {
        throw new TypeError(`callback must be a function`);
      }
      if (this.has(key)) {
        return this.get(key);
      }
      // 非法的弱键需在执行回调前报错
      if (Collection === WeakMap && !canBeHeldWeakly(key)) {
        throw new TypeError(`Invalid value used as weak map key`);
      }
      // 与规范一致：-0 归一化为 +0
      const value = callback(key === 0 ? 0 : key);
      this.set(key, value);
      return value;
    },
  };
  for (const [name, value] of Object.entries(methods)) {
    if (!Object.hasOwn(proto, name)) {
      // 与原生方法一致：可写、可配置、不可枚举
      Object.defineProperty(proto, name, { value, writable: true, configurable: true });
    }
  }
}
var Isolation;
(function (Isolation) {
  Isolation[Isolation["ReadCommitted"] = 0] = "ReadCommitted";
  Isolation[Isolation["RepeatableReads"] = 1] = "RepeatableReads";
})(Isolation || (Isolation = {}));
/**
 * 通用事务基类：写操作先缓冲在本地，读操作优先读取本地写入。
 * 子类实现 fetch，并基于 writes / reads 实现提交逻辑。
 */
export class BaseTransaction {
  constructor(isolation = Isolation.RepeatableReads) {
    this.isolation = isolation;
    this.writes = new Map();
    this.reads = new Map();
  }
  /** 键的唯一标识。Map、Set 等无法被 JSON 序列化的键需覆盖此方法 */
  keyOf(key) {
    return JSON.stringify(key);
  }
  get(key) {
    const id = this.keyOf(key);
    const write = this.writes.get(id);
    if (write) {
      return Promise.resolve(write.value);
    }
    if (this.isolation === Isolation.ReadCommitted) {
      return this.fetch(key);
    }
    // 缓存 Promise 以合并并发读取，失败时移除以便重试
    return this.reads.getOrInsertComputed(id, () => this.fetch(key).catch((error) => {
      this.reads.delete(id);
      throw error;
    }));
  }
  put(key, value) {
    this.writes.set(this.keyOf(key), { key, value });
  }
  delete(key) {
    this.writes.set(this.keyOf(key), { key, value: undefined });
  }
  /** 原值写回。不会覆盖事务内已有的写入或删除 */
  async touch(key) {
    const value = await this.get(key);
    // 在 await 之后判断，避免覆盖读取期间发生的写入
    if (this.writes.has(this.keyOf(key))) {
      return;
    }
    if (value === undefined) {
      throw new Error(`Cannot touch a missing key: ${this.keyOf(key)}`);
    }
    this.put(key, value);
  }
  /** 供子类适配带选项的请求时，拦截事务内不支持的选项 */
  assertNoOption(action, options, ...keys) {
    const unsupported = keys.find(key => options[key] !== undefined);
    if (unsupported !== undefined) {
      throw new Error(`\`${String(unsupported)}\` is not supported in ${action} requests within transactions`);
    }
  }
}
/** 带版本号的内存存储。删除后保留版本号，避免“删除后重建”漏判冲突 */
export class VersionedStore {
  #data = new Map();
  read(key) {
    return this.#data.get(key) ?? { value: undefined, version: 0 };
  }
  /** 全部版本匹配才写入。方法内没有 await，因此是原子的 */
  compareAndWrite(expected, writes) {
    for (const [key, version] of expected) {
      if (this.read(key).version !== version) {
        return false;
      }
    }
    for (const { key, value } of writes) {
      this.#data.set(key, { value, version: this.read(key).version + 1 });
    }
    return true;
  }
}
export class ConflictError extends Error {
  constructor() {
    super(...arguments);
    this.name = `ConflictError`;
  }
}
export class MemoryTransaction extends BaseTransaction {
  #versions = new Map();
  constructor(store, isolation) {
    super(isolation);
    this.store = store;
  }
  keyOf(key) {
    return key;
  }
  async fetch(key) {
    const { value, version } = this.store.read(key);
    // ReadCommitted 不做读冲突检测
    if (this.isolation === Isolation.RepeatableReads) {
      this.#versions.set(key, version);
    }
    return value;
  }
  /** 一个实例只应提交一次 */
  commit() {
    if (!this.store.compareAndWrite(this.#versions, this.writes.values())) {
      throw new ConflictError(`Transaction conflict`);
    }
  }
}
/** 执行并提交事务，冲突时用新实例重试。work 可能执行多次，应避免外部副作用 */
export async function runTransaction(store, work, maxAttempts = 3) {
  for (let attempt = 1; ; attempt++) {
    const tx = new MemoryTransaction(store); // pull 最新
    const result = await work(tx);
    try {
      tx.commit();
      return result;
    }
    catch (error) {
      if (!(error instanceof ConflictError) || attempt >= maxAttempts) {
        throw error;
      }
    }
  }
}
// =========================== 测试 =================================
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
describe(`MemoryTransaction`, () => {
  let store;
  const begin = (isolation) => new MemoryTransaction(store, isolation);
  const write = (key, value) => {
    const tx = begin();
    tx.put(key, value);
    tx.commit();
  };
  beforeEach(() => {
    store = new VersionedStore();
    write(`a`, 100);
    write(`b`, 0);
  });
  it(`提交前写入仅自己可见`, async () => {
    const tx = begin();
    tx.put(`a`, 1);
    assert.equal(await tx.get(`a`), 1);
    assert.equal(store.read(`a`).value, 100);
    tx.commit();
    assert.equal(store.read(`a`).value, 1);
  });
  it(`删除后读取为 undefined，touch 不会复活`, async () => {
    const tx = begin();
    tx.delete(`a`);
    await tx.touch(`a`);
    assert.equal(await tx.get(`a`), undefined);
    tx.commit();
    assert.equal(store.read(`a`).value, undefined);
  });
  it(`RepeatableReads：重复读结果一致，提交时发现冲突`, async () => {
    const tx = begin();
    assert.equal(await tx.get(`a`), 100);
    write(`a`, 50);
    assert.equal(await tx.get(`a`), 100);
    tx.put(`b`, 100);
    assert.throws(() => tx.commit(), ConflictError);
    assert.equal(store.read(`b`).value, 0);
  });
  it(`ReadCommitted：读到最新值，不检测冲突`, async () => {
    const tx = begin(Isolation.ReadCommitted);
    assert.equal(await tx.get(`a`), 100);
    write(`a`, 50);
    assert.equal(await tx.get(`a`), 50);
    tx.commit();
  });
  it(`touch 使并发读者冲突`, async () => {
    const reader = begin();
    await reader.get(`a`);
    const toucher = begin();
    await toucher.touch(`a`);
    toucher.commit();
    assert.throws(() => reader.commit(), ConflictError);
  });
  it(`touch 不覆盖读取期间的写入`, async () => {
    const tx = begin();
    const pending = tx.touch(`a`);
    tx.put(`a`, 7);
    await pending;
    assert.equal(await tx.get(`a`), 7);
  });
  it(`touch 不存在的键抛错`, async () => {
    await assert.rejects(begin().touch(`x`), /missing key/);
  });
  it(`并发转账经重试后总额正确`, async () => {
    const transfer = () => runTransaction(store, async (tx) => {
      const [from = 0, to = 0] = await Promise.all([tx.get(`a`), tx.get(`b`)]);
      tx.put(`a`, from - 10);
      tx.put(`b`, to + 10);
    });
    await Promise.all([transfer(), transfer()]);
    assert.equal(store.read(`a`).value, 80);
    assert.equal(store.read(`b`).value, 20);
  });
  it(`超过最大尝试次数后抛出冲突`, async () => {
    let attempts = 0;
    const task = runTransaction(store, async (tx) => {
      await tx.get(`a`);
      write(`a`, ++attempts);
    });
    await assert.rejects(task, ConflictError);
    assert.equal(attempts, 3);
  });
});
