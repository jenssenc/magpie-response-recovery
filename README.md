# Magpie 对话自动恢复

适用于 macOS 上的 Codex 与 Magpie。AgentRouter 的回复触及输出上限时，插件用原模型尝试续接。上下文压缩遇到特定错误时，插件将本次压缩交给可选的备用模型。GPT-6.3 Astra 请求中图片过多时，插件在发送前精简旧工具截图。日常对话沿用原模型，无需路由组。

[下载 v1.0.2](https://github.com/jenssenc/magpie-response-recovery/releases/tag/v1.0.2) · [反馈问题](https://github.com/jenssenc/magpie-response-recovery/issues)

> **首次安装需要运行 `python3 install.py`。** 安装脚本会注册本地插件，并将 Codex 的 Magpie 连接指向本机转发端口。只在 Magpie 中添加 GitHub 地址无法完成接入。

## 安装前

- 使用 macOS、Python 3 和运行中的 Magpie 本机网关。当前版本使用 `/Applications/magpie.app` 和 `/Applications/ChatGPT.app/Contents/Resources/node`，无需安装 npm 依赖。
- Codex 使用默认配置目录 `~/.codex`，当前供应商为 `magpie`。Magpie 使用默认目录 `~/.config/magpie`，并保持全局压缩模型为默认值。
- 首次安装需启用 AgentRouter 和星驰，两者都使用 Magpie 文字压缩。Codex 模型列表中需要有 `xingchiapi/gpt-6.1-sol`。安装后可在插件设置里改选其他备用模型。

**数据和费用**　三项保护默认开启。精简旧截图不会切换供应商。发生压缩重试时，Magpie 会把本次待压缩的历史交给备用供应商，可能包含项目资料和工具输出，并使用该供应商的额度。对跨供应商传输有限制的项目，请在恢复工作前关闭「压缩失败时自动重试」并保存。插件不单独记录对话正文。

## 首次安装

从 [Releases](https://github.com/jenssenc/magpie-response-recovery/releases) 下载并解压，在含有 `install.py` 的目录运行以下命令。

```sh
python3 install.py
python3 install.py --status
```

也可用 Git 获取同一版本。

```sh
git clone --branch v1.0.2 --depth 1 https://github.com/jenssenc/magpie-response-recovery.git
cd magpie-response-recovery
python3 install.py
```

已有本地安装时，直接用 `python3 install.py --status` 检查即可。正常情况下 `enabled`、`running` 和 `connected` 均为 `true`。该状态表示本机转发服务已启动、配置地址已接入。要确认当前会话在使用新连接，请检查下方的「最近请求」。

## 从 v1.0.0 或 v1.0.1 升级

v1.0.1 的图片保护只覆盖普通请求。v1.0.2 将同一规则用于上下文压缩和备用重试，也为等待摘要留出更长时间。

下载并解压 v1.0.2。等运行中的任务结束后，在新版目录中执行 `python3 install.py --disable`。再用 `python3 install.py --status` 检查，等待 `running` 变为 `false`，通常需要约 20 秒。

备份原插件文件夹 `~/.config/magpie/local-plugins/magpie-response-recovery`，再将新版下列文件和文件夹复制到原位置。保留原目录的 `install.json`，其中记录了本机端口。

```sh
target="$HOME/.config/magpie/local-plugins/magpie-response-recovery"
test -f "$target/install.json" && cp -R *.mjs server.js install.py package.json README.md page tests "$target/" && python3 install.py --enable
python3 install.py --status
```

确认 `running`、`connected` 均为 `true`，`limitImages` 显示图片保护开关的当前值。原有输出重试和压缩设置保留。

## 开始使用

1. 如果插件已安装，保留现有 Codex 模型。等正在执行的任务结束后，按 **⌘Q** 完全退出 Codex，重新打开原来的对话。已经打开的会话可能缓存了安装前的地址。
2. 在 **Magpie → 插件页面 → 对话自动恢复** 查看状态。接入后，符合条件的请求会更新「最近请求」。这里显示所有受保护会话的最近一次请求时间。未触发保护的请求不会增加「最近处理」记录。
3. 可分别控制输出续接、图片数量和压缩重试。要调整备用供应商，在「压缩失败时自动重试」下选择「备用压缩模型」，点「保存设置」。选择只影响后续的压缩重试。

## 自动处理范围

| 触发条件 | 自动处理 |
| --- | --- |
| `agentrouter/gpt-6.3-astra` 普通请求或 V2 压缩请求超过 50 张输入图片 | 在请求副本中，从最早的工具结果起，将超量的内嵌截图替换为文字标记。保留用户原图、最近一次包含图片的工具结果、所有文字和工具调用关系。备用压缩沿用同一份精简后的历史。原会话记录保持完整。 |
| 回复返回 `response.incomplete`，原因是 `max_output_tokens` | 用原模型再试一次。正文已经输出一部分时，取末尾最多 4,800 个字符作为衔接，续写时关闭工具。工具参数或推理被截断时，丢弃未完成的步骤，让原模型核对已有进度后缩小下一步。 |
| Codex 发起 V2 压缩，AgentRouter 返回 HTTP 400 且错误码为 `30000`，或网关明确报告压缩输出超限 | 只将这次压缩交给备用模型再试一次。默认使用星驰 GPT-6.1 Sol，推理强度为 medium。成功取得 Magpie 可读取的摘要后，原模型继续处理后续请求。 |

使用小尺寸样图测试时，当前 AgentRouter GPT-6.3 Astra 接口接受 50 张，51 张起返回 HTTP 400 和通用错误码 `30000`。图片保护只依据请求结构和数量触发，不依据错误码猜测。它不会多发一次请求。可精简的旧工具截图不足时，插件原样发送，供应商仍可能拒绝。在「最近处理」中可查看原图数、发送数及 HTTP 状态。

压缩重试最多等待 255 秒，给 Magpie 默认的 240 秒摘要处理和本地回退留出时间。插件会扣除首次请求已经用掉的时间，将两次请求的等待时间合计控制在 295 秒内。客户端提前断开时立即取消重试。「最近处理」会区分原模型直接响应、重试超时和主动取消。

每个请求最多自动重试一次。同一会话、模型、类型和输入在重试期间及结束后 3 分钟内不重复重试。已向客户端交付完整工具调用或检测到服务端工具开始执行时，跳过输出重试。主动取消、内容过滤、权限、限流及普通参数错误不触发上述恢复。重试失败仍保留原始错误。

## 连接和适用范围

- 适用于 macOS 上使用默认配置目录的 Codex 与 Magpie。本机服务由 Magpie 插件启动，使用 Codex 随附的 Node.js，仅监听 `127.0.0.1`，转发至原 Magpie 网关。安装程序只改动 Codex 配置中 `[model_providers.magpie]` 的本机 `base_url`。插件页面底部可核对两个端口。
- 插件安装在 `~/.config/magpie/local-plugins/magpie-response-recovery`。它读取本机网关、插件、供应商和模型配置，用于检查连接和筛选备用模型。运行状态位于 `~/.config/magpie/response-recovery` 和安装目录的 `page/state.css`。请勿上传安装目录或包含真实会话的日志。
- 自动恢复适用于接入后新发生的、带有请求长度的标准 `/v1/responses` 请求，模型标识以 `agentrouter/` 开头。旧版 `/backend-api/codex` 连接、手动固定账号、原生加密摘要、已过期的错误记录均不在压缩恢复范围内。插件不会回放旧任务。
- 备用候选来自当前已启用、支持 Magpie 文字压缩、已在 Codex 列出且标称上下文窗口至少为 272,000 token 的其他供应商模型。实际可用性由供应商的模型权限、额度和输入限制决定。指定了 Magpie 全局压缩模型时，插件暂停备用压缩重试。
- 插件不提高模型输出上限。正文续写仍有可能重复或漏掉少量内容。长回复、并行工具或无法安全识别的响应可能直接返回。现有会话卡在旧连接时，先完成当前工作，再完全退出并打开 Codex。

## 停用和恢复

只想暂停一种恢复时，在插件页面关闭对应的开关并保存。要完全停用，在 Magpie 插件列表关闭「对话自动恢复」。插件会尝试将自己接管的本机地址还原为原网关地址，保留其他配置。停用或移除前先等任务完成，之后重新打开 Codex，避免旧会话仍使用已关闭的端口。

需要命令行检查时，在解压后的插件目录中运行以下命令。已安装的机器无需再次安装。

| 操作 | 命令 |
| --- | --- |
| 查看安装、运行、连接和最近处理状态 | `python3 install.py --status` |
| 停用并核对地址还原，适用于服务中断后手动恢复连接 | `python3 install.py --disable` |
| 重新启用已有安装 | `python3 install.py --enable` |
| 取消插件注册并还原地址，保留本地文件 | `python3 install.py --remove` |
| 在具备原版应用路径、已配置两家供应商且 Magpie 网关运行的 Mac 上首次安装 | `python3 install.py` |
| 使用 Codex 随附的 Node.js 运行离线测试 | `/Applications/ChatGPT.app/Contents/Resources/node --test tests/*.test.mjs` |

## 验证范围

在独立测试会话中模拟两类首次错误，分别由真实 AgentRouter 与星驰 GPT-6.1 Sol 完成重试。压缩后，原模型从摘要中正确读回测试信息。另用隔离网关验证了正常回复、工具调用、重试失败、长时间生成、停用还原和重启接入。

v1.0.2 的隔离测试覆盖 50 张边界、用户原图保护、普通与自定义工具输出、开关逻辑、主动取消和并发去重。含 160 张合成图片的压缩请求精简为 50 张，主模型直接响应和备用压缩两条路径均返回可读摘要。延迟 185 秒的模拟备用请求也能正常完成。仓库中的测试文件均使用合成数据。
