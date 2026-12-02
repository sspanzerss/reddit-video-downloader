/**
 * 后台服务：负责任务调度、把 Reddit 页面上的媒体信息交给离屏文档处理，
 * 并把合成好的文件交给下载器保存。
 */

const OFFSCREEN_PATH = 'src/offscreen.html';
const DEFAULT_SETTINGS = { quality: 'best', keepAudio: true };
const MAX_SNIFFED = 40;

const jobs = new Map(); // jobId -> job
const downloadJobs = new Map(); // downloadId -> job
const settingsCache = { ...DEFAULT_SETTINGS };

let offscreenPort = null;
let portWaiters = [];

/* ------------------------------------------------------------------ 离屏文档 */

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'rvd-offscreen') return;
  offscreenPort = port;
  port.onMessage.addListener((message) => {
    try {
      handleOffscreenMessage(message);
    } catch (error) {
      console.warn('RVD offscreen message failed', error);
    }
  });
  port.onDisconnect.addListener(() => {
    if (offscreenPort === port) offscreenPort = null;
  });
  const waiters = portWaiters;
  portWaiters = [];
  for (const resolve of waiters) resolve(port);
});

async function ensureOffscreenPort() {
  if (offscreenPort) return offscreenPort;

  let waiter;
  let timer;
  const portPromise = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      const index = portWaiters.indexOf(waiter);
      if (index >= 0) portWaiters.splice(index, 1);
      reject(new Error('合成器启动超时'));
    }, 10000);
    waiter = (port) => {
      clearTimeout(timer);
      resolve(port);
    };
    portWaiters.push(waiter);
  });

  let exists = false;
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
    });
    exists = contexts.length > 0;
  } catch {}

  if (offscreenPort) {
    clearTimeout(timer);
    return offscreenPort;
  }

  if (!exists) {
    try {
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_PATH,
        reasons: ['BLOBS'],
        justification: '在本地把 Reddit 的 DASH 视频轨和音轨合成一个 MP4 并生成下载用的 Blob。',
      });
    } catch (error) {
      const detail = String(error?.message || error);
      if (!/single offscreen|only a single/i.test(detail)) throw error;
    }
  }

  return offscreenPort || portPromise;
}

/* ------------------------------------------------------------------ 消息路由 */

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return undefined;

  if (message.type === 'RVD_GET_SETTINGS') {
    loadSettings()
      .then((settings) => sendResponse({ ok: true, settings }))
      .catch(() => sendResponse({ ok: true, settings: { ...DEFAULT_SETTINGS } }));
    return true;
  }

  if (message.type === 'RVD_SET_SETTINGS') {
    saveSettings(message.settings)
      .then((settings) => sendResponse({ ok: true, settings }))
      .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }

  if (message.type === 'RVD_GET_SNIFFED') {
    const tabId = sender.tab?.id ?? message.tabId;
    if (!Number.isInteger(tabId)) {
      sendResponse({ ok: true, items: [] });
      return undefined;
    }
    readSniffed(tabId)
      .then((items) => sendResponse({ ok: true, items }))
      .catch(() => sendResponse({ ok: true, items: [] }));
    return true;
  }

  if (message.type === 'RVD_START') {
    handleStart(message, sender)
      .then(sendResponse)
      .catch((error) => {
        console.warn('RVD start failed', error);
        sendResponse({ ok: false, error: String(error?.message || error) });
      });
    return true;
  }

  if (message.type === 'RVD_CANCEL') {
    handleCancel(message.jobId);
    sendResponse({ ok: true });
    return undefined;
  }

  return undefined;
});

/* ------------------------------------------------------------------ 任务 */

