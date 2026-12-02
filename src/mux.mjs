/**
 * 纯 JS 的 MP4 轨道合成（remux，不转码）。
 *
 * Reddit 把一条视频拆成两个文件：DASH 视频轨（无音轨）和 DASH 音轨。
 * 浏览器里没有 ffmpeg，所以这里用 mp4box.js 解封装出压缩样本，
 * 再用 mp4-muxer 按原始编码数据重新封装成一个带声音的 MP4 ——
 * 全程只搬运编码后的数据，画质和码率不受任何影响。
 */

import { createFile, DataStream } from '../vendor/mp4box.all.mjs';
import { Muxer, ArrayBufferTarget } from '../vendor/mp4-muxer.mjs';

const US = 1_000_000;

/**
 * 解析 MP4。mp4box 在 flush() 之后会释放 mdat 数据，因此采样提取必须
 * 在 onReady 回调里立刻挂上（此时数据还在缓冲区内）。
 *
 * @param {ArrayBuffer} arrayBuffer
 * @param {(file: any, info: any) => void} [setup] onReady 时调用，用来 setExtractionOptions/start
 */
export function parseMp4(arrayBuffer, setup) {
  return new Promise((resolve, reject) => {
    const file = createFile();
    let settled = false;
    file.onError = (error) => {
      if (settled) return;
      settled = true;
      reject(new Error(`无法解析 MP4 文件：${error}`));
    };
    file.onReady = (info) => {
      if (settled) return;
      try {
        if (setup) setup(file, info);
      } catch (error) {
        settled = true;
        reject(error);
        return;
      }
      settled = true;
      resolve({ file, info });
    };
    try {
      arrayBuffer.fileStart = 0;
      file.appendBuffer(arrayBuffer);
      file.flush();
    } catch (error) {
      if (settled) return;
      settled = true;
      reject(error);
    }
  });
}

/** 读出轨道摘要，用于判断“这条视频到底有没有声音”。 */
export async function probeMp4(arrayBuffer) {
  const { info } = await parseMp4(arrayBuffer);
  const video = info.videoTracks?.[0];
  const audio = info.audioTracks?.[0];
  return {
    duration: info.duration && info.timescale ? info.duration / info.timescale : 0,
    video: video
      ? {
          codec: video.codec,
          width: video.video?.width || 0,
          height: video.video?.height || 0,
          frames: video.nb_samples,
        }
      : null,
    audio: audio
      ? {
          codec: audio.codec,
          channels: audio.audio?.channel_count || 2,
          sampleRate: audio.audio?.sample_rate || 48000,
          frames: audio.nb_samples,
        }
      : null,
  };
}

function normalizeVideoCodec(codec = '') {
  const value = String(codec).toLowerCase();
  if (value.startsWith('avc') || value.startsWith('h264')) return 'avc';
  if (value.startsWith('hvc') || value.startsWith('hev') || value.startsWith('h265')) return 'hevc';
  if (value.startsWith('vp09') || value.startsWith('vp9')) return 'vp9';
  if (value.startsWith('av01') || value.startsWith('av1')) return 'av1';
  return null;
}

function normalizeAudioCodec(codec = '') {
  const value = String(codec).toLowerCase();
  if (value.startsWith('mp4a') || value.startsWith('aac')) return 'aac';
  if (value.startsWith('opus')) return 'opus';
  return null;
}

/** 把 mp4box 解析出来的 box 序列化成字节，并去掉 8 字节 box 头。 */
function serializeBoxPayload(box) {
  const stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
  box.write(stream);
  return new Uint8Array(stream.buffer).slice(8);
}

// vpcC 里的色彩原语编号 → mp4-muxer 认识的枚举名（它只认这几种，其余回落到 bt709）
const VPC_PRIMARIES = { 1: 'bt709', 5: 'bt470bg', 6: 'smpte170m' };
const VPC_TRANSFER = { 1: 'bt709', 6: 'smpte170m', 13: 'iec61966-2-1' };
const VPC_MATRIX = { 1: 'bt709', 5: 'bt470bg', 6: 'smpte170m' };

const pad2 = (value) => String(value).padStart(2, '0');

/**
 * 组装 mp4-muxer 需要的 decoderConfig。
 * AVC / HEVC 只要 avcC / hvcC；VP9 额外需要完整 codec 串和色彩空间（否则 mp4-muxer 会拒绝写 vpcC）。
 */
