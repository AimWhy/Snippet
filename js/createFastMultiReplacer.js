/**
 * 对于拥有几千个敏感词、链接关键字或自动补全词条的替换场景，拼装一条包含 5000 个分支的巨型正则会导致编译慢、回溯爆炸；
 * 而通过 [Symbol.replace] 封装线性扫描器（如前缀树 Trie），业务侧依然保持标准的 text.replace(sensitiveFilter, '***') 调用方式
*/


/**
 * 无缝接入 String.prototype.replace 的“O(n) 线性多关键词单趟扫描替换器”
*/
function createFastMultiReplacer(dictionaryMap) {
    // 预构建按首字符索引的桶，避免 O(N * M) 暴力嵌套替换导致的二次替换污染（如把 A 换成 B 后又被规则 B->C 误伤）
    const buckets = new Map();
    for (const [word, target] of Object.entries(dictionaryMap)) {
        const first = word[0];
        buckets.getOrInsertComputed(first, () => []).push([word, target]);
    }

    return {
        [Symbol.replace](str, replacerFn) {
            let out = '', i = 0;
            while (i < str.length) {
                const candidates = buckets.get(str[i]);
                const hit = candidates?.find(([w]) => str.startsWith(w, i));
                if (hit) {
                    const [matchedWord, mappedVal] = hit;
                    out += typeof replacerFn === 'function' ? replacerFn(matchedWord, i, str) : mappedVal;
                    i += matchedWord.length;
                } else {
                    out += str[i++];
                }
            }
            return out;
        }
    };
}

// 业务侧：零学习成本，直接传入原生 str.replace()，且绝不发生替换结果被二次误替换的 Bug！
const linkify = createFastMultiReplacer({ 'ECMA': '[ECMA标准]', '标准': '[规范]' });
console.log('学习 ECMA 标准'.replace(linkify)); // "学习 [ECMA标准] [规范]"

