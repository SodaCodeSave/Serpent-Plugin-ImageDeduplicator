# 图片去重

简体中文 | [English](./README.en.md)

基于感知哈希找出 Serpent 资源库中的重复图片，自动保留更清晰的一张。确认预览后，其余图片移入回收站，可随时恢复。

## 功能

- **选中去重**：右键选中的图片 →「图片去重：选中图片」。
- **全库扫描**：工作区菜单 →「图片去重：扫描整个库」，先设置参数，再以可取消的后台 Job 执行。
- **判重算法**：将图片解码为 256x256 灰度图，计算 64 位 pHash；按汉明距离阈值（默认 8）分组，能识别缩放、重压缩、轻微调色后的同图。
- **清晰度排序**：像素数优先，同分辨率比较 256x256 归一化图上的拉普拉斯方差（锐度），再参考文件体积。每组保留评分最高的一张。
- **安全删除**：预览弹窗直接显示每组图片的缩略图、分辨率、清晰度分数和汉明距离；图片通过 Serpent 原生库媒体链接加载。每张图可单独勾选或取消勾选（支持全选/反选），取消勾选某张较模糊图即可保住它，每组始终自动保留最清晰 1 张。鼠标悬浮到缩略图上，光标处会浮出双图放大镜，同步显示「保留」与「待删」两张高清原图的同一位置，跟随指针移动取景，滚轮可调 1.5×–8× 倍率，页面背景为纯白 #fff。确认后仅对保留图也已勾选的组内、勾选的待删项调用 `assets.moveToTrash`，不是永久删除；点击取消或全部取消勾选不会移动任何图片。

## 运行模式与权限

本插件使用 `unrestricted` 模式，运行在本地 Node.js 子进程中，并调用 Serpent 自带的 FFmpeg / ffprobe 解码图片。非受限模式拥有完整 Node 能力，权限清单是 Serpent API 的能力门槛与风险披露，**不是**对 Node 代码的沙箱限制。插件不发起网络请求、不写入插件私有数据目录，也不捆绑原生模块、第三方二进制或 npm 依赖。

声明权限：`library.read`、`asset.read`、`content.read`、`trash.write`、`media.binaries`、`storage.read`、`ui.dialogs`、`ui.notify`、`job.manage`。

支持格式：JPG/JPEG、PNG、WebP、BMP、GIF（首帧）、AVIF、TIFF，具体取决于宿主 FFmpeg 构建。默认不处理链接资产，可在设置中开启。

## 设置项

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `similarity-threshold` | 8 | pHash 汉明距离阈值，越小越严格 |
| `min-pixels` | 0 | 跳过像素数低于该值的图片 |
| `max-image-bytes` | 20 | 跳过超过该体积（MB）的图片 |
| `workers` | 3 | 并发解码进程数 |
| `include-linked` | false | 是否包含链接资产 |

## 支持平台

`any` — 纯 JavaScript，无捆绑原生二进制；兼容 `darwin-arm64`、`darwin-x64`、`win32-x64`、`win32-arm64`、`linux-x64`、`linux-arm64`，使用 Serpent 自带的 FFmpeg / ffprobe。

## 安装

可在「设置 → 插件 → 插件社区」直接安装，或在「高级安装」中粘贴 `https://github.com/SodaCodeSave/Serpent-Plugin-ImageDeduplicator`，也可从[最新 Release](https://github.com/SodaCodeSave/Serpent-Plugin-ImageDeduplicator/releases/latest) 下载 `com.serpent.image-dedup-1.0.0-any.zip` 后选择「本地 ZIP」。安装后需在插件设置中信任并启用。

Release ZIP 内为平铺的相对 POSIX 路径，附带 `SHA256SUMS`；无需执行 `npm install` 或构建步骤。

## 许可

MIT