function buildVideoDecoderConfig(kind, entry, rawCodec) {
  if (kind === 'avc') {
    if (!entry?.avcC) throw new Error('视频轨缺少 avcC 配置信息');
    return { description: serializeBoxPayload(entry.avcC) };
  }
  if (kind === 'hevc') {
    if (!entry?.hvcC) throw new Error('视频轨缺少 hvcC 配置信息');
    return { description: serializeBoxPayload(entry.hvcC) };
  }
  if (kind === 'vp9') {
    const box = entry?.vpcC;
    const profile = Number(box?.profile ?? 0);
    const level = Number(box?.level ?? 10);
    const bitDepth = Number(box?.bitDepth ?? 8);
    const codec =
      /^vp09(?:\.|$)/i.test(String(rawCodec || ''))
        ? String(rawCodec)
        : `vp09.${pad2(profile)}.${pad2(level)}.${pad2(bitDepth)}`;
    return {
      codec,
      colorSpace: {
        primaries: VPC_PRIMARIES[box?.colourPrimaries] || 'bt709',
        transfer: VPC_TRANSFER[box?.transferCharacteristics] || 'bt709',
        matrix: VPC_MATRIX[box?.matrixCoefficients] || 'bt709',
        fullRange: Boolean(box?.videoFullRangeFlag),
      },
    };
  }
  if (kind === 'av1') {
    return entry?.av1C ? { description: serializeBoxPayload(entry.av1C) } : {};
  }
  throw new Error(`暂不支持 ${rawCodec || '该'} 视频编码`);
}

/** AAC 的 AudioSpecificConfig（DecoderSpecificInfo）。拿不到就按采样率/声道数现算。 */
function readAacDescription(entry, channels, sampleRate) {
  const esd = entry?.esds?.esd;
  if (esd) {
    const stack = [esd];
    while (stack.length) {
      const node = stack.pop();
      if (!node) continue;
      if (node.tag === 0x05 && node.data?.length) return new Uint8Array(node.data);
      for (const child of node.descs || []) stack.push(child);
    }
  }
  const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  let index = rates.indexOf(Number(sampleRate));
  if (index < 0) index = 4;
  const value = (2 << 11) | (index << 7) | (Math.min(7, Math.max(1, Number(channels) || 2)) << 3);
  return new Uint8Array([(value >> 8) & 0xff, value & 0xff]);
}

function firstTimestamp(samples) {
  let min = Infinity;
  for (const sample of samples) {
    const value = Math.min(sample.dts, sample.cts) / sample.timescale;
    if (value < min) min = value;
  }
  return Number.isFinite(min) ? min : 0;
}

/**
 * 在 onReady 里立刻挂上样本提取，返回 id → { samples, entry }。
 */
function createCollector() {
  const buckets = new Map();
  return {
    buckets,
    configure(file, info) {
      const tracks = [...(info.videoTracks || []).slice(0, 1), ...(info.audioTracks || []).slice(0, 1)];
      for (const track of tracks) {
        const bucket = { id: track.id, type: track.type, samples: [], entry: null };
        try {
          bucket.entry = file.getTrackById(track.id)?.mdia?.minf?.stbl?.stsd?.entries?.[0] || null;
        } catch {
          bucket.entry = null;
        }
        buckets.set(track.id, bucket);
        file.setExtractionOptions(track.id, track.id, { nbSamples: 2000 });
      }
      file.onSamples = (_id, user, batch) => {
        const bucket = buckets.get(user) || buckets.get(_id);
        if (!bucket) return;
        for (const sample of batch) bucket.samples.push(sample);
      };
      file.start();
    },
  };
}

/**
 * 合成：视频轨 + 音轨 → 一个 MP4。
 *
 * @param {ArrayBuffer} videoBuffer 视频文件（可能已含音轨）
 * @param {ArrayBuffer|null} audioBuffer 单独的音轨文件
 * @returns {Promise<{buffer: ArrayBuffer, width: number, height: number, duration: number,
 *                    frames: number, audioFrames: number, videoCodec: string, audioCodec: string|null}>}
 */
