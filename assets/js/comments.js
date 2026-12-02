/* comments.js —— 基于 giscus（GitHub Discussions）的评论
   支持 Markdown、嵌套回复、reaction 点赞，无自建后端 */
(function () {
  'use strict';

  var host = document.getElementById('comments-body');
  if (!host) return;

  var root = document.documentElement;
  var postId = new URLSearchParams(location.search).get('id') || '';
  var isLocal = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);

  function themeName(theme) {
    return (theme || root.getAttribute('data-theme')) === 'guofeng' ? 'light' : 'dark_dimmed';
  }

  function placeholder(cfg) {
    var repo = (cfg && cfg.repo) || 'wuyan2233/wuyan2233.github.io';
    host.innerHTML =
      '<div class="comments__setup">' +
      '<b>评论还没接通。</b>还差两步 GitHub 侧配置：' +
      '<ol>' +
      '<li>仓库 <code>Settings → General → Features</code> 勾选 <code>Discussions</code></li>' +
      '<li>打开 <code>giscus.app</code>，填入仓库 <code>' + repo + '</code>，' +
      '授权 giscus App，选一个分类（如 Announcements / General），' +
      '把页面给出的 <code>data-repo-id</code> 与 <code>data-category-id</code> 填进 ' +
      '<code>content/comments.json</code></li>' +
      '</ol>' +
      '</div>';
  }

  function mount(cfg) {
    var script = document.createElement('script');
    script.src = 'https://giscus.app/client.js';
    script.async = true;
    script.crossOrigin = 'anonymous';

    script.setAttribute('data-repo', cfg.repo);
    script.setAttribute('data-repo-id', cfg.repoId);
    script.setAttribute('data-category', cfg.category);
    script.setAttribute('data-category-id', cfg.categoryId);
    script.setAttribute('data-mapping', 'specific');
    script.setAttribute('data-term', (cfg.termPrefix || 'post:') + postId);
    script.setAttribute('data-strict', '0');
    script.setAttribute('data-reactions-enabled', '1');
    script.setAttribute('data-emit-metadata', '0');
    script.setAttribute('data-input-position', 'bottom');
    script.setAttribute('data-theme', themeName());
    script.setAttribute('data-lang', 'zh-CN');
    script.setAttribute('data-loading', 'lazy');

    host.appendChild(script);
  }

  function syncTheme(theme) {
    var frame = document.querySelector('iframe.giscus-frame');
    if (!frame || !frame.contentWindow) return;
    frame.contentWindow.postMessage(
      { giscus: { setConfig: { theme: themeName(theme) } } },
      'https://giscus.app'
    );
  }

  if (!postId) {
    var section = document.getElementById('comments');
    if (section) section.hidden = true;
    return;
  }

  fetch('content/comments.json', { cache: 'no-cache' })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (cfg) {
      if (cfg && cfg.repoId && cfg.categoryId) {
        mount(cfg);
      } else if (isLocal) {
        placeholder(cfg);
      } else {
        var section = document.getElementById('comments');
        if (section) section.hidden = true;
      }
    })
    .catch(function () {
      var section = document.getElementById('comments');
      if (section) section.hidden = true;
    });

  document.addEventListener('themechange', function (e) {
    syncTheme(e.detail.theme);
  });

  window.QM = window.QM || {};
  window.QM.comments = { syncTheme: syncTheme };
})();
