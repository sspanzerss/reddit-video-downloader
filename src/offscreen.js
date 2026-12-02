/**
 * 离屏文档：唯一有 DOM 的后台页面，用来下载 DASH 分轨并合成 MP4。
 * 这里不显示任何界面，只负责干活，然后通过端口把 Blob 地址交回后台。
 */

import { parseMpd, pickVideo, pickAudio, ladderMaxShortSide } from './mpd.mjs';
import { muxVideo } from './mux.mjs';

const MAX_BYTES = 512 * 1024 * 1024; // 单个文件上限，防止把内存吃满
const JOB_TIMEOUT_MS = 6 * 60 * 1000;
const BLOB_TTL_MS = 10 * 60 * 1000;

// Reddit 转码阶梯的短边档位，从高到低
const CMAF_STEPS = [2160, 1440, 1080, 960, 900, 720, 540, 480, 360, 270, 220];

const queue = [];
const blobUrls = new Map();
const outbox = [];
const controllers = new Map();

let port = null;
let busy = false;
let reconnectTimer = 0;

connect();

function connect() {
  try {
    port = chrome.runtime.connect({ name: 'rvd-offscreen' });
    port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(() => {
      port = null;
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connect, 400);
    });
    while (outbox.length) {
      const message = outbox.shift();
      try {
        port.postMessage(message);
      } catch {
        outbox.unshift(message);
        break;
      }
    }
  } catch {
    port = null;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, 800);
  }
}

function send(message) {
  if (!port) {
    outbox.push(message);
    if (outbox.length > 50) outbox.shift();
    return false;
  }
  try {
    port.postMessage(message);
    return true;
  } catch {
    outbox.push(message);
    return false;
  }
}

function onMessage(message) {
  if (!message || typeof message !== 'object') return;

  if (message.type === 'start-job' && message.job) {
    queue.push(message.job);
    pump();
    return;
  }

  if (message.type === 'cancel-job') {
    const controller = controllers.get(message.jobId);
    if (controller) controller.abort();
    const index = queue.findIndex((job) => job.id === message.jobId);
    if (index >= 0) {
      const [job] = queue.splice(index, 1);
      send({ type: 'job-error', jobId: job.id, message: '已取消' });
    }
    return;
  }

  if (message.type === 'revoke' && typeof message.url === 'string') {
    revoke(message.url);
    return;
  }

  if (message.type === 'ping') send({ type: 'pong', id: message.id });
}

async function pump() {
  if (busy) return;
  const job = queue.shift();
  if (!job) return;

  busy = true;
  const controller = new AbortController();
  controllers.set(job.id, controller);
  const timeout = setTimeout(() => controller.abort(), JOB_TIMEOUT_MS);

  try {
    const result = await runJob(job, controller.signal);
    const blobUrl = URL.createObjectURL(new Blob([result.buffer], { type: 'video/mp4' }));
    blobUrls.set(blobUrl, Date.now());
    send({
      type: 'job-ready',
      jobId: job.id,
      blobUrl,
      size: result.buffer.byteLength,
      width: result.width,
      height: result.height,
      duration: result.duration,
      hasAudio: result.hasAudio,
      videoCodec: result.videoCodec,
      audioCodec: result.audioCodec,
      ladderCount: result.diag?.ladderCount || 0,
      ladderMax: result.diag?.ladderMax || 0,
      chosen: result.diag?.chosen || '',
      manifest: result.diag?.manifest || 'none',
    });
  } catch (error) {
    const message =
      error?.name === 'AbortError'
        ? '处理超时或已取消'
        : String(error?.message || error || '处理失败');
    send({ type: 'job-error', jobId: job.id, message });
  } finally {
    clearTimeout(timeout);
    controllers.delete(job.id);
    busy = false;
    setTimeout(pump, 0);
  }
}

/** 这些清单用的是新版的 CMAF_<短边>.mp4 命名，才值得去探原始画质。 */
function isCmafLadder(videoList) {
  return videoList.some((item) => /\/CMAF_\d+\.mp4(?:$|\?)/i.test(item.url));
}

function cmafUrl(baseUrl, shortSide) {
  try {
    return new URL(`CMAF_${shortSide}.mp4`, baseUrl).href;
  } catch {
    return '';
  }
}

