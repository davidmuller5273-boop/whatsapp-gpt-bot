# WhatsApp GPT 翻译与对话机器人 (whatsapp-gpt-bot)

基于 Node.js + Baileys（WhatsApp 非官方 Web API）+ OpenAI GPT API 的独立 WhatsApp 机器人，支持群聊多语言自动识别双向翻译、语音识别、图片文字识别（OCR/视觉）、私聊/@机器人 GPT 对话、陌生人每日额度限制、授权与管理员面板以及交互按钮菜单。

## 主要功能

1. **群聊自动识别与双向翻译**
   - 默认自动双向翻译 **土耳其语（tr）、英语（en）、中文（zh）**。
   - 支持 16 种语言自由组合（阿拉伯语、俄语、西班牙语、法语、德语、日语、韩语、葡萄牙语、越南语、泰语、印尼语、印地语、意大利语等），每个群独立持久化在 SQLite。
   - **翻译模型固定**：默认固定使用 `gpt-5.4-mini`（仅可通过服务器 `.env` 中 `TRANSLATE_MODEL` 修改，用户无法切换）。
   - 自动忽略机器人自身发送的消息，防止循环翻译。
2. **语音识别与图片识别**
   - **语音消息**：使用 `whisper-1`（可在 `.env` 通过 `TRANSCRIBE_MODEL` 调整）转写语音；在群里自动翻译转写文本，在私聊或群里回复/@机器人时直接作为 GPT 对话输入。
   - **图片消息**：在群里自动通过固定翻译模型的视觉能力识别图片中的文字（OCR）并双向翻译；在私聊或群里带 `@机器人` 发图时，直接交给用户选择的 GPT 聊天模型看图回答。
3. **私聊 / 群聊 @机器人 GPT 模式**
   - 私聊直接对话，或在群里 `@机器人` / 回复机器人消息 / 使用 `/gpt 问题` 触发 GPT 模式。
   - **私聊模型可选，默认 `gpt-5.5`**：用户可通过按钮或 `/model` 在允许列表（默认 `gpt-5.5`、`gpt-6.3-astra`、`gpt-6.2-sol`、`gpt-6.1-terra`、`gpt-6-luna`、`gpt-5.4-mini`、`gpt-4o-mini`）中自由切换。
4. **陌生人私聊限额 + 授权与管理员**
   - 陌生人私聊每日限制 **2 次** 且上限 **1000 tokens**（以先达到者为准，按北京时间 `Asia/Shanghai` 00:00 自动重置）。语音转写后调用 GPT 以及看图对话均计入陌生人额度。
   - 授权用户、管理员、创始人不限次数和 token。
   - 创始人（`.env` 中 `OWNER_PHONES`）可增删管理员；管理员和创始人可授权/取消授权用户、设置群翻译语言、开关群自动翻译。
5. **按钮菜单 + 文本降级**
   - 默认发送 WhatsApp 交互快捷按钮菜单（`BUTTON_MODE=interactive`），若客户端不兼容或发送失败会自动降级为数字菜单，也支持切换为原生投票菜单（`BUTTON_MODE=poll`）。
   - 所有操作同时支持按钮点击、数字回复和斜杠命令。

## Ubuntu 一键安装与更新

- 首次安装：
  `curl -fsSL https://raw.githubusercontent.com/davidmuller5273-boop/whatsapp-gpt-bot/main/deploy/ubuntu/install.sh | sudo bash`
- 以后更新：
  `curl -fsSL https://raw.githubusercontent.com/davidmuller5273-boop/whatsapp-gpt-bot/main/deploy/ubuntu/update-from-git.sh | sudo bash`

不占用任何 HTTP 端口，不会与 8080 等已有服务冲突。

## 登录方式

- **方式一：二维码扫码（默认）**
  启动后运行 `sudo journalctl -u whatsapp-gpt-bot -f` 查看终端二维码（同时保存到 `/opt/whatsapp-gpt-bot/data/login-qr.txt` 和 `login-qr.png`），手机打开 WhatsApp → 设置 → 已关联设备 → 关联设备扫码即可。
- **方式二：8 位配对码（适合网页终端不方便扫码）**
  在 `/opt/whatsapp-gpt-bot/.env` 中填写 `WA_PAIRING_PHONE=你的手机号（含区号）` 并重启服务，日志中会打印 8 位配对码，在手机 WhatsApp 选择“改为使用手机号关联”输入即可。

## 常用命令

- `/menu` 或 `菜单`：打开交互功能菜单
- `/model` 或 `模型`：切换私聊/@GPT 模型（默认 `gpt-5.5`）
- `/lang` 或 `语言`：设置本群翻译语言（群内管理员）
- `/tr on` / `/tr off`：开启/关闭本群自动翻译（群内管理员）
- `/voice on` / `/voice off`：开启/关闭本群翻译语音朗读（群内管理员，默认开启）。翻译文字发出后，机器人会紧接着发一条女声语音，按顺序读出全部译文（各语言之间停顿约 0.4 秒），并引用这条翻译文字。语音模型默认 `x-ai/grok-voice-tts-1.0`、音色 `eve`，可用 `.env` 的 `TTS_ENABLED` / `TTS_MODEL` / `TTS_VOICE` / `TTS_VOICE_MAP` 调整；需要 `ffmpeg` 转成 WhatsApp 语音条格式。
- `/admin` 或 `管理`：打开管理员面板
- `/auth <手机号>` / `/unauth <手机号>`：授权 / 取消授权（支持回复消息或 @某人）
- `/addadmin <手机号>` / `/deladmin <手机号>`：添加 / 移除管理员（仅创始人）
- `/users`：查看权限列表
- `/status`：查看身份、当前模型和今日额度
- `/clear`：清空当前对话上下文

## 风险提示

- 本项目基于非官方 WhatsApp Web 协议库（Baileys），存在账号被 WhatsApp 限制或封禁的风险，建议使用单独的业务号/副号，并避免高频群发。
- WhatsApp 不同客户端版本对非官方交互按钮的展示存在差异，如遇按钮不显示，可将 `.env` 中的 `BUTTON_MODE` 改为 `poll` 或 `text`，数字回复和命令始终可用。
