/**
 * 原生表单关联自定义控件基类（Form-Associated Custom Elements）
 * - 无缝接入 FormData 收集、原生校验、fieldset 禁用继承、reset 与浏览器状态恢复
 * - 子类只需继承并调用 setValue()，彻底告别隐藏 <input> 补丁
 */
export class FormControlElement extends HTMLElement {
    static formAssociated = true;

    #internals = this.attachInternals();
    #value = '';

    get internals() { return this.#internals; }
    get form() { return this.#internals.form; }
    get name() { return this.getAttribute('name') ?? ''; }
    get value() { return this.#value; }
    set value(val) { this.setValue(val); }

    get validity() { return this.#internals.validity; }
    get validationMessage() { return this.#internals.validationMessage; }
    checkValidity() { return this.#internals.checkValidity(); }
    reportValidity() { return this.#internals.reportValidity(); }

    connectedCallback() {
        if (this.#value === '' && this.hasAttribute('value')) {
            this.#value = this.getAttribute('value');
        }
        this.setValue(this.#value);
    }

    /** 同步表单提交值与校验状态；传 null 时该字段不参与 FormData 提交 */
    setValue(value, state = value) {
        this.#value = value ?? '';
        this.#internals.setFormValue(value, state);
        this.validate();
        this.render?.();
    }

    /** 默认支持原生 required 校验；子类可重写以扩展正则、范围等业务规则 */
    validate() {
        const missing = this.hasAttribute('required') && !this.#value;
        this.#internals.setValidity(
            missing ? { valueMissing: true } : {},
            missing ? '请填写此项' : '',
            this.validationAnchor
        );
    }

    /** 自动响应自身 disabled 或外层 <fieldset disabled> 变更 */
    formDisabledCallback(disabled) {
        this.#internals.ariaDisabled = disabled ? 'true' : null;
        this.render?.();
    }

    /** 自动响应 form.reset()，回退至初始 HTML value 属性 */
    formResetCallback() {
        this.setValue(this.getAttribute('value') ?? '');
    }

    /** 自动响应浏览器前进/后退（bfcache）或自动填充的状态恢复 */
    formStateRestoreCallback(state) {
        this.setValue(state);
    }
}

class StarRating extends FormControlElement {
    constructor() {
        super();
        const root = this.attachShadow({ mode: 'open' });
        root.innerHTML = `<div part="group" role="radiogroup" tabindex="0"></div>`;
        this.group = root.firstElementChild;

        this.group.addEventListener('click', (e) => {
            const score = e.target.dataset?.score;
            if (!score || this.matches(':disabled')) return;
            this.setValue(score);
            this.dispatchEvent(new Event('change', { bubbles: true }));
        });
    }

    // 指定原生校验气泡的锚点元素（必须是 Shadow DOM 内可聚焦节点）
    get validationAnchor() { return this.group; }

    render() {
        const current = Number(this.value) || 0;
        const disabled = this.matches(':disabled') ? 'disabled' : '';
        this.group.innerHTML = [1, 2, 3, 4, 5]
            .map((n) => `<button type="button" data-score="${n}" ${disabled}>${n <= current ? '★' : '☆'}</button>`)
            .join('');
    }
}

customElements.define('star-rating', StarRating);

/*
<form id="review-form">
  <fieldset>
    <star-rating name="rating" required></star-rating>
  </fieldset>
  <button type="submit">提交</button>
  <button type="reset">重置</button>
</form>

<script>
  const form = document.querySelector('#review-form');
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    // 未评分时浏览器自动拦截提交并弹出原生校验提示；评分后 FormData 直接取值
    console.log(Object.fromEntries(new FormData(form))); // { rating: "4" }
  });
</script>
*/
