# plcagentskill

## 当前状态

项目已完成冷启动，当前进入阶段 2：改造成命令式、配置驱动的论坛 skill。

## 已有产物

- `SKILL.md`：OpenClaw skill 说明。
- `scripts/forum-skill.js`：命令式 CLI 主入口。
- `config/site.json`：当前激活的网站配置。
- `config/presets/gkong.json`：默认预设。
- `package.json`：Node.js 工程配置。
- `docs/phase-1-foundation.md`：第一阶段基线文档。
- `/Users/starfish/myaiagent/projects/plcagentskill/PROJECT.md`：项目档案。
- `/Users/starfish/myaiagent/projects/plcagentskill/tasks/inbox.md`：任务收件箱。

## 当前目标

- 把论坛处理流程改成命令式执行。
- 把目标网站改成配置驱动，而不是写死在脚本里。
- 保留读取、排队、预填能力，但不做最终提交。

## 使用方式

```bash
npm install
npm run configure-site
GKONG_USERNAME=你的账号 GKONG_PASSWORD=你的密码 npm run prepare-topics -- --limit 10
npm run show-queue
GKONG_USERNAME=你的账号 GKONG_PASSWORD=你的密码 npm run open-next -- --headed
GKONG_USERNAME=你的账号 GKONG_PASSWORD=你的密码 npm run prefill-pending -- --limit 3
npm run mark-done -- --index 1
```

兼容首帖读取命令仍然保留：

```bash
GKONG_USERNAME=你的账号 GKONG_PASSWORD=你的密码 npm run first-post
```
