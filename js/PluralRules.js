// 1. 编译底层 C++ 序数规则引擎（自动处理 1st, 2nd, 3rd, 11th, 21st 等所有边界例外）
const enOrdinal = new Intl.PluralRules('en-US', { type: 'ordinal' });
const suffixes = Object.freeze({ one: 'st', two: 'nd', few: 'rd', other: 'th' });

const formatRank = (n) => `${n}${suffixes[enOrdinal.select(n)]}`;

console.log([1, 2, 3, 11, 21, 102].map(formatRank));
// 输出: ['1st', '2nd', '3rd', '11th', '21st', '102nd']，零手写取模判断！

