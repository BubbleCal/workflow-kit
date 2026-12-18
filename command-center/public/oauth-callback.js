async function run() {
  const statusEl = document.getElementById('oauth-status');
  const params = new URLSearchParams(window.location.search);
  const err = params.get('error');
  if (err) {
    statusEl.textContent = `T3 授权未完成：${params.get('error_description') || err}`;
    return;
  }
  const code = params.get('code');
  const state = params.get('state');
  const iss = params.get('iss') || '';
  if (!code || !state) {
    statusEl.textContent = '缺少 OAuth 回调参数，请返回总台重试。';
    return;
  }
  try {
    const meResp = await fetch('/api/auth/me', {credentials: 'same-origin'});
    const me = await meResp.json();
    if (!me.authenticated || !me.csrf_token) {
      statusEl.textContent = '总台登录会话已失效，请返回总台重新登录后再点击「连接 T3」。';
      return;
    }
    const resp = await fetch('/api/oauth/t3/complete', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'X-CC-CSRF': me.csrf_token
      },
      body: JSON.stringify({code, state, iss})
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      statusEl.textContent = `完成 T3 授权失败：${data.error || resp.status}`;
      return;
    }
    statusEl.textContent = 'T3 授权成功！正在返回决策总台...';
    window.location.replace('/?oauth=connected');
  } catch (e) {
    statusEl.textContent = `完成 T3 授权出错：${e.message}`;
  }
}

run();
