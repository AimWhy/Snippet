// 引擎级破局：将 Object.entries 包装为惰性 Iterator 管道，直接喂给 Object.fromEntries，零中间数组分配！
const invertAndFilterDict = (dict, predicate) =>
    Object.fromEntries(
        Iterator.from(Object.entries(dict))
            .filter(([k, v]) => predicate(k, v))
            .map(([k, v]) => [v, k])
    );

const statusCodes = { OK: 200, NOT_FOUND: 404, INTERNAL_ERR: 500 };
const errorCodeMap = invertAndFilterDict(statusCodes, (_, code) => code >= 400);
// 结果: { '404': 'NOT_FOUND', '500': 'INTERNAL_ERR' }

