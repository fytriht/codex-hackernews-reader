# Hacker News 阅读器 for Codex Desktop

从 Codex 侧栏打开 Hacker News 每日 Top 10。在 **Today** 和 **Archive** 之间切换，右侧按帖子流式生成中文总结。需要追问时，可打开原来的 Codex 会话。

## 本地安装

在仓库根目录运行。构建和运行需要 Node.js 22.13 或更新版本。

```sh
npm ci
npm run reinstall
```

每次运行 `npm run reinstall` 都会先递增补丁版本，再重新构建并安装插件。Codex 侧栏和聊天旁的阅读面板会使用对应版本的新页面地址。如果阅读器已经打开，关闭后从 Codex 侧栏重新打开 **Hacker News Reader**。

也可以在桌面端的插件目录选择 **Hacker News Reader Local** 并安装。宿主需支持 MCP Apps 的全局入口；聊天旁的阅读面板使用同一个插件界面。

## 浏览器预览

安装依赖后，在仓库根目录运行 `npm run dev`，或在 Codex 项目顶部选择 **Run Web Preview**。命令会构建阅读器、启动本地服务并打印地址。手动打开 [http://127.0.0.1:5173/](http://127.0.0.1:5173/)，加上 `?theme=dark` 可预览深色模式。

预览使用样例榜单和摘要，已读状态和提示词修改保存在当前页面内。在 Codex 浏览器中，点击 **Annotate** 后可点选阅读器内的具体元素。修改前端代码后，按 `Ctrl+C` 停止服务，再运行 `npm run dev`。

## 榜单和会话

- 榜单沿用 [Hacker News 归档](https://news.ycombinator.com/front) 的顺序，按 UTC 日期归档，并在界面显示 UTC+8 时间范围。默认进入 **Archive**，最近七期各自开合：有未读的榜单默认展开，全部已读时默认展开最新一期。展开后显示完整榜单；正在看的那期会保持展开，手动开合优先。
- **Today · Live** 每分钟刷新，入口不显示未读数。当天榜单尚未发布时，可从 Today 跳到 Archive 的上一期；网络错误可重试。来回切换保留两边的选中文章和阅读位置。
- 每期榜单保存在本地 SQLite。重新打开阅读器时先显示已有榜单，再后台刷新。刷新失败时保留上次成功加载的帖子。
- 有未读帖子的日期和未读帖子都显示圆点。打开帖子即记为已读，可以用 **Mark as unread** 恢复未读，状态跨榜单共享。首次打开帖子会创建持久 Codex 会话。在 macOS 上，摘要生成完成后可点 **Open Codex session** 打开同一会话继续追问。摘要使用 GPT‑6.1 Terra、Medium 推理和 Fast 速度。
- 点击 **Regenerate summary** 会新建 Codex 会话并重发该帖子的原始提示词。阅读器切换到新摘要和新会话，旧会话仍可在 Codex 历史中找到。**Retry summary** 会复用已创建的会话。
- 摘要在生成时就按 Markdown 连续排版。宽屏时会话、已读操作、原文和讨论在正文右侧，窄屏时移到标题下方。开始生成时显示 **Thinking…**，收到 Codex 的说明或工具事件后按顺序显示执行轨迹，正文开始输出时隐藏轨迹。
- **Summary prompt** 默认用中文，可以编辑和恢复默认。模板需保留 `{article_url}` 与 `{discussion_url}`，原有模板的变量也可继续使用。修改应用于尚未生成总结的帖子。
- 会话通过已登录的本机 `codex app-server` 运行。`HN_CODEX_BIN` 可指定运行时路径。已读、模板和会话映射存于 `~/.local/share/codex-hn-reader/reader.sqlite3`，可通过 `HN_DATA_DIR` 指定目录。旧版摘要缓存没有对应会话，v2 从新的阅读记录开始。

运行 `npm test` 检查日期回退、UTC 边界、已读状态、流式会话和恢复逻辑。