async function probeExists(url, signal) {
  if (!url) return false;
  try {
    const response = await fetch(url, { method: 'HEAD', signal, credentials: 'omit' });
    if (response.ok) return true;
    if (response.status >= 400 && response.status < 500) {
      // HEAD 被拒不代表文件不存在，再用一次极小的范围 GET 确认
      const ranged = await fetch(url, { headers: { Range: 'bytes=0-1' }, signal, credentials: 'omit' });
      return ranged.ok || ranged.status === 206;
    }
    return false;
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    try {
      const ranged = await fetch(url, { headers: { Range: 'bytes=0-1' }, signal, credentials: 'omit' });
      return ranged.ok || ranged.status === 206;
    } catch (again) {
      if (again?.name === 'AbortError') throw again;
      return false;
    }
  }
}

/**
 * Reddit 的 DASH 清单经常被截断（例如清单只到 720，但原始 1080 文件其实存在）。
 * 这里按档位从高到低探测更高的 CMAF 文件。
 */
async function findOriginal(baseUrl, ladderMax, cap, signal, diag) {
  const candidates = CMAF_STEPS.filter((size) => size > ladderMax && (!cap || size <= cap));
  for (const size of candidates) {
    const url = cmafUrl(baseUrl, size);
    if (diag) diag.probed.push(size);
    if (await probeExists(url, signal)) return { url, shortSide: size };
  }
  return null;
}

/** 清单完全拿不到时的兜底：直接按命名从高到低探。 */
async function probeDirect(baseUrl, cap, signal, diag) {
  const candidates = CMAF_STEPS.filter((size) => !cap || size <= cap);
  for (const size of candidates) {
    const url = cmafUrl(baseUrl, size);
    if (diag) diag.probed.push(size);
    if (await probeExists(url, signal)) return { url, shortSide: size };
  }
  return null;
}

async function guessAudio(baseUrl, signal) {
  for (const name of ['CMAF_AUDIO_128.mp4', 'CMAF_AUDIO_64.mp4', 'audio']) {
    let url = '';
    try {
      url = new URL(name, baseUrl).href;
    } catch {
      continue;
    }
    if (await probeExists(url, signal)) return url;
  }
  return '';
}

/** 从任意 Reddit 媒体地址里取出视频 ID。 */
function mediaIdOf(url) {
  const match = /\/(?:v|packaged-media)\.redd\.it\/([A-Za-z0-9]+)\//.exec(String(url || ''));
  return match ? match[1] : '';
}

/**
 * Reddit 对部分视频会下发 packaged-media.redd.it 的地址，但那个域对匿名请求一律 403
 * （清单和媒体文件都是）。同一个 ID 在 v.redd.it 上是公开可取的，所以统一归一到这里。
 */
function canonicalMediaBase(url) {
  const id = mediaIdOf(url);
  return id ? `https://v.redd.it/${id}/` : '';
}

/**
 * 同一视频可能有多份清单：
 *  - 页面给的地址（可能带签名，也可能在 packaged-media 域）
 *  - 去掉查询串的裸地址
 *  - 归一化后的 v.redd.it 规范地址
 * 全部试一遍，取档位最高的那份。
 */
function manifestCandidates(mpdUrl) {
  const list = [];
  const add = (value) => {
    if (value && !list.includes(value)) list.push(value);
  };
  try {
    const url = new URL(mpdUrl);
    add(url.href);
    if (url.search) {
      const bare = new URL(url.href);
      bare.search = '';
      add(bare.href);
    }
    const base = canonicalMediaBase(mpdUrl);
    if (base) add(`${base}DASHPlaylist.mpd`);
  } catch {
    add(mpdUrl);
  }
  return list;
}

