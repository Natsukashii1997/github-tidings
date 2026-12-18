// 白雾外壳的背景：ascii-sharks（MIT，见 sharks-LICENSE.txt）画在 #sea 上，样式里反色成白底灰鲨鱼（同定稿原型 r2.js 的 sharks）。
// 没登录时点了要登录才能做的事（收藏、投票等，接口回 401，#127）：去登录页，登录后回到这一页（含锚点）。
window.gcToLogin = () => location.assign(`/login?next=${encodeURIComponent(location.pathname + location.search + location.hash)}`);

new window.AsciiSharks.OceanEngine(document.getElementById('sea'), ['greathammer', 'nurse', 'mako', 'classic'].map((kind, i) => ({ kind, size: 1 - i * 0.1 })));
