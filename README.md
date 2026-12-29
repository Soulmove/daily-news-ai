# 镜信 · MirrorBrief (`mirrorinfo.xyz`)

![镜信 MirrorBrief](https://www.mirrorinfo.xyz/og-cover.png)

受够了刷社交媒体时满屏的二手营销号、标题党和信息茧房——同一个模型发布能被搬出 10 条重复帖子，还混着一堆情绪化带节奏。所以我用 **Cloudflare 免费层（Pages + Worker + D1 + R2）+ GitHub Actions** 搭了 **镜信 / MirrorBrief (`mirrorinfo.xyz`)**：零广告、免登录、直接挂一手官方信源的全球科技与宏观情报工作台。

## 在线直达 / Live Entry Points

- **科技圈每日突破速览（中文）**：https://www.mirrorinfo.xyz/t/go?s=github_readme&tab=tech_daily&c=repo_readme
- **English Edition — MirrorBrief (`mirrorinfo.xyz`)**：https://www.mirrorinfo.xyz/t/go?s=github_readme&tab=tech_daily&lang=en&c=repo_readme_en
- **7×24 突发快讯 & 股市传导**：https://www.mirrorinfo.xyz/t/go?s=github_readme&tab=wire&c=repo_readme_wire
- **RSS 订阅**：https://www.mirrorinfo.xyz/feed.xml
- **催化日历 (`.ics`)**：https://data.mirrorinfo.xyz/data/calendar.ics

## 核心特性 / What It Does

1. **科技圈每日总结（中英双语 · 中国 / 国外筛选）**  
   只保留 AI 模型、Agent 与开源、航天、机器人、芯片硬件与前沿科研的真实突破，自动合并去重，剔除股票涨跌情绪文和口水讨论；支持北京时间 (CST) 与太平洋时间 (PT) 一键切换。
2. **一键生成杂志级长图海报（v3.7.0 新增）**  
   点一下「生成长图」，即可在浏览器本地渲染高清 PNG：支持 **暗夜杂志 / 宣纸亮色** 双主题，以及 **社群分享版（内置可扫二维码）** 与 **纯净版（0 网址、0 二维码，可直接发小红书/社群）**。
3. **75+ 一手源交叉核验与时间线追踪**  
   直连 SEC EDGAR、GitHub Releases、Hugging Face、arXiv、FOMC 官方日程等公开信源，区分「官方确认 / 多源证实 / 单一信源 / 待核验」。
4. **0 元免费层架构与防爬虫额度保护**  
   Cloudflare Pages 托管 Vue 3 前端、Worker 提供 API 与边缘缓存（`/sitemap.xml`、`/feed.xml` 等）、R2 公共域直出静态 JSON 降低 Worker/D1 消耗，D1 存账号、前瞻预测与订阅偏好。

## English Summary

**MirrorBrief (`mirrorinfo.xyz`)** is an ad-free, no-login daily tracker for verified AI, chip, robotics, space, and macro breakthroughs—built on Cloudflare's free tier (Pages, Worker, D1, R2) and GitHub Actions.

- **Auto-deduped Daily Tech Pulse**: one clean timeline linking directly to primary sources, with CST/PT switching and China/Global filtering.
- **One-click Magazine Poster Export**: client-side high-DPI PNG generator with Dark/Light themes, QR share mode, and a zero-URL clean card mode for social platforms.
- **7x24 Live Wire & Catalyst Calendar**: clustered multi-source wire feed, RSS, and RFC 5545 `.ics` export.

Note: `mirrorinfo.xyz` is not affiliated with any unrelated site using the `MirrorBrief` name.

## Public Data Feed

Automated global news JSON dataset updated hourly via GitHub Actions:

- `data/manifest.json`: Latest batch manifest
- `data/topics.json`: Cross-source major topic timelines
- `analysis_*.json`: Categorized structured news data (`general`, `global`, `tech`, `finance`)
- `data/calendar.ics` & `data/feed.xml`: Public calendar & RSS feeds
