/**
 * 页面脚本：找出当前 Reddit 页面上的视频，提供悬浮按钮 / 列表面板 / 下载进度。
 *
 * Reddit 的播放器是自定义元素（shreddit-player / shreddit-player-2），
 * 真实播放地址散落在属性里。这里不依赖某个固定字段，而是把所有属性与子树里
 * 出现的 v.redd.it 地址都收集起来，再从地址反推出 DASH 清单地址。
 */
(() => {
  if (window.__rvdContent) return;
  Object.defineProperty(window, '__rvdContent', { value: true, configurable: false });

  const HOST_ID = 'rvd-host';
  const PLAYER_SELECTOR = 'shreddit-player, shreddit-player-2, [data-testid="video-player"], [data-testid="shreddit-player"]';
  const MEDIA_URL = /https?:\/\/(?:v|packaged-media)\.redd\.it\/[^\s"'<>\\)]+/g;
  const QUALITY_LABELS = { best: '最佳', 1080: '≤1080p', 720: '≤720p', 480: '≤480p' };

  const items = new Map(); // mediaId -> item
  const jobStates = new Map(); // mediaId -> { state, percent, message, jobId }
  const itemNodes = new Map(); // mediaId -> li element

  let host = null;
  let panel = null;
  let listEl = null;
  let fabEl = null;
  let badgeEl = null;
  let toastEl = null;
  let toastTimer = 0;
  let settings = { quality: 'best', keepAudio: true };
  let open = false;
  let lastSignature = '';

  const debouncedScan = debounce(() => scanAndRender(), 350);
  const observer = new MutationObserver(debouncedScan);

  start();

  async function start() {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || typeof message.type !== 'string') return undefined;
      if (message.type === 'RVD_GET_LIST') {
        scanAndRender();
        sendResponse({ ok: true, items: listPayload() });
        return undefined;
      }
      if (message.type === 'RVD_EVENT' && message.event) {
        handleJobEvent(message.event);
      }
      return undefined;
    });

    try {
      const response = await chrome.runtime.sendMessage({ type: 'RVD_GET_SETTINGS' });
      if (response?.ok && response.settings) settings = response.settings;
    } catch {}

    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src', 'poster', 'packaged-media-json'],
    });

    scanAndRender();
    setInterval(debouncedScan, 2500);
  }

  /* ---------------------------------------------------------------- 采集 */

  function debounce(fn, delay) {
    let timer = 0;
    return () => {
      clearTimeout(timer);
      timer = setTimeout(fn, delay);
    };
  }

  function scanAndRender() {
    try {
      collect();
    } catch (error) {
      console.warn('RVD 采集失败', error);
    }
    render();
  }

  function collect() {
    const candidates = new Set();
    for (const node of document.querySelectorAll(PLAYER_SELECTOR)) candidates.add(node);
    for (const node of document.querySelectorAll('video')) {
      candidates.add(node.closest(PLAYER_SELECTOR) || node);
    }
    for (const node of document.querySelectorAll(PLAYER_SELECTOR)) {
      const shadow = node.shadowRoot;
      if (!shadow) continue;
      for (const inner of shadow.querySelectorAll('video')) candidates.add(node);
    }

    const found = new Map();
    for (const node of candidates) {
      const record = readNode(node);
      if (!record) continue;
      const existing = found.get(record.id);
      if (!existing || score(record) > score(existing)) found.set(record.id, record);
    }

    // 页面结构完全读不到时（比如播放器换成了 canvas 实现），用后台抓到的请求地址兜底
    if (!found.size) {
      for (const sniffed of sniffedUrls()) {
        const record = readUrl(sniffed.url, null);
        if (record && !found.has(record.id)) found.set(record.id, record);
      }
    }

    items.clear();
    for (const [id, record] of found) items.set(id, record);
  }

  function score(record) {
    return (record.mpdUrl ? 4 : 0) + (record.title ? 2 : 0) + (record.poster ? 1 : 0);
  }

  function readNode(node) {
    // 按可信度分层收集地址：播放器自身属性 > 播放器内部元素 > 帖子里的图片/链接
    const buckets = [[], [], [], []];
    if (node.attributes) {
      for (const attr of node.attributes) {
        for (const url of extractUrls(attr.value)) buckets[0].push(url);
      }
    }
    for (const inner of node.querySelectorAll('video, source')) {
      for (const url of extractUrls(inner.getAttribute('src'))) buckets[1].push(url);
    }
    const shadow = node.shadowRoot;
    if (shadow) {
      for (const inner of shadow.querySelectorAll('video, source')) {
        for (const url of extractUrls(inner.getAttribute('src'))) buckets[1].push(url);
      }
    }
    for (const inner of node.querySelectorAll('img')) {
      for (const url of extractUrls(inner.getAttribute('src'))) buckets[2].push(url);
    }
    for (const inner of node.querySelectorAll('a[href]')) {
      for (const url of extractUrls(inner.getAttribute('href'))) buckets[3].push(url);
    }

    const ordered = [...new Set(buckets.flat())];
    if (!ordered.length) return null;

    const looksLikeMedia = (url) => /DASHPlaylist\.mpd|\.m3u8|\.mp4(?:$|\?)/i.test(url);
    const primary = ordered.find(looksLikeMedia) || ordered[0];
    return readUrl(primary, node, ordered);
  }

  function extractUrls(value) {
    if (!value || typeof value !== 'string') return [];
    const text = value.replace(/\\\//g, '/').replace(/&amp;/g, '&');
    if (!text.includes('redd.it')) return [];
    const out = [];
    const pattern = new RegExp(MEDIA_URL.source, 'g');
    let match;
    while ((match = pattern.exec(text))) out.push(match[0]);
    return out;
  }

  function sniffedUrls() {
    return Array.isArray(window.__rvdSniffed) ? window.__rvdSniffed : [];
  }

  function readUrl(url, node, allUrls = []) {
    const idMatch = /redd\.it\/([A-Za-z0-9]+)\//.exec(url);
    if (!idMatch) return null;
    const id = idMatch[1];

    let mpdUrl = '';
    let directUrl = '';
    for (const candidate of [url, ...allUrls]) {
      if (!mpdUrl && /DASHPlaylist\.mpd/i.test(candidate)) mpdUrl = candidate;
      else if (!directUrl && /\.mp4(?:$|\?)/i.test(candidate)) directUrl = candidate;
    }
    if (!mpdUrl) mpdUrl = deriveMpdUrl(url);

    const post = node ? closestPost(node) : null;
    return {
      id,
      mpdUrl,
      directUrl,
      title: post?.title || pageTitle(),
      subreddit: post?.subreddit || '',
      author: post?.author || '',
      permalink: post?.permalink || location.href,
      poster: post?.poster || '',
      duration: 0,
    };
  }

  function deriveMpdUrl(url) {
    try {
      const parsed = new URL(url);
      const segments = parsed.pathname.split('/');
      segments[segments.length - 1] = 'DASHPlaylist.mpd';
      const derived = new URL(parsed.origin + segments.join('/'));
      // packaged-media 的地址可能带签名参数；v.redd.it 的 query 只对 HLS 有意义
      if (/packaged-media\.redd\.it$/i.test(parsed.hostname) && parsed.search) derived.search = parsed.search;
      return derived.href;
    } catch {
      return '';
    }
  }

  function closestPost(node) {
    const container =
      node.closest?.('shreddit-post') ||
      node.closest?.('[data-testid="post-container"]') ||
      node.closest?.('article') ||
      null;
    if (!container) {
      return { title: pageTitle(), subreddit: '', author: '', permalink: location.href, poster: '' };
    }

    const attr = (name) => container.getAttribute?.(name) || '';
    const title =
      attr('post-title') ||
      container.querySelector('h1, [slot="title"], [data-testid="post-title"]')?.textContent?.trim() ||
      pageTitle();
    const subreddit =
      attr('subreddit-prefixed-name') ||
      container.querySelector('a[href^="/r/"]')?.getAttribute('href')?.split('/').slice(0, 3).join('/') ||
      '';
    const author = attr('author') || '';
    const permalinkAttr = attr('permalink') || attr('content-href') || '';
    const permalink = permalinkAttr ? new URL(permalinkAttr, location.origin).href : location.href;
    const poster =
      container.querySelector('img[src*="preview.redd.it"], img[src*="external-preview.redd.it"]')?.getAttribute('src') ||
      attr('thumbnail') ||
      '';
    return { title, subreddit, author, permalink, poster };
  }

  function pageTitle() {
    const og = document.querySelector('meta[property="og:title"]')?.getAttribute('content');
    if (og) return og.replace(/\s*:\s*r\/[^\s]+$/, '').trim();
    const first = document.querySelector('shreddit-post[post-title]')?.getAttribute('post-title');
    if (first) return first;
    return document.title.replace(/\s*:\s*r\/[^\s]+$/, '').trim() || 'Reddit 视频';
  }

  function listPayload() {
    return [...items.values()].map((item) => ({
      ...item,
      state: jobStates.get(item.id) || null,
    }));
  }

  /* ---------------------------------------------------------------- 界面 */

  function ensureUi() {
    if (host && host.isConnected) return;
    const version = chrome.runtime.getManifest?.().version || '';
    host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute('data-open', '0');
    host.innerHTML = `
      <div class="rvd-fab" role="button" tabindex="0" title="下载 Reddit 视频">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M12 3v10.2l3.6-3.6 1.4 1.4L12 16.4 6.9 11l1.4-1.4L12 13.2V3z"/>
          <path d="M5 18h14v2H5z"/>
        </svg>
        <span class="rvd-badge"></span>
      </div>
      <section class="rvd-panel" hidden>
        <header class="rvd-head">
          <div>
            <strong>Reddit 视频</strong>
            <span class="rvd-count"></span>
            <span class="rvd-ver">v${version}</span>
          </div>
          <button class="rvd-close" type="button" aria-label="关闭">×</button>
        </header>
        <div class="rvd-toolbar">
          <label>画质
            <select class="rvd-quality">
              <option value="best">最佳</option>
              <option value="1080">≤1080p</option>
              <option value="720">≤720p</option>
              <option value="480">≤480p</option>
            </select>
          </label>
          <button class="rvd-all" type="button">全部下载</button>
        </div>
        <ul class="rvd-list"></ul>
        <footer class="rvd-foot">音视频在浏览器本地合成，不上传任何数据</footer>
      </section>
      <div class="rvd-toast" hidden></div>
    `;
    document.documentElement.appendChild(host);

    fabEl = host.querySelector('.rvd-fab');
    badgeEl = host.querySelector('.rvd-badge');
    panel = host.querySelector('.rvd-panel');
    listEl = host.querySelector('.rvd-list');
    toastEl = host.querySelector('.rvd-toast');

    const quality = host.querySelector('.rvd-quality');
    quality.value = settings.quality;
    quality.addEventListener('change', () => {
      settings = { ...settings, quality: quality.value };
      chrome.runtime.sendMessage({ type: 'RVD_SET_SETTINGS', settings }).catch(() => {});
      lastSignature = '';
      renderList();
    });

    fabEl.addEventListener('click', () => togglePanel());
    fabEl.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        togglePanel();
      }
    });
    host.querySelector('.rvd-close').addEventListener('click', () => togglePanel(false));
    host.querySelector('.rvd-all').addEventListener('click', () => downloadAll());
    listEl.addEventListener('click', onListClick);

    document.addEventListener(
      'keydown',
      (event) => {
        if (event.key === 'Escape' && open) togglePanel(false);
      },
      true,
    );
    document.addEventListener(
      'click',
      (event) => {
        if (!open) return;
        if (host.contains(event.target)) return;
        togglePanel(false);
      },
      true,
    );
  }

  function togglePanel(next = !open) {
    ensureUi();
    open = Boolean(next);
    host.setAttribute('data-open', open ? '1' : '0');
    panel.hidden = !open;
    if (open) {
      scanAndRender();
      renderList();
    }
  }

  function render() {
    ensureUi();
    const count = items.size;
    const visible = count > 0;
    fabEl.style.display = visible ? '' : 'none';
    if (!visible) {
      if (open) togglePanel(false);
      return;
    }
    badgeEl.textContent = String(count);
    host.querySelector('.rvd-count').textContent = `${count} 个`;
    if (open) renderList();
  }

  function renderList() {
    const signature = [...items.values()].map((item) => `${item.id}:${item.title}`).join('|') + settings.quality;
    if (signature === lastSignature) {
      renderStates();
      return;
    }
    lastSignature = signature;
    itemNodes.clear();
    listEl.textContent = '';

    for (const item of items.values()) {
      const li = document.createElement('li');
      li.className = 'rvd-item';
      li.dataset.id = item.id;

      const thumb = document.createElement('div');
      thumb.className = 'rvd-thumb';
      if (item.poster) {
        const img = document.createElement('img');
        img.src = item.poster;
        img.loading = 'lazy';
        img.alt = '';
        img.referrerPolicy = 'no-referrer';
        img.addEventListener('error', () => img.remove());
        thumb.appendChild(img);
      }

      const body = document.createElement('div');
      body.className = 'rvd-body';
      const name = document.createElement('div');
      name.className = 'rvd-name';
      name.textContent = item.title || 'Reddit 视频';
      name.title = item.title || '';
      const meta = document.createElement('div');
      meta.className = 'rvd-meta';
      meta.textContent = metaLine(item);
      const bar = document.createElement('div');
      bar.className = 'rvd-bar';
      bar.innerHTML = '<i></i>';
      const msg = document.createElement('div');
      msg.className = 'rvd-msg';
      body.append(name, meta, bar, msg);

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'rvd-btn';
      button.textContent = '下载';

      li.append(thumb, body, button);
      listEl.appendChild(li);
      itemNodes.set(item.id, li);
    }
    renderStates();
  }

  function metaLine(item) {
    const parts = [];
    if (item.subreddit) parts.push(item.subreddit);
    if (item.duration) parts.push(formatDuration(item.duration));
    parts.push(QUALITY_LABELS[settings.quality] || '最佳');
    return parts.join(' · ');
  }

  function formatDuration(seconds) {
    const total = Math.max(0, Math.round(seconds));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  }

  function renderStates() {
    for (const [id, li] of itemNodes) {
      const state = jobStates.get(id);
      const button = li.querySelector('.rvd-btn');
      const bar = li.querySelector('.rvd-bar');
      const fill = bar.querySelector('i');
      const msg = li.querySelector('.rvd-msg');

      li.dataset.state = state?.state || 'idle';
      const percent = Math.max(0, Math.min(100, Number(state?.percent) || 0));
      fill.style.width = `${percent}%`;
      button.disabled = state?.state === 'busy';
      button.textContent =
        state?.state === 'busy' ? `${percent}%` : state?.state === 'done' ? '已保存' : state?.state === 'error' ? '重试' : '下载';
      msg.textContent = state?.message || '';
      msg.title = state?.message || '';
      msg.hidden = !msg.textContent;
    }
  }

  function onListClick(event) {
    const button = event.target.closest('.rvd-btn');
    if (!button) return;
    const li = button.closest('.rvd-item');
    const id = li?.dataset.id;
    if (!id) return;
    const item = items.get(id);
    if (!item) return;
    if (jobStates.get(id)?.state === 'busy') return;
    startDownload(item);
  }

  function downloadAll() {
    for (const item of items.values()) {
      if (jobStates.get(item.id)?.state === 'busy' || jobStates.get(item.id)?.state === 'done') continue;
      startDownload(item);
    }
  }

  async function startDownload(item) {
    setState(item.id, { state: 'busy', percent: 0, message: '准备中…' });
    try {
      const response = await chrome.runtime.sendMessage({ type: 'RVD_START', media: item });
      if (!response?.ok) {
        setState(item.id, { state: 'error', percent: 0, message: response?.error || '无法开始下载' });
        toast(response?.error || '无法开始下载');
        return;
      }
      setState(item.id, { state: 'busy', percent: 0, message: '已加入队列…', jobId: response.jobId });
    } catch (error) {
      setState(item.id, { state: 'error', percent: 0, message: String(error?.message || error) });
    }
  }

  function setState(id, next) {
    jobStates.set(id, next);
    renderStates();
  }

  function handleJobEvent(event) {
    if (!event?.mediaId) return;
    const id = event.mediaId;
    if (event.type === 'progress') {
      setState(id, { state: 'busy', percent: event.percent, message: event.message, jobId: event.jobId });
      return;
    }
    if (event.type === 'done') {
      const meta = event.meta || {};
      const size = meta.width && meta.height ? ` ${meta.width}×${meta.height}` : '';
      setState(id, {
        state: 'done',
        percent: 100,
        message: `已保存${size}${describeSource(meta)}${meta.hasAudio ? '' : '（无音轨）'}`,
      });
      toast(`已保存${size}：${event.filename || '视频'}`);
      return;
    }
    if (event.type === 'error') {
      setState(id, { state: 'error', percent: 0, message: event.message });
      toast(event.message, true);
    }
  }

  /** 完成时的来源摘要：清单几档、最高多少、最后选了哪个文件 —— 排查画质问题全靠它 */
  function describeSource(meta) {
    const parts = [];
    if (meta.ladderCount) {
      parts.push(`清单 ${meta.ladderCount} 档${meta.ladderMax ? `·最高 ${meta.ladderMax}p` : ''}`);
    } else if (meta.manifest) {
      parts.push(`清单不可用`);
    }
    if (meta.chosen) parts.push(meta.chosen);
    return parts.length ? `（${parts.join(' · ')}）` : '';
  }

  function toast(message, isError = false) {
    ensureUi();
    toastEl.textContent = String(message || '');
    toastEl.hidden = false;
    toastEl.classList.toggle('rvd-toast-error', Boolean(isError));
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
    }, 4200);
  }

  // 后台抓到的请求地址：页面读不到时由 background 提供，这里按需拉一次
  setInterval(async () => {
    if (items.size) return;
    try {
      const response = await chrome.runtime.sendMessage({ type: 'RVD_GET_SNIFFED' });
      if (response?.ok && Array.isArray(response.items) && response.items.length) {
        window.__rvdSniffed = response.items;
        scanAndRender();
      }
    } catch {}
  }, 4000);
})();
