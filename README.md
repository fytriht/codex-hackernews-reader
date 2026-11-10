# HN 阅读器 for Codex Desktop

从 Codex 侧栏打开 Hacker News 每日 Top 10。左侧选择「今日实时」或最近六期，右侧按帖子流式生成中文总结并继续对话。

## 本地安装

在仓库根目录运行。构建和运行需要 Node.js 22.13 或更新版本。

```sh
npm ci
npm run build
codex plugin marketplace add .
codex plugin add hn-reader@hn-reader-local
```

重新打开 Codex Desktop，在侧栏找 **Hacker News Reader**。也可以在桌面端的插件目录选择 **HN Reader Local** 并安装。宿主需支持 MCP Apps 的全局入口；聊天旁的阅读面板使用同一个插件界面。更新插件时重新构建，并在插件目录重新安装以更新本地副本。

## 榜单和会话

- 榜单沿用 [HN Past](https://news.ycombinator.com/front) 的顺序，按 UTC 日期归档，并在界面显示 UTC+8 时间范围。打开时默认查看上一期。**Today · Live** 每分钟刷新。HN 明确表示当天暂无数据时显示上一期，网络错误显示重试。
- 日期和帖子只在未读时显示圆点。打开帖子即记为已读，可以用 **Mark as unread** 恢复未读。状态跨日期共享。首访创建持久 Codex 会话，右侧追问追加到同一个会话。在 macOS 上可用 **Open Codex session** 打开这条会话。总结和追问固定使用 GPT‑6.1 Terra，推理档位为 Medium，速度为 Fast。
- **Summary prompt** 默认用中文，可以编辑和恢复默认。模板需保留 `{article_url}` 与 `{discussion_url}`，原有模板的变量也可继续使用。修改应用于尚未生成总结的帖子。对话展示实际发送的 Prompt，回复在生成时就按 Markdown 排版。
- 会话通过已登录的本机 `codex app-server` 运行。`HN_CODEX_BIN` 可指定运行时路径。已读、模板和会话映射存于 `~/.local/share/codex-hn-reader/reader.sqlite3`，可通过 `HN_DATA_DIR` 指定目录。旧版摘要缓存没有对应会话，v2 从新的阅读记录开始。

运行 `npm test` 检查日期回退、UTC 边界、已读状态、流式会话和恢复逻辑。
