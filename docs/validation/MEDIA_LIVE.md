# P4 / M1–M2 静态图片真实验收

## 2026-12-28 结果

**阻塞在鉴权阶段。** 使用应用已有的加密 OpenAI 凭据，官方模型查询返回 HTTP 401，错误码 `expired_secret_key`。密钥需要持有人更新。本轮按用户要求跳过，不创建或替换密钥，不使用另一个厂商，也不重置上限。

| 流程 | 真实请求结果 | 待验证 |
| --- | --- | --- |
| 看图 | 用修复后的应用后台及真实合成网页截图复测，正式上传前返回 `MEDIA_ACCESS_EXPIRED` | Astra 识别蓝色方块、解析输出并核算用量 |
| 生图 | 同一密钥失效后跳过 | Flare 生成蓝色方块、结果加密保存并读回 |
| 改图 | 跳过 | 提交独立合成图，将蓝色方块改成红色，保留白边 |
| 截图改代码 | 跳过 | Astra 提取颜色，真实引擎按截图改网页、验证、审阅和受控应用 |

只有模型元数据查询到达服务端。正式推理 POST 共 0 次，未上传图片、描述、代码或个人文件。应用美元账本上限 5，累计估算 0.310360，剩余 4.689640，未决和未知均为 0。看图路径复测前后账本 SHA-256 一致。没有查询服务商实际账单。

首次启动脚本在 Electron 模块顶层等待就绪，造成启动停滞，改用异步入口。临时 Chromium 配置无法解密既有凭据，改用应用原有的 safeStorage 配置与凭据类，保留单实例锁。临时项目、聊天、当日费率确认、验证设置与图片写入运行副本。离线夹具已验证网页截图、白边和中心颜色及四种请求构造。图片推理及编程的模拟测试单独记录在 [PROGRESS](../PROGRESS.md)。

## 验收入口

先执行 `npm run build:validation` 和 `npm run build`。运行 `.\node_modules\.bin\electron.cmd tests/media-live.mjs fixture` 可检查合成输入，不需要密钥，不访问服务。

真实入口只用于已授权的验收。关闭使用同一配置的应用，核对 [Astra](https://developers.openai.com/api/docs/models/gpt-6.2-astra)、[Flare](https://developers.openai.com/api/docs/models/gpt-image-2.6-flare) 的官方模型与费率，以及现有个人美元账本余量。命令格式如下，日期使用上海当日，逐项选择一次。

```powershell
.\node_modules\.bin\electron.cmd tests/media-live.mjs <action> --live-confirm-price-YYYY-MM-DD
```

- `access` 只执行[模型查询](https://developers.openai.com/api/reference/resources/models/methods/retrieve)。通过只说明未发现鉴权阻塞。仅缺模型读取权限的受限密钥仍可能有推理权限。
- `view`、`generate`、`edit` 分别执行一次真实分析、[生成](https://developers.openai.com/api/reference/resources/images/methods/generate)、[修改](https://developers.openai.com/api/reference/resources/images/methods/edit)，使用独立的固定输入。每次确认日期只授权该次运行。图片结果检查中心颜色与白边，不能代替完整视觉质量验收。
- `code` 执行一次截图分析，再将识别的蓝色方块要求通过工作台共用的草稿逻辑交给编程引擎。编程最多 8 次请求。验收脚本只对自己新建的临时项目操作，要求基线失败、修改通过、原文件保持及差异恰好匹配唯一目标后才允许应用。不会对用户项目自动应用。
- 所有计费请求遵循原有美元预算预留和停止规则。未收到有效用量时保留预留，禁止自动重发。鉴权或余额异常时停止，不通过修改账本、扩大上限或改换凭据规避。输出仅记录受控状态和计量，不记录密钥、图像或模型原始响应。
