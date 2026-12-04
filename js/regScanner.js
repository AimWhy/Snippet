
// 引擎级破局：前瞻断言宽度为 0，配合捕获组实现步长为 1 的原生正则滑动窗口！
const trigramScanner = /(?=(.{3}))/g;

const trigrams = Array.from('ECMAScript'.matchAll(trigramScanner), (m) => m[1]);
// 输出: ['ECM', 'CMA', 'MAS', 'ASc', 'Scr', 'cri', 'rip', 'ipt']，零手动游标计算！

