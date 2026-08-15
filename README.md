# dsh-image-modlens-bridge

给纯文本模型路由用的图片桥接插件：用户上传图片时，在 `agent/pre-step` 拦截，
把图片落盘到会话工作目录下的 `.dsh_images/`，调用 modlens 外部视觉通道识别，
再把图片 block 替换为文本证据（summary + OCR 全文 + 版面 + 语义），
因此模型请求里永远不会携带图片——纯文本模型也能"看到"图片内容。

## 行为

- 只对**声明不支持 image 输入**的模型路由生效（`resolveModelInfo.inputModalities`
  不含 `image`）；视觉模型路由保持原生图片路径，不做任何干预。
- 拦截点在 `agent/pre-step`（step 1）：决策消息在此被持久化进 session，
  替换发生在持久化之前，历史与请求都不含图片 block。
- modlens 分析失败或附件读取失败时 fail-open：替换为说明性文本（含保存路径），
  绝不让请求因插件失败而卡死。

## 配置（profile cordis.patch.yml 的 config 字段）

- `enabled: false`：整体关闭。
- `launcher`：modlens 启动器路径，默认
  `C:\Users\admin\.agents\skills\modlens\scripts\run.ps1`
  （env `MODLENS_LAUNCHER` 优先）。
- `saveDirName`：保存目录名，默认 `.dsh_images`，位于会话工作目录下。
- `modlensTimeoutMs`：modlens 超时，默认 180000。

## 安装

1. 本目录置于 `C:\Users\admin\.codex\dsh-image-modlens-bridge\`。
2. profile 的 `package.json` 增加依赖：
   `"dsh-image-modlens-bridge": "file:C:/Users/admin/.codex/dsh-image-modlens-bridge"`
3. 在 profile 目录执行 `pnpm install`。
4. `cordis.patch.yml` 增加：
   ```yaml
   - insert:
       - id: image-modlens-bridge
         name: 'dsh-image-modlens-bridge'
   ```
5. 重启 DeepSeek Harness。