export async function muxVideo({ videoBuffer, audioBuffer = null, onProgress = () => {} }) {
  onProgress({ stage: 'parse', percent: 4, message: '正在解析视频轨…' });

  const videoCollector = createCollector();
  const { info: videoInfo } = await parseMp4(videoBuffer, (file, info) => videoCollector.configure(file, info));
  const videoTrack = videoInfo.videoTracks?.[0];
  if (!videoTrack) throw new Error('这个文件中没有可用的视频轨');

  const videoCodec = normalizeVideoCodec(videoTrack.codec);
  if (!videoCodec) throw new Error(`暂不支持的视频编码：${videoTrack.codec || '未知'}`);

  const videoBucket = videoCollector.buckets.get(videoTrack.id);
  const videoSamples = videoBucket?.samples || [];
  if (!videoSamples.length) throw new Error('没有读到任何视频帧');

  const configBox = videoBucket.entry?.avcC || videoBucket.entry?.hvcC || videoBucket.entry?.vpcC || videoBucket.entry?.av1C;
  if (!configBox && videoCodec !== 'vp9') throw new Error('视频轨缺少编码配置信息');
  const videoDecoderConfig = buildVideoDecoderConfig(videoCodec, videoBucket.entry, videoTrack.codec);

  let audioSamples = [];
  let audioTrackInfo = null;
  let audioEntry = null;

  if (audioBuffer) {
    onProgress({ stage: 'parse', percent: 30, message: '正在解析音轨…' });
    const audioCollector = createCollector();
    const { info: audioInfo } = await parseMp4(audioBuffer, (file, info) => audioCollector.configure(file, info));
    audioTrackInfo = audioInfo.audioTracks?.[0] || null;
    if (audioTrackInfo) {
      const bucket = audioCollector.buckets.get(audioTrackInfo.id);
      audioSamples = bucket?.samples || [];
      audioEntry = bucket?.entry || null;
    }
  } else if (videoInfo.audioTracks?.[0]) {
    audioTrackInfo = videoInfo.audioTracks[0];
    const bucket = videoCollector.buckets.get(audioTrackInfo.id);
    audioSamples = bucket?.samples || [];
    audioEntry = bucket?.entry || null;
  }

  let audioCodec = audioTrackInfo ? normalizeAudioCodec(audioTrackInfo.codec) : null;
  const audioReady = Boolean(audioCodec && audioSamples.length);
  if (!audioReady) audioCodec = null;

  const audioChannels = audioTrackInfo?.audio?.channel_count || 2;
  const audioSampleRate = audioTrackInfo?.audio?.sample_rate || 48000;
  let audioDescription = null;
  if (audioReady) {
    audioDescription =
      audioCodec === 'aac'
        ? readAacDescription(audioEntry, audioChannels, audioSampleRate)
        : audioEntry?.dOps
          ? serializeBoxPayload(audioEntry.dOps)
          : null;
    if (!audioDescription) throw new Error('音轨缺少编码配置信息');
  }

  onProgress({ stage: 'mux', percent: 62, message: '正在合成音视频…' });

  const width = videoTrack.video?.width || 0;
  const height = videoTrack.video?.height || 0;

  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: videoCodec, width, height },
    audio: audioReady
      ? { codec: audioCodec, numberOfChannels: audioChannels, sampleRate: audioSampleRate }
      : undefined,
    fastStart: 'in-memory',
    firstTimestampBehavior: 'cross-track-offset',
  });

  // mp4-muxer 不接受负时间戳；先整体平移，保持两条轨道的相对位置。
  const firstVideo = firstTimestamp(videoSamples);
  const firstAudio = audioReady ? firstTimestamp(audioSamples) : Infinity;
  const shift = Math.min(firstVideo, firstAudio) < 0 ? -Math.min(firstVideo, firstAudio) : 0;
  const videoFirst = firstVideo + shift;
  const audioFirst = firstAudio + shift;

  const pushVideo = () => {
    const total = videoSamples.length;
    for (let i = 0; i < total; i += 1) {
      const sample = videoSamples[i];
      const ts = (sample.cts / sample.timescale + shift) * US;
      const dts = (sample.dts / sample.timescale + shift) * US;
      const duration = Math.max(1, (sample.duration / sample.timescale) * US);
      muxer.addVideoChunkRaw(
        sample.data,
        sample.is_sync ? 'key' : 'delta',
        ts,
        duration,
        i === 0 ? { decoderConfig: videoDecoderConfig } : undefined,
        ts - dts,
      );
      if (i % 150 === 0) {
        onProgress({
          stage: 'mux',
          percent: 62 + Math.round((i / total) * (audioReady ? 20 : 34)),
          message: `正在合成视频 ${i + 1} / ${total} 帧…`,
        });
      }
    }
  };

  const pushAudio = () => {
    const total = audioSamples.length;
    for (let i = 0; i < total; i += 1) {
      const sample = audioSamples[i];
      const ts = (sample.cts / sample.timescale + shift) * US;
      const duration = Math.max(1, (sample.duration / sample.timescale) * US);
      muxer.addAudioChunkRaw(
        sample.data,
        'key',
        ts,
        duration,
        i === 0 ? { decoderConfig: { description: audioDescription } } : undefined,
      );
      if (i % 500 === 0 && total > 500) {
        onProgress({
          stage: 'mux',
          percent: 82 + Math.round((i / total) * 14),
          message: `正在合成音频 ${i + 1} / ${total} 帧…`,
        });
      }
    }
  };

  // 先塞入起始更早的那条轨道，保证 cross-track-offset 的基准只算一次。
  if (audioReady && audioFirst < videoFirst) {
    pushAudio();
    pushVideo();
  } else {
    pushVideo();
    if (audioReady) pushAudio();
  }

  onProgress({ stage: 'finalize', percent: 97, message: '正在写入文件…' });
  muxer.finalize();
  const buffer = muxer.target.buffer;
  if (!buffer || !buffer.byteLength) throw new Error('合成结果为空');

  return {
    buffer,
    width,
    height,
    duration: Math.max(
      videoSamples[videoSamples.length - 1].cts / videoSamples[videoSamples.length - 1].timescale,
      audioReady ? audioSamples[audioSamples.length - 1].cts / audioSamples[audioSamples.length - 1].timescale : 0,
    ),
    frames: videoSamples.length,
    audioFrames: audioSamples.length,
    videoCodec: videoTrack.codec,
    audioCodec: audioReady ? audioTrackInfo.codec : null,
    hasAudio: audioReady,
  };
}
