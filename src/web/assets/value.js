// Server and browser share this strict presentation contract. Keep this file
// usable as a classic script so it can be served without a bundler.
(() => {
  function present(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new TypeError('present() 只接受有限数字');
    }
    return Object.freeze({ value });
  }

  function missing(reason) {
    if (typeof reason !== 'string' || !reason.trim()) {
      throw new TypeError('missing() 需要非空原因');
    }
    return Object.freeze({ missing: reason });
  }

  function isMissing(input) {
    return Boolean(input && typeof input === 'object'
      && Object.keys(input).length === 1
      && Object.hasOwn(input, 'missing')
      && typeof input.missing === 'string'
      && input.missing.trim());
  }

  function render(input, formatter) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new TypeError('render() 只接受 { value } 或 { missing }');
    }
    const keys = Object.keys(input);
    if (keys.length !== 1) throw new TypeError('render() 只接受一个字段');
    if (Object.hasOwn(input, 'missing')) {
      if (typeof input.missing !== 'string' || !input.missing.trim()) {
        throw new TypeError('render() 的 missing 必须是非空原因');
      }
      return input.missing;
    }
    if (!Object.hasOwn(input, 'value') || typeof input.value !== 'number' || !Number.isFinite(input.value)) {
      throw new TypeError('render() 的 value 必须是有限数字');
    }
    if (typeof formatter !== 'function') throw new TypeError('render() 需要数字格式化函数');
    return String(formatter(input.value));
  }

  globalThis.TidingsValue = Object.freeze({ present, missing, render, isMissing });
})();
