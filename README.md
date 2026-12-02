# Reddit 视频下载器（Chrome 扩展）

在 Reddit 网页上把视频（**带声音**）一键存成 MP4。Reddit 把视频拆成「视频轨 + 音轨」两个文件分别下发，
这个扩展在浏览器本地把两轨重新封装回一个 MP4 —— 不转码、不降画质、不上传任何数据。

![面板截图](_test/run/ui-panel.png)

## 安装

1. 打开 `chrome://extensions/`
2. 右上角打开「开发者模式」
3. 点「加载已解压的扩展程序」，选择本目录 `reddit-video-downloader`
4. 装好后**刷新一次已打开的 Reddit 页面**（内容脚本需要在页面加载时注入）

> 这类下载器不满足 Chrome 应用商店的上架政策，只能以「已解压」方式本地加载。
> 需要 Chrome 116 或更高版本。

### 更新到新版本时

面板标题右边会显示当前版本（如 `v1.0.3`）。如果更新后这里还是旧版本号，说明 Chrome 仍在用
缓存里的旧代码 —— 在 `chrome://extensions/` 里把扩展**移除后重新加载**（只点刷新有时不够，
Service Worker 有代码缓存），再刷新 Reddit 页面。

## 使用

- **页面内**：Reddit 页面右下角会出现橙色下载按钮，数字是识别到的视频数量。
  点开后可以选画质（最佳 / ≤1080p / ≤720p / ≤480p）、逐个下载或「全部下载」。
- **工具栏弹窗**：点扩展图标，同样能看到当前页面上的视频列表。

下载完成的文件会出现在浏览器的默认下载目录，文件名形如
`Reddit_r_aww_帖子标题_zv89llsvexdz.mp4`。

## 它是怎么工作的

```
页面 DOM ──► 找到 v.redd.it 视频 ID ──► 拉取 DASH 清单 (DASHPlaylist.mpd)
                                          │
                    ┌─────────────────────┴─────────────────────┐
                    ▼                                           ▼
             视频轨 (DASH_2_4_M 等)                     音轨 (audio)
                    └─────────────────────┬─────────────────────┘
                                          ▼
                        mp4box.js 解封装 ──► mp4-muxer 重新封装
                                          ▼
                               Blob ──► chrome.downloads 保存
```

- 视频 ID 的来源按优先级依次尝试：播放器属性里的 `packaged-media-json` / `src` → 页面里任意
  `v.redd.it` 地址反推 `DASHPlaylist.mpd` → 后台用 `webRequest` 记录播放器真实请求的地址兜底。
- **原始画质优先**：Reddit 的 DASH 清单经常是截断的（例：清单最高只到 `720×900`，而原始 `1080×1350`
  仍以 `CMAF_1080.mp4` 单独提供）。扩展选完清单档位后，会沿用清单的命名规则向上探测更高的
  `CMAF_<短边>.mp4`，能取到更高清的文件就优先用它，取不到才回落到清单档位。
- **统一归一域名**：部分视频页面给的是 `packaged-media.redd.it` 的地址，而那个域对匿名请求一律 403
  （清单和媒体文件都是），且档位更少。扩展会把地址归一到公开可取的 `https://v.redd.it/{id}/`，
  再取清单和画质。
- 画质选项里的 1080p / 720p / 480p 按**短边**判定（和 Reddit、播放器的叫法一致），竖屏视频同样适用。
- 清单因为签名过期返回 403 时，会跳过清单、直接按命名探测可用的最高画质文件 + 音轨，仍然能下。
- 解封装 / 封装全部是**搬运已编码的数据**，不解码、不重编码，所以画质、码率、帧数与原始文件一致。
- 合成在离屏文档（offscreen document）里完成，这是 MV3 里唯一能同时使用 `fetch` 与
  `URL.createObjectURL` 的地方。

## 能力与限制

**支持**

