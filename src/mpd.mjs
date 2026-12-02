/**
 * 解析 DASH 的 MPD 清单，取出视频/音频各自的下载地址。
 *
 * Reddit 用的是 on-demand profile：每个 Representation 一个完整的 MP4 文件，
 * 例如 <BaseURL>DASH_2_4_M</BaseURL> 和 <BaseURL>audio</BaseURL>。
 * 这里同时兼容 SegmentList 的写法，其他写法给出明确报错。
 */

const ISO_DURATION = /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/;

function parseIsoDuration(value) {
  if (!value) return null;
  const match = ISO_DURATION.exec(String(value).trim());
  if (!match) return null;
  const [, years, months, days, hours, minutes, seconds] = match;
  const total =
    (Number(years) || 0) * 31536000 +
    (Number(months) || 0) * 2592000 +
    (Number(days) || 0) * 86400 +
    (Number(hours) || 0) * 3600 +
    (Number(minutes) || 0) * 60 +
    (Number(seconds) || 0);
  return total || null;
}

function elementChildren(element) {
  return [...(element?.childNodes || [])].filter((node) => node.nodeType === 1);
}

function byLocalName(element, name) {
  return elementChildren(element).filter((node) => node.localName === name || node.nodeName === name);
}

function descendants(root) {
  const out = [];
  const walk = (node) => {
    for (const child of elementChildren(node)) {
      out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
}

/** 收集从 MPD 根到该节点的所有 BaseURL，逐级解析成绝对地址。 */
function resolveBaseUrl(element, documentUrl) {
  const chain = [];
  for (let node = element; node && node.nodeType === 1; node = node.parentNode) {
    const bases = byLocalName(node, 'BaseURL');
    if (bases.length) chain.unshift(bases[0].textContent.trim());
  }
  let url = documentUrl;
  for (const part of chain) {
    if (!part) continue;
    try {
      url = new URL(part, url).href;
    } catch {
      return null;
    }
  }
  return url;
}

/** SegmentList 的写法：把所有分片拼成一个地址数组。 */
function segmentListUrls(representation, documentUrl) {
  const lists = byLocalName(representation, 'SegmentList');
  if (!lists.length) return null;
  const urls = [];
  for (const list of lists) {
    const init = byLocalName(list, 'Initialization')[0];
    const initSource = init?.getAttribute('sourceURL');
    if (initSource) urls.push(new URL(initSource, documentUrl).href);
    for (const segment of byLocalName(list, 'SegmentURL')) {
      const media = segment.getAttribute('media') || segment.getAttribute('mediaRange');
      if (media) urls.push(new URL(media, documentUrl).href);
    }
  }
  return urls.length ? urls : null;
}

function representationInfo(representation, documentUrl, mimeHint) {
  const mime = representation.getAttribute('mimeType') || mimeHint || '';
  const bandwidth = Number(representation.getAttribute('bandwidth')) || 0;
  const codecs = representation.getAttribute('codecs') || '';
  const height = Number(representation.getAttribute('height')) || 0;
  const width = Number(representation.getAttribute('width')) || 0;
  const baseUrl = resolveBaseUrl(representation, documentUrl);
  const segments = baseUrl ? null : segmentListUrls(representation, documentUrl);
  const url = baseUrl || (segments ? segments[0] : null);
  if (!url) return null;

  const audioChannel = byLocalName(representation, 'AudioChannelConfiguration')[0];
  return {
    url,
    segments,
    mime,
    codecs,
    bandwidth,
    width,
    height,
    // 竖屏视频的「1080p」指的是短边 1080，而不是高 1920
    shortSide: width && height ? Math.min(width, height) : height,
    sampleRate: Number(representation.getAttribute('audioSamplingRate')) || 0,
    channels: Number(audioChannel?.getAttribute('value')) || 0,
    isVideo: /video/i.test(mime) || Boolean(height),
    isAudio: /audio/i.test(mime) || (Boolean(codecs) && /mp4a|opus|ac-3|ec-3/i.test(codecs) && !height),
  };
}

/**
 * 同一分辨率下优先选兼容性最好的编码：H.264 > VP9 > AV1 > HEVC。
 * H.264 在 Windows 自带播放器、剪辑软件、旧设备上都能直接放，所以排在最前。
 */
function codecRank(codecs = '') {
  const value = String(codecs).toLowerCase();
  if (value.startsWith('avc') || value.startsWith('h264')) return 0;
  if (value.startsWith('vp09') || value.startsWith('vp9')) return 1;
  if (value.startsWith('av01') || value.startsWith('av1')) return 2;
  if (value.startsWith('hvc') || value.startsWith('hev') || value.startsWith('h265')) return 3;
  return 4;
}

/**
 * @param {string} xmlText MPD 文本
 * @param {string} documentUrl MPD 自身的地址（用于解析相对 BaseURL）
 * @returns {{duration: number|null, video: Array, audio: Array}}
 */
export function parseMpd(xmlText, documentUrl) {
  if (typeof DOMParser === 'undefined') throw new Error('当前环境缺少 DOMParser');
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  const root = doc.documentElement;
  if (!root || root.localName !== 'MPD' && root.nodeName !== 'MPD') {
    const error = doc.getElementsByTagName('parsererror')[0];
    throw new Error(error ? '清单解析失败' : '这不是一个有效的 MPD 清单');
  }

  const duration = parseIsoDuration(root.getAttribute('mediaPresentationDuration'));

  const video = [];
  const audio = [];
  for (const adaptation of descendants(root).filter((node) => node.localName === 'AdaptationSet')) {
    const mimeHint = adaptation.getAttribute('mimeType') || '';
    for (const representation of byLocalName(adaptation, 'Representation')) {
      const info = representationInfo(representation, documentUrl, mimeHint);
      if (!info) continue;
      if (info.isVideo) video.push(info);
      else if (info.isAudio) audio.push(info);
    }
  }

  video.sort(
    (a, b) =>
      b.shortSide - a.shortSide ||
      codecRank(a.codecs) - codecRank(b.codecs) ||
      b.bandwidth - a.bandwidth,
  );
  audio.sort((a, b) => b.bandwidth - a.bandwidth);

  return { duration, video, audio };
}

/** 清单里最高一档的短边（用来判断是否还需要去探原始画质文件）。 */
export function ladderMaxShortSide(videoList) {
  let max = 0;
  for (const item of videoList) {
    if (item.shortSide > max) max = item.shortSide;
  }
  return max;
}

/**
 * 按「短边不超过 maxShortSide」挑选视频档位，maxShortSide 为 0 表示不限。
 * Reddit 的 1080p / 720p 都是按短边标的，竖屏视频也适用。
 */
export function pickVideo(videoList, maxShortSide = 0) {
  if (!videoList.length) return null;
  if (!maxShortSide) return videoList[0];
  const candidates = videoList.filter((item) => (item.shortSide || item.height) <= maxShortSide);
  if (candidates.length) return candidates[0];
  // 清单里没有低于上限的档位时，退回最接近的一档
  return videoList[videoList.length - 1] || videoList[0];
}

export function pickAudio(audioList) {
  return audioList[0] || null;
}
