# dsh-preview-all

在 DSH 右侧边栏补充音视频、压缩包、字体、相机 RAW、文档和二进制文件预览。点开一个 `bundle.zip`、`tool.exe`、`MyFont.woff2`、`notes.rtf`、`raw.dng`，侧边栏会打开对应的面板；具体内容能否解码取决于文件变体、大小限制和浏览器能力。

插件保留 Markdown、HTML、常见图片、PDF、Office 文档和源代码等已有预览的入口，只认领下表列出的扩展名。每个类别有对应的呈现方式：

| 类别 | 扩展名 | 面板 |
| --- | --- | --- |
| 音视频（42） | `mp4 m4v mov webm ogv mkv avi wmv flv m2ts vob rmvb` `mp3 flac wav ogg opus m4a aac wma ape wv` … | HTML5 播放器（见下） |
| 压缩包（40） | `zip 7z rar tar gz bz2 xz zst tgz cab` `jar war apk ipa nupkg vsix crx xpi whl` `epub cbz cbr` `wps et dps` `blend1 fig kra ora sketch xd` … | 条目清单 + 就地预览文本/图片 |
| 字体（7） | `ttf otf ttc woff woff2 eot pfb` | 用 `@font-face` 加载的样张 + 字体元数据 |
| 相机 RAW / 图层（10） | `tif tiff psd psb dng cr2 nef arw rw2 orf` | 优先提取完整内嵌 JPEG；否则主机解码 PNG，失败后尝试可选 ImageMagick |
| 图片容器（5） | `avif heic heif hif jxl` | 浏览器解码；失败后尝试可选 ImageMagick 转换 |
| 文档（22） | `rtf odt ods odp odg fodt fods fodp sxw sxc sxi` `docm dotm dotx xlsm xltm xltx pptm potm potx ppsm ppsx` | 主机端静态 HTML 内容预览，在沙箱 iframe 里显示 |
| 其他二进制（38） | `exe dll so dylib bin obj wasm class pyc` `dmg iso msi deb rpm` `sqlite db pdb sys dmp` `ai eps ps icns cur crash pak dat` | 识别格式 + 文件头十六进制 |

客户端一共自动认领 164 个扩展名；表中数量按认领范围统计，媒体的 `.ts` / `.mts` 保留 Host 识别，不抢占源码 tab。显式以 `kind: "preview-all"` 打开时接受所有合法文件地址，包括无扩展名、未知后缀和 `.ts` 视频；未知格式显示识别结果与文件头。认领表示会打开对应面板，不保证每种内部编码都能预览。每个面板及读取失败页都有“下载”和“重新加载”，失败页保留服务端限制详情。

## 播放器

音视频面板保留原来的完整功能：

- **右键菜单**（或点播放器下方的速度按钮）：速度档位 0.5×–4×、±0.1 微调，以及播放、快进退、逐帧（近似）、截图、循环、静音、画中画、全屏、从头播放。
- **快捷键**（先点一下播放器）：空格 播放/暂停；←/→ 5 秒，Ctrl+←/→ 30 秒；↑/↓ 音量；M 静音；`,`/`.` 逐帧（近似步进）；C/X 加减 0.1×，Z 恢复 1.0×；0–9 跳到 0%–90%；Home 从头；F 或 Enter 全屏；Ctrl+C 复制当前画面；Ctrl+S 保存 PNG；? 显示快捷键说明。
- **截图限流**：复制、保存与按钮操作共用一个在途截图任务，编码及剪贴板写入未完成时不再启动第二次；长按截图快捷键不会重复编码，连续快进、音量等快捷键照常响应。截图仍保留视频原始分辨率。
- **记住进度**：每个文件的播放位置存在浏览器里，下次打开自动接着放。离开头不到 5 秒或离结尾不到 10 秒时不记录。最多记 200 个文件。
- **记住速度和音量**：下次打开任何文件都沿用。
- **切走不停，关闭才停**：切到别的 tab 或收起侧边栏时继续播放（只顺手保存一次进度）；关闭这个预览 tab 时才暂停、保存进度并释放视频元素。
- **按实际播放结果判断**：不再按扩展名白名单提前报“不支持”。实际解码失败时可点“转换后播放”，调用可选 FFmpeg 转为 H.264/AAC MP4；浏览器一次取得转换结果，以 Blob 播放和拖动进度。失败会保留原因及下载入口。

## 压缩包

