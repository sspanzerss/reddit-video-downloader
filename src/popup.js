const QUALITY_LABELS = { best: '最佳', 1080: '≤1080p', 720: '≤720p', 480: '≤480p' };

const stateEl = document.getElementById('state');
const listEl = document.getElementById('list');
const qualityEl = document.getElementById('quality');
const statusEl = document.getElementById('status');

let tabId = null;
let items = [];
let settings = { quality: 'best', keepAudio: true };
const jobStates = new Map();
let statusTimer = 0;

init();

async function init() {
  const versionEl = document.getElementById('version');
  if (versionEl) versionEl.textContent = `v${chrome.runtime.getManifest().version}`;

  const stored = await chrome.runtime.sendMessage({ type: 'RVD_GET_SETTINGS' }).catch(() => null);
  settings = stored?.settings || settings;
  qualityEl.value = settings.quality;
  qualityEl.addEventListener('change', async () => {
    settings = { ...settings, quality: qualityEl.value };
    await chrome.runtime.sendMessage({ type: 'RVD_SET_SETTINGS', settings }).catch(() => {});
    renderMeta();
  });

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !/^https:\/\/[a-z]+\.reddit\.com\//i.test(tab.url || '')) {
    showState('请在 Reddit 页面使用', '打开任意 Reddit 视频帖，播放器右下角也会出现下载按钮。');
    return;
  }
  tabId = tab.id;

  const response = await chrome.tabs
    .sendMessage(tabId, { type: 'RVD_GET_LIST' })
    .catch(() => null);
  if (!response?.ok) {
    showState('页面脚本未就绪', '安装或更新扩展后需要刷新一次 Reddit 页面。');
    return;
  }
  setItems(response.items || []);
  refreshLoop();
}

async function refreshLoop() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    const response = await chrome.tabs.sendMessage(tabId, { type: 'RVD_GET_LIST' }).catch(() => null);
    if (!response?.ok) break;
    const next = response.items || [];
    if (JSON.stringify(next.map((item) => item.id)) !== JSON.stringify(items.map((item) => item.id))) {
      setItems(next);
    }
    if (items.length) break;
  }
}

function setItems(next) {
  items = next;
  for (const item of items) {
    if (!jobStates.has(item.id) && item.state) jobStates.set(item.id, item.state);
  }
  render();
}

function showState(title, detail, action) {
  stateEl.hidden = false;
  stateEl.innerHTML = '';
  const strong = document.createElement('strong');
  strong.textContent = title;
  stateEl.appendChild(strong);
  stateEl.appendChild(document.createTextNode(detail || ''));
  if (action) {
    const button = document.createElement('button');
    button.className = 'download';
    button.style.marginTop = '10px';
    button.textContent = action.label;
    button.addEventListener('click', action.onClick);
    stateEl.appendChild(document.createElement('br'));
    stateEl.appendChild(button);
  }
}

function render() {
  if (!items.length) {
    showState('还没有发现视频', '滚动到帖子让播放器加载，然后再打开这个面板。', {
      label: '重新检测',
      onClick: () => {
        window.location.reload();
      },
    });
    return;
  }
  stateEl.hidden = true;
  listEl.textContent = '';
  for (const item of items) listEl.appendChild(buildItem(item));
  renderMeta();
}

function buildItem(item) {
  const li = document.createElement('div');
  li.className = 'item';
  li.dataset.id = item.id;

  const thumb = document.createElement('div');
  thumb.className = 'thumb';
  if (item.poster) {
    const img = document.createElement('img');
    img.src = item.poster;
    img.alt = '';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    thumb.appendChild(img);
  }

  const body = document.createElement('div');
  body.className = 'body';
  const name = document.createElement('div');
  name.className = 'name';
  name.textContent = item.title || 'Reddit 视频';
  name.title = item.title || '';
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.dataset.role = 'meta';
  const bar = document.createElement('div');
  bar.className = 'bar';
  bar.innerHTML = '<i></i>';
  const msg = document.createElement('div');
  msg.className = 'msg';
  body.append(name, meta, bar, msg);

  const button = document.createElement('button');
  button.className = 'download';
  button.type = 'button';
  button.textContent = '下载';
  button.addEventListener('click', () => startDownload(item));

  li.append(thumb, body, button);
  renderItemState(li, item);
  return li;
}

