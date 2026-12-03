(() => {
  const status = document.getElementById('status');
  const requestId = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  if (!/^[A-Za-z0-9_-]{24,80}$/u.test(requestId)) {
    status.textContent = '授权请求无效。请重新连接 Bridge。';
    return;
  }
  chrome.runtime.sendMessage({ type: 'connect-complete', requestId }, (response) => {
    if (chrome.runtime.lastError || !response?.ok) {
      status.textContent = '授权未完成。请回到扩展重新连接。';
      return;
    }
    status.textContent = 'Bridge 已连接。可以关闭此页面。';
  });
})();