async function runJob(job, signal) {
  const progress = (phase, percent, message) =>
    send({ type: 'job-progress', jobId: job.id, phase, percent, message });

  const cap = Number(job.maxShortSide) || 0;
  const wantsAudio = job.keepAudio !== false;

  const diag = { ladderCount: 0, ladderMax: 0, chosen: '', probed: [], manifest: 'none' };
  // 所有直链探测都走规范域，避免 packaged-media 的 403
  const mediaBase = canonicalMediaBase(job.mpdUrl || job.directUrl) || job.mpdUrl || job.directUrl || '';
  const nameOf = (url) => {
    try {
      return new URL(url).pathname.split('/').pop();
    } catch {
      return url;
    }
  };

  let videoUrl = '';
  let audioUrl = '';

  let manifest = null;
  let manifestUrl = job.mpdUrl;
  if (job.mpdUrl) {
    progress('manifest', 2, '正在读取视频清单…');
    let lastError = null;
    for (const candidate of manifestCandidates(job.mpdUrl)) {
      try {
        const response = await fetch(candidate, { signal, credentials: 'omit' });
        if (!response.ok) throw new Error(httpError(response.status));
        const parsed = parseMpd(await response.text(), candidate);
        diag.manifest = 'ok';
        if (!manifest || ladderMaxShortSide(parsed.video) > ladderMaxShortSide(manifest.video)) {
          manifest = parsed;
          manifestUrl = candidate;
        }
        // 档位已经够好就不必再试另一个域名
        if (ladderMaxShortSide(manifest.video) >= 720) break;
      } catch (error) {
        if (error?.name === 'AbortError') throw error;
        lastError = error;
      }
    }
    if (!manifest && lastError) {
      diag.manifest = lastError.message;
      progress('manifest', 3, `清单不可用（${lastError.message}），改用直链…`);
    }
  }

  if (manifest?.video?.length) {
    const picked = pickVideo(manifest.video, cap);
    videoUrl = picked?.url || '';
    diag.ladderCount = manifest.video.length;
    diag.ladderMax = ladderMaxShortSide(manifest.video);
    if (videoUrl && isCmafLadder(manifest.video)) {
      const original = await findOriginal(mediaBase || manifestUrl, diag.ladderMax, cap, signal, diag);
      if (original && original.shortSide > (picked?.shortSide || 0)) {
        videoUrl = original.url;
        progress('manifest', 5, `发现更高画质文件（短边 ${original.shortSide}），按原始画质下载…`);
      }
    }
    if (wantsAudio) {
      const audio = pickAudio(manifest.audio);
      if (audio) audioUrl = audio.url;
    }
  }

  if (!videoUrl) {
    // 清单读不到：按 CMAF 命名从高到低探，再不行就用页面给的直链
    const base = mediaBase || manifestUrl || job.directUrl;
    const direct = base ? await probeDirect(base, cap, signal, diag) : null;
    videoUrl = direct?.url || job.directUrl || '';
    if (wantsAudio && base) audioUrl = await guessAudio(base, signal);
  }

  if (!videoUrl) throw new Error('没有找到可下载的视频地址');
  diag.chosen = nameOf(videoUrl);

  progress('download', 6, '正在下载视频…');
  const videoBuffer = await fetchBuffer(videoUrl, {
    signal,
    budget: MAX_BYTES,
    onProgress: (received, total) => {
      const percent = total ? Math.round((received / total) * 44) : 10;
      progress('download', 6 + percent, `正在下载视频 ${formatSize(received)}${total ? ` / ${formatSize(total)}` : ''}…`);
    },
  });

  let audioBuffer = null;
  if (audioUrl) {
    progress('download-audio', 52, '正在下载音轨…');
    audioBuffer = await fetchBuffer(audioUrl, {
      signal,
      budget: MAX_BYTES,
      onProgress: (received, total) => {
        const percent = total ? Math.round((received / total) * 10) : 5;
        progress('download-audio', 52 + percent, `正在下载音轨 ${formatSize(received)}…`);
      },
    });
  }

  progress('mux', 64, '正在合成音视频…');
  const result = await muxVideo({
    videoBuffer,
    audioBuffer,
    onProgress: (event) => {
      // mux.mjs 里的百分比是 0-100 的合成进度，映射到 64-97
      const percent = 64 + Math.round((Number(event.percent) || 0) * 0.33);
      progress('mux', Math.min(97, percent), event.message);
    },
  });

  progress('done', 98, '正在生成文件…');
  return { ...result, diag };
}

function httpError(status) {
  if (status === 403) return '地址已失效（403），请刷新 Reddit 页面后重试';
  if (status === 404) return '视频不存在（404）';
  if (status === 429) return '请求太频繁（429），请稍后再试';
  return `服务器返回 ${status}`;
}

function formatSize(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

async function fetchBuffer(url, { signal, onProgress, budget }) {
  const response = await fetch(url, { signal, credentials: 'omit' });
  if (!response.ok) throw new Error(httpError(response.status));

  const total = Number(response.headers.get('content-length')) || 0;
  if (total && total > budget) {
    throw new Error(`视频有 ${formatSize(total)}，超过 ${formatSize(budget)} 的处理上限`);
  }
  if (!response.body) return response.arrayBuffer();

  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    chunks.push(value);
    received += value.length;
    if (received > budget) {
      try {
        await reader.cancel();
      } catch {}
      throw new Error(`文件超过 ${formatSize(budget)} 的处理上限`);
    }
    if (onProgress) onProgress(received, total);
  }

  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged.buffer;
}

function revoke(url) {
  if (!blobUrls.has(url)) return;
  blobUrls.delete(url);
  try {
    URL.revokeObjectURL(url);
  } catch {}
}

setInterval(() => {
  const now = Date.now();
  for (const [url, createdAt] of blobUrls) {
    if (now - createdAt > BLOB_TTL_MS) revoke(url);
  }
}, 60000);
