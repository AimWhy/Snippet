class SlidingWindow {
    constructor(functions, windowSize, { maxRetries = 3, retryDelay = 1000 } = {}) {
        this.functions = functions;
        this.windowSize = windowSize;
        this.window = {
            start: 0,
            end: windowSize - 1,
        }
        this.results = [];
        this.currentPromise = Promise.resolve();
        this.maxRetries = maxRetries;
        this.retryDelay = retryDelay;
    }

    sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    async exec(func, index, attempt = 1) {
        try {
            const result = await func();
            this.results[index] = result;
            console.log(index, 'success');
        } catch (error) {
            console.log(index, 'error', error.message, '第', attempt, '次');
            if (attempt >= this.maxRetries) {
                this.results[index] = { error: error.message };
                return;
            }
            await this.sleep(this.retryDelay);
            return this.exec(func, index, attempt + 1);
        }
    }

    add(func) {
        this.functions.push(func);
    }

    async run() {
        if (!this.promises) {
            this.promises = this.functions.slice(this.window.start, this.window.end + 1)
                .map((func, index) => this.exec(func, this.window.start + index));
        }

        if (this.promises.length === 0) {
            return;
        };
        console.log(this.window);

        this.currentPromise = this.promises[0];

        await this.currentPromise;

        this.promises.shift();

        this.window.start++;
        this.window.end++;


        if (this.window.end < this.functions.length) {
            this.promises.push(this.exec(this.functions[this.window.end], this.window.end));
        }

        await this.run();
    }
}



new SlidingWindow([
    () => new Promise((resolve, reject) => setTimeout(() => {
        Math.random() > 0.5 ? resolve('1') : reject(new Error('1 error'));
    }, 1000)),
    () => new Promise((resolve, reject) => setTimeout(() => {
        Math.random() > 0.5 ? resolve('2') : reject(new Error('2 error'));
    }, 1000)),
    () => new Promise((resolve, reject) => setTimeout(() => {
        Math.random() > 0.5 ? resolve('3') : reject(new Error('3 error'));
    }, 1000)),
    () => new Promise((resolve, reject) => setTimeout(() => {
        Math.random() > 0.5 ? resolve('4') : reject(new Error('4 error'));
    }, 1000)),
    () => new Promise((resolve, reject) => setTimeout(() => {
        Math.random() > 0.5 ? resolve('5') : reject(new Error('5 error'));
    }, 1000)),
], 2).run();


const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
collator.compare('4-2-33-41-5', '2-44-87-9');

换个思路:只记 3 个问题 + 1 个万能模板
把 Collator 想成一个"裁判", 你只需要回答 3 个问题
问题	对应参数	常用答案
① 按哪国规矩排 ? locales	'zh' 'en' 'de', 或 undefined
② 什么差异我在乎 ? sensitivity	见下方"在乎表"
③ 排序有什么特殊要求 ? numeric / caseFirst	数字按值、大写在前

其余 usage、ignorePunctuation、collation、localeMatcher 属于冷门选项, 用到时再查。

sensitivity: 只看名字就能记

用 a á A 三个字符来想, 名字就是"我在乎什么":

值	在乎重音 á ? 在乎大小写 A ? 一句话
base	❌	❌	啥都不在乎, 只看字母
accent	✅	❌	只在乎重音
case	❌	✅	只在乎大小写
variant	✅	✅	啥都在乎(默认)

最常用的就两个:

忽略大小写 → accent
全忽略(搜索用)→ base
两个"排序特殊要求", 各用一个例子记
js
// numeric:数字当数字看 (file2 < file10)
['file10', 'file2'].sort(new Intl.Collator(undefined, { numeric: true }).compare)
// → ['file2','file10']

// caseFirst:大小写谁在前
new Intl.Collator('en', { caseFirst: 'upper' })  // A 在 a 前
冷门选项: 一句话打发
参数	一句话
usage	排序 or 搜索, 默认排序, 不用管
ignorePunctuation	忽略标点空格, a - b = ab
collation	中文才可能用: 'zh-u-co-pinyin' 拼音、'zh-u-co-stroke' 笔画
localeMatcher	永远不用改
万能模板(90 % 场景直接抄)
js
// 通用:自然排序 + 忽略大小写和重音
const collator = new Intl.Collator(undefined, {
    numeric: true,
    sensitivity: 'base',
});

arr.sort(collator.compare);

中文列表按拼音:

js
new Intl.Collator('zh-CN', { numeric: true })
最终只需背这一行

numeric 管数字, sensitivity 管差异, locales 管语言, 其余用到再查。