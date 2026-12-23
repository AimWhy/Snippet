```css
/* 1. 声明纸张规格与页边距（可选叠加 @bottom-right 输出原生页码） */
@page {
  size: A4 portrait;
  margin: 14mm 12mm;
}

@media print {
  /* 保留背景色与状态徽章，不被浏览器默认漂白 */
  * {
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }

  /* 局部打印隔离：基于 :has() 隐藏无关导航与弹窗，且解除 SPA 壳层高度/滚动裁剪 */
  html[data-printing] body :not([data-print-target], [data-print-target] *, :has([data-print-target])) {
    display: none !important;
  }
  html[data-printing],
  html[data-printing] :has([data-print-target]) {
    height: auto !important;
    overflow: visible !important;
  }

  /* 排版防截断：表格行与卡片不拦腰切断，标题不孤立留在页尾，表头跨页自动重复 */
  tr, .print-block { break-inside: avoid; }
  h1, h2, h3 { break-after: avoid; }
  thead { display: table-header-group; }
  tfoot { display: table-footer-group; }
  .no-print { display: none !important; }
}
```


```js
/**
 * 基于浏览器原生排版引擎的矢量 PDF 导出原语
 * - 临时覆写 document.title 作为浏览器默认保存文件名，结束后自动还原
 * - 自动展开目标区域内折叠的 <details>，并等待字体与两帧布局稳定后唤起打印
 */
export async function exportPdf(target, { title, beforePrint, afterPrint } = {}) {
  const prevTitle = document.title;
  const closedDetails = [...target.querySelectorAll('details:not([open])')];

  const cleanup = () => {
    target.removeAttribute('data-print-target');
    document.documentElement.removeAttribute('data-printing');
    if (title) document.title = prevTitle;
    for (const el of closedDetails) el.open = false;
    afterPrint?.();
  };

  try {
    document.documentElement.setAttribute('data-printing', '');
    target.setAttribute('data-print-target', '');
    if (title) document.title = title;
    for (const el of closedDetails) el.open = true;

    await beforePrint?.();
    await document.fonts?.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

    window.addEventListener('afterprint', cleanup, { once: true });
    window.print();
  } catch (err) {
    cleanup();
    throw err;
  }
}
```

```js
const reportEl = document.querySelector('#invoice-sheet');

// 1. 点击按钮导出指定报表（自动以 title 作为默认 PDF 文件名）
exportBtn.addEventListener('click', () => {
  exportPdf(reportEl, {
    title: `财务对账单_${invoiceNo}`,
    // 打印前按需展开分页表格或让图表按纸张宽度重绘
    beforePrint: () => chart.resize(),
    afterPrint: () => chart.resize(),
  });
});

// 2. 同时兜底用户直接按 Ctrl+P / Cmd+P 的场景
const controller = new AbortController();
window.addEventListener('beforeprint', () => expandAllPanels(), { signal: controller.signal });
window.addEventListener('afterprint', () => restoreAllPanels(), { signal: controller.signal });
```

```html
<section id="invoice-sheet">
  <header class="print-block">
    <h1>2026 年 Q4 结算单</h1>
    <button class="no-print" id="export-btn">导出 PDF</button>
  </header>

  <table>
    <thead><tr><th>项目</th><th>金额</th></tr></thead>
    <tbody>
      <!-- 跨页时表头自动重复，每一行 tr 不会被拦腰截断 -->
      <tr><td>云服务订阅</td><td>¥12,800.00</td></tr>
    </tbody>
  </table>
</section>
```