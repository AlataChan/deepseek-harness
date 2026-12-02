# 镜头配方本地试用

适用于 Apple Silicon macOS 的本地评估。桌面包只播种本说明、模板索引和渲染入口。模板、Remotion、浏览器和 FFmpeg 由用户在本地按需准备。

1. 在确认适用许可后，将 [Video Shotcraft 源码](https://github.com/Vincentwei1021/video-shotcraft) 克隆到用户目录。用 [模板索引](ink-press.json) 的 `revision` 校验版本并检出对应提交。
2. 用用户自行安装的 Node/npm 在该克隆的 `template` 下运行 `npm ci --ignore-scripts`。使用 Node 24。渲染时显式提供已安装的 Chromium 或 Google Chrome 可执行文件。导出 MP4 前，使用 DMG 内的「设置视频工具.command」登记用户的 FFmpeg。
3. 在用户工作区创建一个 JSON 文件并选择模板主题或镜头。以下示例渲染 `wbr` 镜头，并将实际桌面截图替换进纸质主题的模板。

```json
{
  "shot": "wbr",
  "frame": 83,
  "screenshots": {
    "wbr-full.png": "desktop.png"
  }
}
```

`shot` 省略时使用完整模板。查看模板索引中的镜头 ID 和主题。 `frame` 是所选镜头内从零开始的预览帧。提供截图时使用默认 `ink-press` 主题，截图必须为项目目录中的 PNG。截取页面时先确认可展示的内容。预览和导出读取同一份 JSON。

在终端设置 `OCTOPUS_SHOTCRAFT_SOURCE` 为克隆根目录绝对路径，`OCTOPUS_SHOTCRAFT_BROWSER` 为浏览器可执行文件绝对路径。导出读取桌面设置记录中的用户 FFmpeg 前缀，也可显式传入 `OCTOPUS_MEDIA_HOME`。

```sh
node /path/to/shotcraft/render.mjs preview project.json preview.png
node /path/to/shotcraft/render.mjs render project.json export.mp4
```

已安装渲染器用只允许本地通信的子进程运行，读取固定模板和用户选定的截图。MP4 的画面由 Remotion 渲染，音效由 FFmpeg 在本地混入。命令只在成功后提交新文件，输出路径必须未被占用。打开桌面会话后，在「作品」面板选择「导入 MP4」，可将 20 MB 以内的成片加入作品列表。

## 桌面工程

核对适用许可后运行以下命令，登记已准备好的用户侧依赖。命令将本地路径写入当前配置的媒体目录。

```sh
node ~/.dsh/skills/conversation-media-creation/shotcraft/configure.mjs --accept-local-license /absolute/shotcraft /absolute/browser
```

在「作品 → 视频工程 → 镜头配方」选择主题、完整模板或单个镜头、静帧位置和截图替换。把真实 PNG 导入同一工作区后即可选择对应位置。保存修订，再预览静帧或导出。配方可以和普通时间线镜头合成，也可以独立导出。

本目录的镜头时间、主题、截图位置和音效索引整理自固定版本的 Video Shotcraft Ink Press 模板。DMG 携带这些索引及本地调用代码。模板画面、音效、字体和 Remotion 由操作者在本地准备，并按各自条款使用。 [随附 Shotcraft 许可证](LICENSE.txt) · [锁定版本的 Remotion 许可](https://github.com/remotion-dev/remotion/blob/v4.0.484/LICENSE.md)
