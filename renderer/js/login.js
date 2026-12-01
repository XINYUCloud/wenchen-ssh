'use strict';

(function () {
  const api = window.wenchen;
  const $ = (id) => document.getElementById(id);
  const btns = [$('login-wenchen'), $('login-xgorb')];
  let busy = false;

  function setBusy(value) {
    busy = value;
    btns.forEach((btn) => {
      btn.disabled = value;
    });
  }

  function setStatus(text, kind) {
    const el = $('login-status');
    el.textContent = text;
    el.className = 'login-status' + (kind ? ' ' + kind : '');
  }

  async function doLogin(provider) {
    if (busy) return;
    setBusy(true);
    setStatus('已在系统浏览器打开授权页，请完成授权…');
    try {
      const state = provider === 'xgorb' ? await api.xgorb.login() : await api.oauth.login();
      const user = (state && state.user) || {};
      const name = user.name || user.email || '';
      setStatus((provider === 'xgorb' ? 'X-GORB Account' : '文谶账号') + ' 登录成功' + (name ? '：' + name : ''), 'ok');
      setTimeout(() => api.app.closeSelf(), 900);
    } catch (err) {
      setStatus('登录失败：' + err.message, 'error');
      setBusy(false);
    }
  }

  $('login-wenchen').addEventListener('click', () => doLogin('wenchen'));
  $('login-xgorb').addEventListener('click', () => doLogin('xgorb'));
  $('login-close').addEventListener('click', () => api.app.closeSelf());

  (async () => {
    try {
      const settings = await api.settings.get();
      document.documentElement.dataset.theme = settings.theme === 'light' ? 'light' : 'dark';
    } catch {}
  })();
})();