async function handleStart(message, sender) {
  const media = normalizeMedia(message.media);
  if (!media.id) return { ok: false, error: '没有识别到 Reddit 视频' };

  const settings = await loadSettings();
  const tabId = sender.tab?.id ?? message.tabId ?? null;
  const key = `${media.id}:${settings.quality}`;
  for (const job of jobs.values()) {
    if (!job.finished && job.key === key) {
      return { ok: false, error: '这个视频已经在下载队列里了' };
    }
  }

  if (!media.mpdUrl && !media.directUrl) {
    return { ok: false, error: '这个视频没有可用的下载地址' };
  }

  const job = {
    id: `rvd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    key,
    tabId,
    media,
    quality: settings.quality,
    filename: makeFilename(media),
    blobUrl: null,
    downloadId: null,
    size: null,
    finished: false,
  };
  jobs.set(job.id, job);
  sendEvent(job, { type: 'progress', phase: 'queue', percent: 0, message: '准备中…' });

  let port;
  try {
    port = await ensureOffscreenPort();
  } catch (error) {
    jobs.delete(job.id);
    job.finished = true;
    const detail = String(error?.message || error);
    sendEvent(job, { type: 'error', message: `无法启动合成器：${detail}` });
    return { ok: false, error: `无法启动合成器：${detail}` };
  }

  port.postMessage({
    type: 'start-job',
    job: {
      id: job.id,
      mediaId: media.id,
      mpdUrl: media.mpdUrl,
      directUrl: media.directUrl,
      title: media.title,
      maxShortSide: qualityToShortSide(settings.quality),
      keepAudio: settings.keepAudio !== false,
    },
  });

  return { ok: true, jobId: job.id, filename: job.filename };
}

function handleCancel(jobId) {
  const job = jobs.get(jobId);
  if (!job) return;
  try {
    offscreenPort?.postMessage({ type: 'cancel-job', jobId });
  } catch {}
}

function handleOffscreenMessage(message) {
  if (!message || typeof message !== 'object') return;
  const job = jobs.get(message.jobId);
  if (!job) return;

  if (message.type === 'job-progress') {
    sendEvent(job, {
      type: 'progress',
      phase: message.phase || 'mux',
      percent: Math.max(0, Math.min(100, Number(message.percent) || 0)),
      message: String(message.message || '处理中…'),
    });
    return;
  }

  if (message.type === 'job-error') {
    failJob(job, String(message.message || '处理失败'));
    return;
  }

  if (message.type === 'job-ready') {
    if (!message.blobUrl) {
      failJob(job, '合成结果为空');
      return;
    }
    job.blobUrl = message.blobUrl;
    job.meta = {
      width: message.width,
      height: message.height,
      duration: message.duration,
      size: message.size,
      hasAudio: Boolean(message.hasAudio),
      videoCodec: message.videoCodec,
      audioCodec: message.audioCodec,
      ladderCount: message.ladderCount || 0,
      ladderMax: message.ladderMax || 0,
      chosen: message.chosen || '',
      manifest: message.manifest || '',
    };
    job.size = message.size;
    // 拿到真实分辨率后重命名，文件名里带上画质，方便一眼分辨
    if (message.width && message.height) {
      job.filename = makeFilename(job.media, Math.min(message.width, message.height));
    }
    saveBlobDownload(job, message.blobUrl, message.size).catch((error) => {
      revokeBlob(message.blobUrl);
      failJob(job, `无法保存文件：${error?.message || error}`);
    });
  }
}

async function saveBlobDownload(job, blobUrl, size) {
  sendEvent(job, { type: 'progress', phase: 'save', percent: 99, message: '正在保存…' });
  const downloadId = await chrome.downloads.download({
    url: blobUrl,
    filename: job.filename,
    conflictAction: 'uniquify',
    saveAs: false,
  });
  job.downloadId = downloadId;
  job.size = size;
  downloadJobs.set(downloadId, job);
}

function revokeBlob(url) {
  if (!url || !offscreenPort) return;
  try {
    offscreenPort.postMessage({ type: 'revoke', url });
  } catch {}
}

function finishJob(job, extra = {}) {
  if (job.finished) return;
  job.finished = true;
  jobs.delete(job.id);
  sendEvent(job, {
    type: 'done',
    filename: job.filename,
    size: extra.size ?? job.size,
    meta: job.meta,
  });
}

function failJob(job, message) {
  if (job.finished) return;
  job.finished = true;
  jobs.delete(job.id);
  if (job.downloadId) downloadJobs.delete(job.downloadId);
  if (job.blobUrl) revokeBlob(job.blobUrl);
  sendEvent(job, { type: 'error', message: String(message || '操作失败') });
}

function sendEvent(job, event) {
  job.seq = (job.seq || 0) + 1;
  const payload = {
    ...event,
    jobId: job.id,
    mediaId: job.media.id,
    seq: job.seq,
    tabId: job.tabId,
  };
  try {
    chrome.runtime.sendMessage({ type: 'RVD_EVENT', event: payload }).catch(() => {});
  } catch {}
  if (Number.isInteger(job.tabId)) {
    try {
      chrome.tabs.sendMessage(job.tabId, { type: 'RVD_EVENT', event: payload }).catch(() => {});
    } catch {}
  }
}

/* ------------------------------------------------------------------ 下载状态 */

chrome.downloads.onChanged.addListener((delta) => {
  const job = downloadJobs.get(delta.id);
  if (!job) return;
  if (delta.state?.current === 'complete') {
    downloadJobs.delete(delta.id);
    finishJob(job, { size: delta.fileSize?.current });
    if (job.blobUrl) revokeBlob(job.blobUrl);
  } else if (delta.state?.current === 'interrupted') {
    downloadJobs.delete(delta.id);
    const reason = delta.error?.current || 'UNKNOWN';
    if (job.blobUrl) revokeBlob(job.blobUrl);
    if (reason === 'USER_CANCELED') failJob(job, '下载已取消');
    else failJob(job, `浏览器下载失败（${reason}）`);
  }
});

/* ------------------------------------------------------------------ 抓包兜底 */

// Reddit 播放器一定会请求 v.redd.it / packaged-media.redd.it。
// 页面结构改版导致 DOM 里读不到地址时，用这里记录的请求地址兜底。
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const url = details.url;
    if (!/^https:\/\/(?:v|packaged-media)\.redd\.it\//i.test(url)) return;
    if (/\.(?:jpg|jpeg|png|webp|gif)(?:$|\?)/i.test(url)) return;
    recordSniffed(details.tabId, url).catch(() => {});
  },
  { urls: ['https://v.redd.it/*', 'https://packaged-media.redd.it/*'] },
);

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.remove(`rvd-sniff-${tabId}`).catch(() => {});
});

async function recordSniffed(tabId, url) {
  const key = `rvd-sniff-${tabId}`;
  const stored = await chrome.storage.session.get(key).catch(() => ({}));
  const list = Array.isArray(stored?.[key]) ? stored[key] : [];
  if (list.some((item) => item.url === url)) return;
  list.push({ url, at: Date.now() });
  while (list.length > MAX_SNIFFED) list.shift();
  await chrome.storage.session.set({ [key]: list }).catch(() => {});
}

async function readSniffed(tabId) {
  const key = `rvd-sniff-${tabId}`;
  const stored = await chrome.storage.session.get(key).catch(() => ({}));
  return Array.isArray(stored?.[key]) ? stored[key] : [];
}

/* ------------------------------------------------------------------ 设置与工具 */

async function loadSettings() {
  try {
    const stored = await chrome.storage.local.get('rvd-settings');
    const value = stored?.['rvd-settings'];
    if (value && typeof value === 'object') {
      Object.assign(settingsCache, {
        quality: ['best', '1080', '720', '480'].includes(value.quality) ? value.quality : 'best',
        keepAudio: value.keepAudio !== false,
      });
    }
  } catch {}
  return { ...settingsCache };
}

async function saveSettings(input) {
  const quality = ['best', '1080', '720', '480'].includes(input?.quality) ? input.quality : settingsCache.quality;
  const keepAudio = input?.keepAudio !== false;
  settingsCache.quality = quality;
  settingsCache.keepAudio = keepAudio;
  await chrome.storage.local.set({ 'rvd-settings': { quality, keepAudio } }).catch(() => {});
  return { ...settingsCache };
}

function qualityToShortSide(quality) {
  if (quality === '1080') return 1080;
  if (quality === '720') return 720;
  if (quality === '480') return 480;
  return 0;
}

function normalizeMedia(input) {
  const clean = (value, max) =>
    String(value ?? '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max);

  const safeUrl = (value, hosts) => {
    if (typeof value !== 'string') return '';
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== 'https:') return '';
      if (!hosts.some((host) => parsed.hostname === host)) return '';
      return parsed.href;
    } catch {
      return '';
    }
  };

  const mediaHosts = ['v.redd.it', 'packaged-media.redd.it'];
  return {
    id: clean(input?.id, 32).replace(/[^A-Za-z0-9]/g, ''),
    title: clean(input?.title, 160),
    subreddit: clean(input?.subreddit, 40),
    author: clean(input?.author, 40),
    permalink: safeUrl(input?.permalink, ['www.reddit.com', 'reddit.com', 'old.reddit.com']),
    poster: safeUrl(input?.poster, ['preview.redd.it', 'i.redd.it', 'external-preview.redd.it']),
    mpdUrl: safeUrl(input?.mpdUrl, mediaHosts),
    directUrl: safeUrl(input?.directUrl, mediaHosts),
    duration: Number(input?.duration) > 0 ? Number(input.duration) : 0,
  };
}

function makeFilename(media, quality) {
  const parts = ['Reddit'];
  if (media.subreddit) parts.push(media.subreddit.replace(/^r\//i, 'r_'));
  if (media.title) parts.push(media.title.slice(0, 70));
  if (Number(quality) > 0) parts.push(`${Math.round(Number(quality))}p`);
  parts.push(media.id);
  let base = parts
    .join('_')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .slice(0, 140);
  if (!base) base = `Reddit_${media.id || Date.now()}`;
  return `${base}.mp4`;
}

chrome.runtime.onInstalled.addListener(() => {
  loadSettings().catch(() => {});
});