清单显示条目名称、目录标记、大小和加密状态。所有容器（ZIP、TAR、7z、RAR）的侧边栏清单最多返回 5000 条；面板每次显示最多 2000 行，可用筛选缩小范围。筛选只针对已经返回的条目，不能继续搜索被截断的部分。可以就地预览可提取的文本或图片条目，或下载整个压缩包。

- ZIP 提取支持未加密的 Stored / Deflate 条目；TAR 支持直接读取，也支持 gzip、bzip2、xz 和运行时可用的 zstd 压缩流。普通 `.gz`、`.bz2`、`.xz`、`.zst` 内若检测到 TAR，也按 TAR 条目显示和提取。
- 7z / RAR / CAB 可使用已安装的 7-Zip 提供清单及单条目提取；ZIP 的其他压缩方法也可交给它。没有工具时，7z/RAR 保留内置清单，CAB 显示缺失工具说明。加密、重复名称、链接、不安全名称、超限或无法提取的条目不会标成可预览；不请求密码，也不向磁盘展开条目。
- ZIP 及其同类容器（`.jar`、`.apk`、`.epub`、`.whl` 等）按字节范围读取：清单只读中央目录，预览只读该条目自己的压缩数据，不受文件大小限制，也不会把整包读进内存。成员查找与 Deflate 解压在 worker 执行；查找最多扫描 20 万条、64 MiB 中央目录，无法完成扫描时拒绝提取，避免漏掉重复名称。
- TAR、压缩流、7z、RAR 没有可随机访问的索引，需要整包读入：文件上限 192 MiB，压缩流解压后的大小上限同样是 192 MiB（超过即拒绝并说明原因；gzip 先看尾部声明的大小，不解压就能拒绝）。解析在 worker 线程里进行。
- worker 只保留一个归档缓存：ZIP 的原始中央目录、紧凑索引与最多 128 个最近查询结果，或压缩包的文件及解压结果，共用 64 MiB 预算。ZIP 索引只存数值哈希、记录偏移和链表位置，20 万条约 3.3 MiB；首次完整扫描后，查询其他成员只检查对应哈希链并逐字比较名称，仍拒绝重复名称。原始目录、索引及查询结果合计放不下时退回有界扫描，不扩大缓存。按底层缓冲区的真实容量计量，不保留 20 万个名称字符串或解析后的条目对象。缓存最多 1 分钟，worker 空闲 20 秒退出时也会清空。每次请求仍重新校验文件权限和版本；文件、版本、大小或文件服务实例改变后不复用，无版本标记时不缓存。
- bzip2/xz 解压完成后，只对不超过 64 MiB、至少有 1 MiB 且占容量 25% 以上空余的输出缓冲区做一次紧缩；最多额外复制 48 MiB。避免仅因扩容空余导致结果超出缓存预算，再次提取时重复解压；接近装满或更大的输出不增加这次复制。
- 单个预览条目上限为 16 MiB。具体路由限制见 [archive/index.js](<lib/formats/archive/index.js>)。
- 项目要求 Node.js 20 或更新版本；zstd 是可选能力。[Node 原生 zstd API](https://nodejs.org/api/zlib.html#zlibzstddecompresssyncbuffer-options) 从 v22.15.0 / v23.8.0 引入。代码检测 `zstdDecompressSync` 是否存在；Node 20 等缺少该 API 的运行时会对 zstd 返回不支持，其余压缩格式仍可加载。

字体解析/样张请求的文件上限为 64 MiB，文档与主机端图像解码的文件上限各为 96 MiB。RAW、PSD、TIFF 的可预览范围取决于解码器支持的布局和压缩方式；HEIC、AVIF、JXL、字体样张和音视频则还取决于浏览器的解码能力。主机端图像解码另有约 6700 万像素（64 Mi px）的上限。文档转换提供可读的 HTML，不保证原应用的完整排版；转换结果超过约 100 万字符时只显示开头部分并给出提示，完整内容请下载查看。

- TIFF/BigTIFF 及 TIFF 型 RAW 优先取完整内嵌 JPEG（预览标签或单条 JPEG strip），保留方向信息并直接发送 JPEG，省去像素展开与 PNG 重编码；最多检查 64 个目录。没有内嵌预览的 RAW、分散 JPEG 条带及专有 RAW 变体仍可能需要外部解码器，或只能下载原件。普通 TIFF 解码支持全部 8 种方向。
- TIFF/PSD 的 PNG 侧栏预览按比例采样至最长边 2560 像素，不放大小图；TIFF 在条带/瓦片采样时就缩小目标像素缓冲，PSD 缩小最终像素缓冲及 RLE 通道缓冲，避免生成巨大的全尺寸 PNG。内嵌 JPEG 仍原样输出，下载始终保留原文件。
- PSD/PSB ZIP 合成图对整体与逐通道解压均检查精确长度和输出上限，避免小文件触发巨量内存分配。
- WOFF 只解压名称、尺寸等需要的元数据表，每张表最多 4 MiB；不为读取元数据解压字形轮廓。重复字体名称不重复解码，字体元数据解析放在 worker 内执行；WOFF2 和已识别的 PFB 只需最多 38 字节文件头提供现有格式信息，不读取整份文件或启动 worker。字体样张文件以 1 MiB 窗口发送，HEAD 不读取正文。
- RTF 连续解码原始字节和十六进制转义，支持声明的 GBK、Shift-JIS 等多字节编码。RTF 与 ODF HTML 按预算逐块生成，保留有效的可读前缀及闭合标签；预算用尽后停止后续工作表、幻灯片和注释输出。RTF 嵌套最多 4096 层，ODF/OOXML XML 最多 25 万节点、256 层。ODF 到达节点上限时保留已解析前缀并标记截断；OOXML 超节点上限或 XML 超深度时明确拒绝，避免无限解析或深递归。

## 可选转换后端与文档内容

无需安装外部程序即可使用内置解析器。补充转换按需调用主机已有的工具，不自动下载安装：

| 后端 | 默认查找 | 指定程序 | 禁用 |
| --- | --- | --- | --- |
| FFmpeg | PATH 中的 `ffmpeg` | `DSH_PREVIEW_FFMPEG` | 设为 `off` |
| ImageMagick 7 | PATH 中的 `magick` | `DSH_PREVIEW_MAGICK` | 设为 `off` |
| 7-Zip | PATH 中的 `7zz` / `7z`，Windows 标准安装目录 | `DSH_PREVIEW_7ZIP` | 不安装或不配置 |

环境变量应在启动 DSH 前设置。工具不存在、编码器缺失或转换受限时，面板显示具体原因。7zr 精简程序仅适合它自身支持的格式；RAR/CAB 需完整 7-Zip 支持。

- FFmpeg：输入最多 256 MiB，输出最多 128 MiB，60 秒超时，最多 1920×1080。固定单文件 demuxer、关闭 MOV 外部引用，只允许继承文件描述符和管道协议（`fd,pipe`），不允许文件路径、播放列表或网络协议；FFmpeg 必须支持 `fd` 协议，不支持时明确报错；MIDI 没有合成后端。解码输入限制 4000 万像素。转换不截取时长，超过预算明确失败。
- ImageMagick：输入最多 96 MiB，输出最多 64 MiB，源图最多 4000 万像素及单边 10000 像素，取第一帧。按比例缩至最长边 2560 像素且不放大小图，面板提示预览已缩小，下载仍为原件。使用私有 policy 禁用 delegate、filter、其他 coder 和外部路径；检测到冲突策略时拒绝转换。第三方构建必须含相应 HEIC/JXL/RAW 解码器；需要外部 delegate 的 RAW 变体不可用。每次子进程最多 30 秒，检查和转换合计可能达到 90 秒。
- 7-Zip：输入最多 192 MiB，条目最多 16 MiB，单次子进程最多 30 秒。仅 stdout 提取，精确名称匹配，拒绝加密及歧义条目。

原文件始终经 `ctx.fs` 权限检查和读取，再复制到临时私有目录，子进程只收到暂存文件；任务结束、取消或失败后清理。FFmpeg 与 ImageMagick 按最多 4 MiB 窗口直接写入暂存文件，不在 JavaScript 中保留整份输入；输出仍按上述上限缓冲。转换具有应用级资源限制，但这些参数不等于操作系统强制的进程总内存上限。

ODF 现在读取全部工作表，支持 Flat ODF XML、脚注/尾注/批注及有界重复行列展开。OOXML 宏版和模板读取正文、工作表或幻灯片内容；宏二进制不读取执行，外部关系不请求。Excel 展示保存的缓存值，不重算公式或套用日期格式；复杂排版、图片图表、合并单元格和页眉页脚未还原。输出超预算标记截断。字体只有确认实际加载后才显示样张，EOT/PFB 或加载失败不会拿系统字体冒充。

## 按需加载与内存

插件启用后，没有打开预览时只常驻两样东西：一份后缀清单，和一个不含任何面板的入口 bundle。其余代码都在第一次用到时才加载，类似 VS Code 的 activation event。

- **Host**：路由表和后缀分类只来自 manifest 数据。某个类别的 Host 模块连同它的解析器，在该类别的文件第一次被预览时才 `import()`，之后缓存。只看视频时，7z、TIFF、字体等解析器不会进内存。
- **Client**：入口 [client.js](<lib/client.js>) 随页面加载，只负责注册 tab 类型和外壳。每个类别的面板是独立的 `lib/client.<kind>.js`，打开该类文件时才由 DSH 加载器拉取一次。拉取与 `/preview/info` 请求并行发出，不增加等待。播放器（面板、运行时、样式）整体在 media chunk 里。
- **整文件解析排队**：需要把文件读进内存的类别（manifest 里 `buffersWholeFile: true`：压缩包、字体、图像解码、文档）同一时刻只处理一个请求，其余排队；请求被取消时直接离队。恢复会话时同时打开多个预览，峰值内存是一个文件而不是全部相加。音视频、下载和二进制信息是流式或只读文件头，不排队。整文件按 4 MiB 一段读进一个独占的缓冲区，而不是用文件服务的 `readBytes`（它会在拼接时短暂持有两份）。
- **耗时解析放到 worker 线程**：压缩包（含 ZIP 成员查找及解压）、字体元数据、TIFF/PSD 解码和文档转换在一个按需启动的 worker 里执行（[offload.js](<lib/shared/offload.js>)，各类别的任务在 `tasks.js`）。Host 与 DSH 其余部分共用一个事件循环，解码器在上面跑几秒就是整个应用卡几秒；放进 worker 后，关掉 tab 会直接终止正在进行的解析，单个任务超过 30 秒或超出 worker 的 768 MiB 堆上限时返回 413 而不是拖垮 Host，空闲 20 秒后 worker 退出、内存归还系统。运行时无法启动 worker 时退回到 Host 线程解析并记录一条警告，结果不变。

## 组成

- **Host**（[插件入口](<lib/index.js>) 接入，[服务端](<lib/server.js>) 分发，各渲染类别负责解析与专用路由）：在 `/preview` 前缀下注册一组路由。
  - `GET|HEAD /preview/stream?sessionId=&path=` 音视频字节流，支持 HTTP Range（206/416），按 1 MiB 窗口发送，内存占用不随文件大小增长。
  - `GET /preview/info?sessionId=&path=` 文件分类与元数据 JSON：压缩包条目清单、字体信息、图像信息、渲染好的文档 HTML、二进制识别结果 + 十六进制头。
  - `GET /preview/entry?…&entry=` 一个压缩包条目，用于就地预览。
  - `GET /preview/raster` TIFF/PSD/RAW 的完整内嵌 JPEG 或解码后的 PNG，以实际内容返回 MIME。
  - `GET /preview/font` 字体文件本身，供 `@font-face` 使用。
  - `GET /preview/media-convert` 可选 FFmpeg 转换；转换结果支持 Range/HEAD，但直接重复请求会重新转换，客户端使用 Blob 避免重复。
  - `GET /preview/picture` AVIF/HEIC/JXL 原始容器，支持 Range/HEAD；`picture` 或 `raster` 加 `converted=1` 请求可选 ImageMagick PNG 转换。
  - `GET /preview/download` 原始文件字节，带 attachment 文件名。
  - 认证沿用 GUI 自己路由的连接校验（`ctx.connection.requestRejection`）；文件一律经 `ctx.fs` 读取，沙箱读权限与 DSH 自带文档预览一致；相对路径按会话工作目录解析，`absolute` 作用域的地址按绝对路径解析。
  - 文件内容与 JSON 响应使用 [共享响应头](<lib/shared/http.js>)：`cache-control: private, no-store`、`nosniff` 和 `content-security-policy: sandbox; default-src 'none'`。
- **Client**（共享源码与各类别的组件工厂由 `npm run build` 生成 [入口 bundle](<lib/client.js>) 和每个类别一个的 `client.<kind>.js`）：注册右侧边栏 tab 类型 `preview-all`，模式为 `dsh-resource://file/**/*.{…164 个扩展名…}`。它和 Better Sidebar 的 `dsh-resource://file/**` 同在 `extension` 档，模式更长，所以这些文件由本插件打开，其余文件照旧。文档面板里的 HTML 片段放在 `sandbox=""` 的 iframe 里，脚本无法执行。

## 安装

```sh
dsh plugin --profile desktop add github:Shichien/dsh-preview-all
```

`dsh plugin add` 只安装依赖，不会启用插件。还要在 profile 的 `package.json`（例如 `~/.dsh/profiles/desktop/package.json`）里，把 `"dsh-preview-all"` 加到 `dsh.profile.bundles` 列表里，然后刷新 DSH 页面。

> 升级提示：插件此前叫过 `dsh-preview-all-in-one` 和 `dsh-video-preview`。旧版本的侧边栏 tab 种类（`preview-all-in-one`、`video-preview`）和本地存储键（`dsh-preview-all-in-one:prefs`、`dsh-preview-all-in-one:positions`）会在首次加载时自动迁移，已打开的预览标签和记住的播放位置不会丢。

本地开发时可以用 `link:` 安装源码目录；客户端修改需要重新构建后刷新页面，Host 修改需要重启 DSH，具体步骤见下方“客户端构建与本地开发”：

```sh
dsh plugin --profile desktop add link:/path/to/dsh-preview-all
```

## 项目结构

项目按 **7 个渲染类别**组织：`media`、`archive`、`font`、`raster`、`picture`、`document`、`binary`。一个目录可以处理多个后缀，例如 `.zip`、`.tar` 和 `.7z` 都归压缩包目录；已有类别增加后缀时，通常沿用该目录的面板。

```text
lib/
  index.js              Cordis 入口：把插件接入 DSH
  server.js             认证、参数校验、通用 info/download 路由与错误映射
  kinds.js              从 manifest 派生后缀分类与复合后缀解析
  offload-worker.js     worker 线程入口：按需加载 formats/<kind>/tasks.js 并执行
  shared/
    http.js             响应头、错误类型、分块写入
    fs.js               ctx.fs 文件读取、字节范围读取、Range 流式发送、大小与十六进制格式化
    path.js             跨平台路径的末尾扩展名解析
    gate.js             整文件解析的并发闸门
    offload.js          把耗时解析交给 worker 线程：启动、超时、取消、空闲退出
    transfer.js         跨线程时哪些缓冲区可以移交而不是复制
  formats/
    catalog.js          唯一的类别清单：导入各 manifest
    index.js            按需加载并缓存各类别的 Host 模块（loadFormat / loadRoute）
    media/              manifest.js index.js format.js client.js client-runtime.js client-css.js
    archive/            manifest.js index.js tasks.js zip.js sevenzip.js decompress.js entry-types.js client.js
    font/               manifest.js index.js tasks.js parse.js client.js
    raster/             manifest.js index.js tasks.js decode.js client.js
    picture/            manifest.js index.js client.js
    document/           manifest.js index.js tasks.js xml.js render.js client.js client-css.js
    binary/             manifest.js index.js inspect.js client.js
  client/
    image.js            raster 与 picture 共用的图片组件工厂
    legacy-tabs.js      旧 video-preview tab 的持久化记录迁移
    *-*.js              常量、词典、URL 工具、共享样式与 UI、面板按需加载、注册与根面板
  client.js             生成的入口 bundle，不含面板（勿手改）
  client.<kind>.js      生成的按需 chunk，每个类别一个（勿手改）
scripts/
  build-client.mjs       零依赖客户端构建与 --check 校验
```

### 格式声明与模块接口

各类别的 `manifest.js` 声明 `kind`、`extensions`、`routes`（没有专用路由时用空对象），以及可选的 `unclaimedExtensions`、`compoundExtensions`。以 [压缩包 manifest](<lib/formats/archive/manifest.js>) 与 [媒体 manifest](<lib/formats/media/manifest.js>) 为例：

- `extensions` 列出 Host 识别的后缀；扣除 `unclaimedExtensions` 后生成客户端 tab 认领范围。
- `unclaimedExtensions` 是上述后缀中的排除项：保留 Host 分类，但不加入客户端 tab glob。媒体的 `.ts` / `.mts` 使用此项，避免抢占 TypeScript 源码预览。
- `compoundExtensions` 用于优先识别 `.tar.gz` 等复合后缀。
- `routes` 将子路由名映射到本类别 Host 模块的导出函数名，例如压缩包的 `entry` 对应 `serveEntry`。
- `buffersWholeFile: true`（可选）表示本类别会把文件读进内存解析；服务端据此让它的 `describe` 与路由处理器排队执行。
- `ownChrome: true`（可选）表示面板自己绘制顶部区域，外壳不再加“文件名 / 大小 / 下载”条。目前只有媒体使用。

[类别清单](<lib/formats/catalog.js>) 是类别枚举的唯一入口，并在加载时校验类别名、后缀与路由的合法性及重复归属，以及排除项是否属于已识别后缀。[分类模块](<lib/kinds.js>)、[Host 注册表](<lib/formats/index.js>)、[服务端路由表](<lib/server.js>) 和 [客户端构建](<scripts/build-client.mjs>) 都由这份清单派生，无需分别维护后缀表、路由表和面板名表。

每个类别的 `index.js` 导出 `describe()`，为 `/preview/info` 提供该类别的 JSON；有专用路由时，按 manifest 的 `routes` 导出相应处理函数。可选的 `downloadTypeOf()` 提供下载 MIME。需要退回二进制信息面板时，`describe()` 返回 `kind: 'binary'` 与提示，由服务端统一补充二进制信息。解析器留在同目录，例如 [ZIP/TAR 解析器](<lib/formats/archive/zip.js>) 和 [字体解析器](<lib/formats/font/parse.js>)。

Host 调用时传入一个对象；模块只需解构自己使用的字段：

```js
async function describe({ ctx, target, size, path, signal, suffix, base }) {
  // target 已解析并 stat；返回要合并进 /preview/info 的 JSON 字段。
}

async function serve({ ctx, req, res, url, sessionId, path, signal }) {
  // 按需解析/读取文件，通过 res 写响应；函数名由 manifest.routes 指定。
}
```

`base` 包含文件名、路径、大小、大小文案、后缀与初始类别；`signal` 用于取消读取。路由处理器会收到完整 URL，可自行读取额外查询参数，例如 `serveEntry` 的 `entry`。

每个类别的 `client.js` 是原生 ES 模块，默认导出 `createPanel(services)`，返回 React 面板组件。依赖通过 `services` 显式传入，可以单独导入工厂进行测试。类别还可以在同目录放两个可选文件，它们只进入本类别的 chunk：

- `client-runtime.js`：默认导出 `() => runtime`，结果以 `services.runtime` 传给面板。播放器的状态存储、快捷键与截帧工具在 [媒体运行时工厂](<lib/formats/media/client-runtime.js>)。
- `client-css.js`：默认导出一段 CSS 字符串，chunk 到达时追加进插件的样式表，例如 [播放器样式](<lib/formats/media/client-css.js>)。

[共享图片工厂](<lib/client/image.js>) 为 raster 与 picture 提供共用展示组件，留在入口里。

### 客户端构建与本地开发

DSH 的客户端加载入口是 `exports["./client"]`，指向生成的 [入口 bundle](<lib/client.js>)。源码仍按类别分开放置；[构建脚本](<scripts/build-client.mjs>) 导入 manifest 和客户端工厂，将工厂函数序列化进产物，并通过 DSH 的加载器取得共享 React。构建不依赖额外打包工具。产物全部平铺在 `lib/`：

- `client.js`：入口。内容依次为 manifest 数据、序号小于 45 的共享片段、共享图片组件、`services`、后缀注册表、旧 tab 迁移函数、序号大于 45 的共享片段。数字前缀片段按文件名排序。
- `client.<kind>.js`：每个类别一个 chunk，包含该类别的面板工厂及可选的运行时与样式，导出 `{ kind, createPanel, css?, runtime? }`。入口用 `require.async("./client.<kind>.js")` 拉取，再把自己的 `services` 传给 `createPanel`。

工厂需要把实现放在函数体内，外部依赖从 `services` 获取；构建不会自动收集函数闭包里的模块变量。原生模块需要显式导入和初始化，不能当作普通片段直接拼接。DSH 加载器对 chunk 有三条硬性要求，构建和测试都会检查：文件名形如 `client.<name>.js` 且与入口同目录；不能以 `client.node.` 开头（所以类别不能叫 `node`）；chunk 必须自包含，不能同步 `require` 入口或其他 chunk。

chunk 的 URL 版本号取自入口文件的 stat，所以 `npm run build` 每次都会重写全部产物；不要单独手改某个 chunk。类别被删除后，构建会清理它留下的 chunk。

```sh
npm run build
npm test
```

修改客户端源码、manifest 或构建逻辑后，先运行 `npm run build`。`npm test` 的前置检查会比较源码应生成的内容与 `lib/` 里的入口和全部 chunk；任何一个过期或多余都会直接失败。重新构建后刷新 DSH 页面以验证客户端变更。修改 Host 代码或影响 Host 分类/路由的 manifest 后，需要重启承载插件的 DSH 进程；仅刷新页面不会重新加载 Host 模块。

### 扩展已有类别或增加新类别

**给已有类别增加 `.foo`：** 在该类别 manifest 的 `extensions` 中登记，然后在同目录补足解析、MIME 或展示逻辑。若只希望 Host 识别而不认领 tab，使用 `unclaimedExtensions`。添加回归测试，重新构建并运行测试；无需修改 [分类模块](<lib/kinds.js>) 或通用路由分发器。

**增加一个新渲染类别：** 新建 `lib/formats/foo/`，放三个文件，再在 [类别清单](<lib/formats/catalog.js>) 中导入并登记一次（两行）：

| 文件 | 内容 |
| --- | --- |
| `manifest.js` | `kind`、`extensions`、`routes`（没有专用路由写 `{}`） |
| `index.js` | Host：导出 `describe()`，以及 `routes` 里声明的处理函数 |
| `client.js` | 默认导出 `createPanel(services)` |

构建会自动产出 `lib/client.foo.js`，Host 模块和面板都只在打开 `.foo` 文件时加载，无需改动路由分发、分类、构建脚本或入口。面板专用的样式放 `client-css.js`，较大的辅助逻辑放 `client-runtime.js`。界面文案目前仍登记在共享词典 [中文](<lib/client/20-locale-zh.js>) / [英文](<lib/client/21-locale-en.js>) 里。需要整文件解析时在 manifest 加 `buffersWholeFile: true`；解析可能超过几十毫秒时，把纯计算部分写成 `tasks.js` 的具名导出 `(bytes, args) => result`，在 Host 模块里用 `runTask('foo', '任务名', bytes, args, signal)` 调用（`bytes` 会被移交，之后不能再用）。只有需要新的共享依赖时，才扩展构建阶段提供的 `services`。最后补测试，执行构建和测试。

## 测试

```sh
npm test
```

`npm test` 先检查构建产物是否最新，再运行 `test/*.test.js`，包括归档提取与条目上限的回归测试。新增测试应使用 `.test.js` 后缀。

### 大文件压力测试

```sh
npm run stress                         # 全部 24 个场景，一两分钟
npm run stress -- --only=rtf-long,tiff-photo
npm run stress -- --keep               # 保留夹具，下次不用重新生成
npm run stress -- --dir=D:\scratch     # 夹具目录，默认 .stress-tmp
```

不属于 `npm test`。脚本先在本地生成夹具（仓库里不存大文件）：5 GiB 的稀疏 ZIP64 / 视频 / 镜像、20 万条目的短文件名/长文件名 ZIP、15 万成员的 175 MiB TAR、10 万条目的 7z、解压后 500–600 MiB 的 gzip / zstd / bzip2 / xz 炸弹、32 MiB 文本的 `.tar.bz2` / `.tar.xz`、90 MiB 的 TIFF、8192×8192 的 TIFF 与 PSD、90 MiB 的 RTF、60 MiB XML 的 ODT、63 MiB 的字体。实际占用磁盘约 600 MiB（几个 GiB 级文件是稀疏的），结束后自动删除。生成压缩夹具需要系统的 `tar`（bsdtar），稀疏文件在 Windows 上用 `fsutil`；缺工具的场景标记为 SKIP。

每个场景在独立进程里对真实路由发请求，记录耗时、Host 事件循环最长阻塞（`stall ms`）、进程峰值内存增量（`+peak MiB`，含 worker）和读取字节数，并与 [scenarios.mjs](<test/stress/scenarios.mjs>) 里的预算比较；结果不对或超预算则退出码非零。预算来自代码里的硬上限，不是某次运行的实测值；所有场景的 Host 阻塞上限都是 150 ms。`+rest MiB` 是请求结束 0.3 秒后的采样：Windows 在 worker 退出后 20–30 秒才把它的内存页收回，所以这一列偏高，只作参考。

本轮在同一台 Windows 机器上的首次压力测试与修复后定向复测如下（单次采样，用于说明量级，不作为跨机器性能保证）：

| 场景 | 耗时 ms（前 → 后） | Host 最长阻塞 ms（前 → 后） | 峰值内存增量 MiB（前 → 后） |
| --- | ---: | ---: | ---: |
| 90 MiB TIFF 照片 | 7643 → 1371 | 338 → 17 | 526 → 220 |
| 8192×8192 TIFF | 2737 → 529 | 53 → 19 | 786 → 440 |
| 8192×8192 PSD | 4966 → 577 | 52 → 18 | 604 → 96 |
| 63 MiB 字体 | 880 → 712 | 167 → 23 | 120 → 89 |

TIFF 照片的 PNG 响应从 79.9 MiB 减至 16.6 MiB。60 MiB XML 的 ODT 从节点超限后无法预览，变为约 920 ms 返回带截断标记的 1 MiB 可读 HTML。复杂 TIFF/PSD 仍可能需要展开单个大条带或 ZIP 通道；ODF 仍需要有上限的 XML 解压和树构建。

后续优化的定向复测：

| 场景 | 实测结果 |
| --- | --- |
| 20 万条目 ZIP | Host 最长阻塞 142 → 29 ms，峰值增量 74 → 38 MiB；重复成员查询 4 ms |
| 20 万条长文件名 ZIP | 冷查询读 47.2 MiB、319 ms；另一成员 67 ms、重复成员 4 ms；后两次共新增读取 1084 字节，Host 最长阻塞 19 ms |
| 32 MiB 文本的 tar.bz2 | 列目录加提取总计 21.934 → 12.216 秒，Host 最长阻塞 23 ms；按真实缓冲容量超过缓存预算，因此包含两次解压 |
| 32 MiB WOFF2/PFB 元数据 | 合成输入读取量 33,554,432 → 38 字节；实际字体样张仍需读取字体文件 |
| 4K 视频 20 次重复截图键 | 组件回归中并发编码 20 → 1；按画布尺寸计算的 RGBA 像素量 632.8 → 31.6 MiB，并非进程 RSS 实测 |

再一轮索引和缓冲容量优化后，完整 24 场景均在预算内；完整回归 385 项中 382 项通过、3 项可选条件跳过、零失败，8 个客户端构建产物一致。真实路由的新采样如下：

| 场景 | 最新实测结果 |
| --- | --- |
| 20 万条长文件名 ZIP | 冷查询 566 ms；另一成员 10 ms、重复成员 6 ms；随后 32 个不同成员累计 115 ms，中位数 3 ms、最大 7 ms；Host 最长阻塞 37 ms，峰值增量 76 MiB |
| 32 MiB 文本的 tar.bz2 | 列目录 14.740 秒，随后提取 93 ms、仅补读 512 字节；总计 14.837 秒，Host 最长阻塞 136 ms，峰值增量 100 MiB |
| 32 MiB 文本的 tar.xz | 列目录 3.231 秒，随后提取 59 ms、仅补读 512 字节；Host 最长阻塞 20 ms，峰值增量 155 MiB |

这轮收益主要在后续不同成员查询和避免二次解压；冷查询包含一次索引构建，首次解压仍较慢，本次 tar.bz2 总耗时没有低于上一轮采样。独立缓冲基准中，该 tar.bz2 的输入加解压结果保留量从 72.35 MiB 降至 40.38 MiB，进入原有 64 MiB 缓存预算；进程峰值从 228.36 MiB 到 229.63 MiB。六次解码 SHA-256 一致，计时受机器负载影响，不据此声称解码算法提速。可用 [缓冲基准](<test/decompress-memory.bench.mjs>) 的 `before|after` 模式复测。

ZIP 缓存按文件服务、目标、版本及大小隔离，回归覆盖哈希碰撞、不同编码解码后同名、重复名称、部分目录拒绝、权限撤回、无版本、过期、索引预算边界、与压缩流共享预算以及底层缓冲容量。20 万条短名称的独立查询基准中，索引首次构建将冷查询从 78.1 ms 增至 110.6 ms；随后 500 个不同成员从累计 32.40 秒降至 8.84 ms（纯 worker 函数计时，不含 HTTP）。索引为连续查询付出一次构建成本，实际路由结果另见上表。预览请求的状态绑定文件身份，切换文件或刷新时立即隔离旧面板，避免旧类型组件提交新文件请求；已打开媒体隐藏后仍可继续播放。

[排名检查脚本](<test/ranking.check.mjs>) 用真实的 picomatch 规则验证 tab 类型排名；设置 `PICOMATCH_FROM` 为能解析到 picomatch 的绝对文件路径。下面是 Windows 上的一种安装路径示例：

```sh
$env:PICOMATCH_FROM='D:\DSHDesktop\DSH Desktop\resources\app\node_modules\picomatch\package.json'
node test/ranking.check.mjs
```

生成一个 8 秒的 H.264 测试视频，用于手动试播：

```sh
ffmpeg -f lavfi -i testsrc2=size=640x360:rate=30 -f lavfi -i sine=frequency=440 -t 8 -c:v libx264 -pix_fmt yuv420p -c:a aac -movflags +faststart samples/test.mp4
```
