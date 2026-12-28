# P4 / M1–M2 静态图片真实验收

## 2026-12-28 DeepSeek 实测

**看图及截图改代码在限定样例上通过。** 仅使用桌面版原有的 Windows 加密 DeepSeek 凭据与开发人民币账本。临时网页由验收器在本机生成，Electron 独立窗口渲染并截图，验收器先检查中心蓝色与白色边缘。未上传个人项目、真实桌面或历史聊天。真实请求走应用后台，桌面按钮操作另以模拟服务验收。

| 验收 | 真实结果 | 本地保守估算 |
| --- | --- | --- |
| 模型访问 | DeepSeek 模型列表确认有 Flash，未发送图片 | 无推理请求 |
| 看图 | 问题只询问方块颜色。Flash 一次识别出蓝色 | 0.000866 元 |
| 截图改代码 | Flash 从目标截图提取颜色，V4 Pro high 用 5 次模型请求完成临时网页修改，验证从退出码 1 变为通过 | Flash 0.003512 元，Pro 0.254412 元 |

脚本使用工作台相同的文字草稿逻辑，要求只修改方块背景色。原临时项目在审阅前字节不变，差异仅含 `index.html`，且除换行归一化外精确匹配由灰色改为蓝色的独立目标。通过后在测试副本中受控应用并重新比对。无手工修补、模型替代或重放。只证明这一个样例，未验证复杂页面、多张图或像素级还原。

按[模型及人民币价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)、[图片输入](https://api-docs.deepseek.com/zh-cn/guides/vision/)和 [Responses 协议](https://api-docs.deepseek.com/zh-cn/guides/responses_api/)接入。视觉请求为 `deepseek-flash`（当日版本 DeepSeek-V4.1-Flash-1214），无工具，非思考，单图，输出至多 2048 token。按高峰未命中输入 2 元、输出 8 元每百万 token 计，预留 0.049152 元。编程用 `deepseek-v4-pro`，仅本次小型开发验收显式限制每次输出至 1536 token，保留 high 和每试验 1 元、8 请求上限。日常编程默认仍为 8192 token。

原 10 元开发账本从 275 次累计 9.551475 元到 282 次累计 9.810265 元。新增 7 次共 0.258790 元，均已按返回用量结算。历史未知占用 0.485485 元未变，待核对 0，余 0.189735 元。未查询厂商实际账单，未改个人预算、OpenAI 账本或使用特殊授权。余额不足常规编程的 0.25 元启动检查，后续不自动再跑编程试验。

按下方命令格式，DeepSeek 独立入口为 `deepseek-access`、`deepseek-view`、`deepseek-code`，不接受生成和编辑。使用 Windows 默认应用配置的加密凭据、仓库原开发账本及临时测试项目。需按当日费率和预算明确选择执行。

## 2026-12-28 OpenAI 结果

**阻塞在鉴权阶段。** 使用应用已有的加密 OpenAI 凭据，官方模型查询返回 HTTP 401，错误码 `expired_secret_key`。密钥需要持有人更新。本轮按用户要求跳过，不创建或替换密钥，不使用另一个厂商，也不重置上限。

| 流程 | 真实请求结果 | 待验证 |
| --- | --- | --- |
| 看图 | 用修复后的应用后台及真实合成网页截图复测，正式上传前返回 `MEDIA_ACCESS_EXPIRED` | Astra 识别蓝色方块、解析输出并核算用量 |
| 生图 | 同一密钥失效后跳过 | Flare 生成蓝色方块、结果加密保存并读回 |
| 改图 | 跳过 | 提交独立合成图，将蓝色方块改成红色，保留白边 |
| 截图改代码 | 跳过 | Astra 提取颜色，真实引擎按截图改网页、验证、审阅和受控应用 |

只有模型元数据查询到达服务端。正式推理 POST 共 0 次，未上传图片、描述、代码或个人文件。应用美元账本上限 5，累计估算 0.310360，剩余 4.689640，未决和未知均为 0。看图路径复测前后账本 SHA-256 一致。没有查询服务商实际账单。

首次启动脚本在 Electron 模块顶层等待就绪，造成启动停滞，改用异步入口。临时 Chromium 配置无法解密既有凭据，改用应用原有的 safeStorage 配置与凭据类，保留单实例锁。临时项目、聊天、当日费率确认、验证设置与图片写入运行副本。离线夹具已验证网页截图、白边和中心颜色及四种请求构造。图片推理及编程的模拟测试单独记录在 [PROGRESS](../PROGRESS.md)。

## 验收入口与 OpenAI 参数

先执行 `npm run build:validation` 和 `npm run build`。运行 `.\node_modules\.bin\electron.cmd tests/media-live.mjs fixture` 可检查合成输入，不需要密钥，不访问服务。

真实入口只用于已授权的验收。关闭使用同一配置的应用，核对 [Astra](https://developers.openai.com/api/docs/models/gpt-6.2-astra)、[Flare](https://developers.openai.com/api/docs/models/gpt-image-2.6-flare) 的官方模型与费率，以及现有个人美元账本余量。命令格式如下，日期使用上海当日，逐项选择一次。

```powershell
.\node_modules\.bin\electron.cmd tests/media-live.mjs <action> --live-confirm-price-YYYY-MM-DD
```

- `access` 只执行[模型查询](https://developers.openai.com/api/reference/resources/models/methods/retrieve)。通过只说明未发现鉴权阻塞。仅缺模型读取权限的受限密钥仍可能有推理权限。
- `view`、`generate`、`edit` 分别执行一次真实分析、[生成](https://developers.openai.com/api/reference/resources/images/methods/generate)、[修改](https://developers.openai.com/api/reference/resources/images/methods/edit)，使用独立的固定输入。每次确认日期只授权该次运行。图片结果检查中心颜色与白边，不能代替完整视觉质量验收。
- `code` 执行一次截图分析，再将识别的蓝色方块要求通过工作台共用的草稿逻辑交给编程引擎。编程最多 8 次请求。验收脚本只对自己新建的临时项目操作，要求基线失败、修改通过、原文件保持及差异恰好匹配唯一目标后才允许应用。不会对用户项目自动应用。
- 所有计费请求遵循原有美元预算预留和停止规则。未收到有效用量时保留预留，禁止自动重发。鉴权或余额异常时停止，不通过修改账本、扩大上限或改换凭据规避。输出仅记录受控状态和计量，不记录密钥、图像或模型原始响应。
