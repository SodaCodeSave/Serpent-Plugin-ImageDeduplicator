# 图片去重

简体中文 | [English](./README.en.md)

基于感知哈希找出 Serpent 资源库中的重复图片，自动保留更清晰的一张。确认预览后，其余图片移入回收站，可随时恢复。

## 功能

- **选中去重**：右键选中的图片 →「图片去重：选中图片」。
- **全库扫描**：工作区菜单 →「图片去重：扫描整个库」，先设置参数，再以可取消的后台 Job 执行。
- **判重算法**：将图片解码为 256x256 灰度图，计算 64 位 pHash；按汉明距离阈值（默认 8）分组，能识别缩放、重压缩、轻微调色后的同图。
- **增量扫描**：默认按当前资源库、资产 ID、内容修订号及体积缓存尺寸、锐度、pHash 和 SHA-256；未修改的托管图片无需读取内容或重复解码。相同 SHA-256 的文件在单次扫描中共享解码结果。链接资产及缺少修订号的资产每次读取，缓存损坏或不可用时自动重新计算。
- **完全重复模式**：只查找字节完全相同的文件，不将视觉相似的图片归为重复。全库扫描可临时关闭缓存或选择「本次忽略旧缓存并重新计算」，预览显示缓存/复用/解码数量。
- **清晰度排序**：像素数优先，同分辨率比较 256x256 归一化图上的拉普拉斯方差（锐度），再参考文件体积。每组保留评分最高的一张。
- **安全删除**：预览弹窗直接显示每组图片的缩略图、分辨率、清晰度分数和汉明距离；图片通过 Serpent 原生库媒体链接加载。每张图可单独勾选或取消勾选（支持全选/反选），取消勾选某张较模糊图即可保住它，每组始终自动保留最清晰 1 张。鼠标悬浮到缩略图上，光标处会浮出双图放大镜，同步显示「保留」与「待删」两张高清原图的同一位置，跟随指针移动取景，滚轮可调 1.5×–8× 倍率，页面背景为纯白 #fff。确认后仅对保留图也已勾选的组内、勾选的待删项调用 `assets.moveToTrash`，不是永久删除；点击取消或全部取消勾选不会移动任何图片。提交前重新检查选中的保留图和候选项是否发生变化，变更项会被跳过。

## 运行模式与权限

本插件使用 `unrestricted` 模式，运行在本地 Node.js 子进程中，并调用 Serpent 自带的 FFmpeg / ffprobe 解码图片。非受限模式拥有完整 Node 能力，权限清单是 Serpent API 的能力门槛与风险披露，**不是**对 Node 代码的沙箱限制。插件不发起网络请求；仅将可再生成的特征缓存写到宿主分配的本机用户级插件私有目录（不含图片、文件名或路径，不参与库同步，每库最多 30,000 条/12 MiB），不捆绑原生模块、第三方二进制或 npm 依赖。

声明权限：`library.read`、`asset.read`、`content.read`、`trash.write`、`media.binaries`、`storage.read`、`ui.dialogs`、`ui.notify`、`job.manage`、`data.files`（本机缓存）。

支持格式：JPG/JPEG、PNG、WebP、BMP、GIF（首帧）、AVIF、TIFF，具体取决于宿主 FFmpeg 构建。默认不处理链接资产，可在设置中开启。

## 设置项

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `similarity-threshold` | 8 | pHash 汉明距离阈值，越小越严格 |
| `min-pixels` | 0 | 跳过像素数低于该值的图片 |
| `max-image-bytes` | 20 | 跳过超过该体积（MB）的图片 |
| `workers` | 3 | 并发解码进程数 |
| `include-linked` | false | 是否包含链接资产 |
| `use-cache` | true | 使用本机增量特征缓存 |
| `exact-only` | false | 仅匹配 SHA-256 完全相同的文件 |

## 支持平台

`any` — 纯 JavaScript，无捆绑原生二进制；兼容 `darwin-arm64`、`darwin-x64`、`win32-x64`、`win32-arm64`、`linux-x64`、`linux-arm64`，使用 Serpent 自带的 FFmpeg / ffprobe。

## 安装

需要 Serpent 0.4.1 或更新版本。升级后请确认新增的本机插件数据目录权限。

可在「设置 → 插件 → 插件社区」直接安装，或在「高级安装」中粘贴 `https://github.com/SodaCodeSave/Serpent-Plugin-ImageDeduplicator`，也可从[最新 Release](https://github.com/SodaCodeSave/Serpent-Plugin-ImageDeduplicator/releases/latest) 下载 `com.serpent.image-dedup-*-any.zip` 后选择「本地 ZIP」。安装后需在插件设置中信任并启用。

Release ZIP 内为平铺的相对 POSIX 路径，附带 `SHA256SUMS`；无需执行 `npm install` 或构建步骤。

## 开发测试

Linux 上使用 Node.js 20+ 和 FFmpeg/ffprobe 执行 `node --test tests/dedup.test.js`（也可通过 `FFMPEG`、`FFPROBE` 指定可执行文件）。可选 Chromium 预览回归：安装 Python Playwright 后运行 `CHROMIUM=/path/to/chromium python tests/preview-fixture.py`。测试使用合成图片，不操作真实资源库。

## 许可

MIT