function renderMeta() {
  for (const li of listEl.children) {
    const meta = li.querySelector('[data-role="meta"]');
    if (!meta) continue;
    const item = items.find((entry) => entry.id === li.dataset.id);
    if (!item) continue;
    const parts = [];
    if (item.subreddit) parts.push(item.subreddit);
    if (item.duration) parts.push(formatDuration(item.duration));
    parts.push(QUALITY_LABELS[settings.quality] || '最佳');
    meta.textContent = parts.join(' · ');
  }
}

function renderItemState(li, item) {
  const state = jobStates.get(item.id);
  const percent = Math.max(0, Math.min(100, Number(state?.percent) || 0));
  li.dataset.state = state?.state || 'idle';
  li.querySelector('.bar i').style.width = `${percent}%`;
  const button = li.querySelector('.download');
  button.disabled = state?.state === 'busy';
  button.textContent =
    state?.state === 'busy' ? `${percent}%` : state?.state === 'done' ? '已保存' : state?.state === 'error' ? '重试' : '下载';
  const msg = li.querySelector('.msg');
  msg.textContent = state?.state === 'done' ? state.message || '' : state?.message || '';
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.round(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

async function startDownload(item) {
  jobStates.set(item.id, { state: 'busy', percent: 0, message: '准备中…' });
  paint(item.id);
  const response = await chrome.runtime
    .sendMessage({ type: 'RVD_START', media: item, tabId })
    .catch((error) => ({ ok: false, error: String(error?.message || error) }));
  if (!response?.ok) {
    jobStates.set(item.id, { state: 'error', percent: 0, message: response?.error || '无法开始下载' });
    paint(item.id);
    toast(response?.error || '无法开始下载', true);
    return;
  }
  jobStates.set(item.id, { state: 'busy', percent: 0, message: '已加入队列…', jobId: response.jobId });
  paint(item.id);
}

function paint(id) {
  const li = [...listEl.children].find((node) => node.dataset.id === id);
  const item = items.find((entry) => entry.id === id);
  if (li && item) renderItemState(li, item);
}

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== 'RVD_EVENT' || !message.event) return;
  const event = message.event;
  if (!event.mediaId) return;
  if (event.type === 'progress') {
    jobStates.set(event.mediaId, { state: 'busy', percent: event.percent, message: event.message, jobId: event.jobId });
  } else if (event.type === 'done') {
    const meta = event.meta || {};
    const size = meta.width && meta.height ? ` ${meta.width}×${meta.height}` : '';
    const parts = [];
    if (meta.ladderCount) parts.push(`清单 ${meta.ladderCount} 档${meta.ladderMax ? `·最高 ${meta.ladderMax}p` : ''}`);
    if (meta.chosen) parts.push(meta.chosen);
    jobStates.set(event.mediaId, {
      state: 'done',
      percent: 100,
      message: `已保存${size}${parts.length ? `（${parts.join(' · ')}）` : ''}${meta.hasAudio ? '' : '（无音轨）'}`,
    });
    toast(`已保存${size}：${event.filename || '视频'}`);
  } else if (event.type === 'error') {
    jobStates.set(event.mediaId, { state: 'error', percent: 0, message: event.message });
    toast(event.message, true);
  }
  paint(event.mediaId);
});

function toast(message, isError = false) {
  statusEl.textContent = String(message || '');
  statusEl.hidden = false;
  statusEl.classList.toggle('error', Boolean(isError));
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => {
    statusEl.hidden = true;
  }, 4200);
}
