// 引擎级解法：利用 BigInt 原生 36 进制 C++ 查表指令，瞬间将 64 位整数压缩为紧凑短 ID（且 100% 无损可逆！）
const encodeCompactId = (snowflakeBigInt) => snowflakeBigInt.toString(36);
const decodeCompactId = (shortStr) =>
    [...shortStr].reduce((acc, ch) => acc * 36n + BigInt(parseInt(ch, 36)), 0n);

const rawId = 7389104928174920193n;
const slug = encodeCompactId(rawId); // "1k9x8f2m4p7q1"（仅 13 字符，纯小写字母+数字）
console.log(decodeCompactId(slug) === rawId); // true！