- Reddit 站内托管视频（`v.redd.it` / `packaged-media.redd.it`），包括只有视频没有声音的 GIF 类视频
- H.264 / VP9 编码的视频轨（同一分辨率下优先选 H.264，兼容性最好；只有 VP9 时也能正常合成）
- 任意画质档位（清单里有什么档位就能下什么档位）
- 帖子页 / 首页 / 子版列表等信息流页面（自动识别，滚动加载的新帖也会被发现）

**不支持**

- 外链视频：YouTube、Streamable、Imgur 等第三方嵌入（这些不归 Reddit 托管）
- 直播、Reddit 广告视频
- 单文件超过 512 MB 的视频（避免把浏览器内存吃满）

**已知取舍**

- 合成时会把整段视频读进内存，100 MB 以内的短视频体验最好；特别大的视频可能较慢或失败。
- 为了拿原始画质，下载前会额外发 2～3 个 `HEAD` 请求探测更高档位，通常只多花几百毫秒。
- Reddit 改版后如果播放器 DOM 完全读不到，会退回到「抓请求地址」模式，此时标题会取自页面标题。
- AV1 / HEVC 编码属于「尽力而为」：mp4-muxer 对 AV1 只能写出最小化的 `av1C`，个别播放器可能不认；
  遇到这类视频如果打不开，用画质选项降到 H.264 档位即可。

## 隐私

- 没有任何服务器，扩展不发起除 Reddit 视频地址外的请求。
- 不收集、不上报任何数据；设置只存在本地 `chrome.storage.local`。

## 开发与测试

```bash
# 1. 核心合成逻辑：用真实 Reddit 分轨文件验证 H.264 / VP9 两条路径（无需浏览器）
node _test/mux-test.mjs

# 2. DASH 清单解析：用真实 MPD 验证档位挑选、编码优先级与地址解析
node _test/mpd-test.mjs        # 首次需 cd _test && npm install

# 3. 端到端：无头 Chrome 加载扩展 → 夹具页 → 点击下载 → 校验产物与播放
#    覆盖 5 种情况：H.264+音轨 / 反推清单地址 / VP9 / 原始画质探测 / 清单 403 兜底
node _test/e2e.mjs

# 可选：用 Chrome 的 WebCodecs 重新生成 VP9 测试素材
node _test/make-vp9.mjs
```

`_test/e2e.mjs` 会在 `_test/build/ext` 生成一份测试用扩展（多匹配一个 `http://127.0.0.1/*`），
用 CDP 把 `v.redd.it` 的请求拦截并返回真实分轨样本，因此测试不依赖外网、也不会真的访问 Reddit。
它跑完会给出逐项 PASS/FAIL，并把面板截图存到 `_test/run/ui-*.png`。

`_test/probe-*.mjs` 是排查下载行为时留下的探针脚本（定位到本机 Chrome 上
`Browser.setDownloadBehavior` 会让下载被取消，所以 E2E 改用 profile 里的下载目录设置），
不属于扩展运行时的一部分。

### 目录结构

```
manifest.json          MV3 清单
src/background.js      任务调度、抓包兜底、交给 chrome.downloads
src/content.js         页面内识别 + 悬浮按钮/面板 UI
src/content.css        面板样式（限定在 #rvd-host 下）
src/offscreen.{html,js}离屏文档：下载分轨并调用合成
src/mpd.mjs            DASH 清单解析（纯函数，可单测）
src/mux.mjs            mp4box 解封装 + mp4-muxer 封装（纯函数，可单测）
src/popup.{html,css,js} 工具栏弹窗
vendor/                mp4box.js (BSD-3)、mp4-muxer (MIT)，均为原样内置
icons/                 图标
```

## 第三方

- [mp4box.js](https://github.com/gpac/mp4box.js) — BSD-3-Clause，见 `vendor/mp4box-LICENSE`
- [mp4-muxer](https://github.com/Vanilagy/mp4-muxer) — MIT，见 `vendor/mp4-muxer-LICENSE`

## 免责声明

仅供下载你有权保存的内容。请遵守 Reddit 服务条款与内容作者的版权要求，不要用于二次分发。
