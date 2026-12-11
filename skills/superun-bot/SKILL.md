---
name: superun-bot
description: Use when the user wants an agent to interact with a hosted Superun Bot, including authorization, chat, attachments, conversation history, and connector cards. The connection instructions provide the Bot ID and its dedicated MCP URL.
---

# Superun 托管 Bot

通过 `superun bot` 把用户的任务交给指定的 Superun 托管 Bot。Bot 名称、简介、`botId` 和专属 MCP URL 来自当前实例的接入指令。名称和简介用于识别，执行前用 `botId` 核对绑定。缺少 ID 或 URL 时，请用户补齐接入信息。

各 Bot 的业务能力以实例接入说明和实际回复为准。运行 `superun bot tools --mcp-url "$bot_url"` 查看实例开放的 MCP 工具。运行 `superun bot --help` 查看 CLI 命令列表，运行 `superun bot <子命令> --help` 查看用法和参数。

## 检查 CLI 和授权

先执行 `superun bot --help`，确认输出包含 `--mcp-url`、`--browser` 和 `--managed`。命令不可用时，使用接入材料指定的正式 CLI 版本及安装渠道。把实例提供的原始地址设为 `bot_url`，同一任务全程沿用。

先用 `whoami` 核对身份。CLI 会复用有效凭证，并在需要时尝试自动续期。缺少可用凭证时，命令会自行发起授权。根据 CLI 和用户浏览器所在的环境选择授权方式。

- 浏览器和 CLI 在同一台机器，或浏览器能访问 CLI 的 `127.0.0.1` 回调时，执行 `superun bot whoami --mcp-url "$bot_url" --browser`。需要授权时，CLI 会自动打开浏览器，请用户在该页面完成授权。
- CLI 跑在云端沙箱，或浏览器无法访问 CLI 的回环回调时，执行 `superun bot whoami --mcp-url "$bot_url" --managed`。该方式要求 Bot 已开通公网回调。需要授权时，将输出的链接展示给用户，请用户打开一次并完成授权。
- 输出授权链接表示授权已在进行。保持当前命令运行并等待结果，不要另跑 `login`，也不要手动重复打开同一链接。
- 发送消息或附件前，核对 `whoami` 返回的 `bot_id` 与接入信息的 `botId` 一致。Bot 允许匿名访问且返回 `is_anonymous: true` 时，视为已连通，并向用户注明当前是匿名身份。匿名身份没有邮箱、手机号。仅在收到 `anonymous_not_allowed` 或业务需要正式账号时，从匿名身份切换到正式账号。使用正式账号时，核对 `user_id` 对应预期账号。Bot 或账号不匹配时暂停。OAuth 凭证留在 CLI。
- `login` 仅用于主动换号，或授权失效且 CLI 明确提示重登时。使用同一 Bot URL 和授权方式执行 `login`。主动换号时请用户在授权页选择「切换账号」，完成后用 `whoami` 核对身份。同一账号重登后可以继续使用已有的 `conversation_id`。收到 `forbidden` 时，请用户联系 Bot 管理员确认访问权限。

## 发送与续读

```sh
superun bot ask --mcp-url "$bot_url" --text "$user_text" --wait 25
superun bot read --mcp-url "$bot_url" --conversation-id "$conversation_id" --after "$next_after" --wait 25
```

- 将用户的原始消息作为一个参数传入。保存 CLI 返回的 `conversation_id` 和 `next_after`。同一任务追问时给 `ask` 加 `--conversation-id "$conversation_id"`，新任务省略会话 ID。
- 首次 `ask` 返回 `replies: []` 且 `pending: true` 属于正常现象。当结果仍有 `pending` 或 `has_more` 时，用同一会话和最近一次返回的 `next_after` 调用 `read` 续读。没有游标时省略 `--after`。`--wait` 的合法范围为 0–25 秒（含两端），长任务通过多次 `read` 等待进展。用返回的事件 ID 去重，并向用户转达实际收到的 Bot 回复。遇到需要用户操作的追问或授权卡，展示下一步并等待用户。
- 如果 `ask` 超时或送达结果未知，先用 `read` 检查已知会话 ID，包括上传返回的 ID。没有已知会话时，可用 `superun bot conversations --mcp-url "$bot_url"` 查找能确认属于本次任务的会话。仍无法判断时，向用户说明送达状态未知，避免重复发送。
- 收到结构化追问 `bot.question` 时，展示问题及选项，等用户作答后在原会话调用 `ask`，加 `--question-id "$question_id"` 和非空的 `--text "$answer"`。追问答复只传文本。需要引用已有消息时，用 `--reply-to "$message_id"`。

## 附件

用户指定本地文件并要求发送时，先上传，再从上传结果取出 `conversation_id` 和 `file_id`，填入下一条命令。在已有会话中上传时，给 `upload` 加 `--conversation-id "$conversation_id"`。

```sh
superun bot upload --mcp-url "$bot_url" --file "$local_path"
superun bot ask --mcp-url "$bot_url" --conversation-id "$conversation_id" --file-id "$file_id" --text "$user_text" --wait 25
```

多附件在同一会话内依次上传，发送时对每个附件重复一次 `--file-id`，每条消息最多 10 个。只发送附件时可省略 `--text`。需要显式指定文件类型时，给 `upload` 加 `--mime "$mime_type"`。上传完成只代表文件已登记，Bot 的处理结果通过 `ask` 或 `read` 获取。

下载时，取 Bot 回复的 `files[].file_id` 和该回复所属的 `conversation_id`，写入用户指定的本地路径。目标已有同名文件时，先取得覆盖许可或选择未占用的路径。用 CLI 返回的 `saved_to` 告知用户保存位置。

```sh
superun bot download --mcp-url "$bot_url" --conversation-id "$conversation_id" --file-id "$reply_file_id" --out "$output_path"
```

CLI 默认最多下载 50 MiB。需要调整上限时，给 `download` 加 `--max-bytes "$max_bytes"`，单位为字节。

## 历史与停止

- 查看历史用 `superun bot conversations --mcp-url "$bot_url"`。返回 `next_page` 时，加 `--page "$next_page"` 继续翻页，即使当前页为空。用户选定会话后，用对应的 `conversation_id` 回看或续聊。
- 用户要求停止远端任务时，用 `superun bot stop --mcp-url "$bot_url" --conversation-id "$conversation_id"`。返回 `stop_requested` 表示已提交停止请求，用 `read` 确认最终状态。尚无明确结果时，告知用户停止请求已提交，远端状态待确认。

## 第三方连接器授权

收到 `bot.connector` 卡片时，向用户展示等待授权的连接器和步骤。用户选择授权后，用卡片所属的会话及返回的 `card_id`、`action_id` 获取授权入口。

```sh
superun bot connector --mcp-url "$bot_url" --conversation-id "$conversation_id" --card-id "$card_id" --action-id "$action_id" --mode get_url
```

让当前用户打开返回的 `authorizationUrl`。用户确认已完成授权时，用相同参数并改为 `--mode complete`。用户选择放弃时用 `--mode cancel`。以服务端返回的状态为准。状态为 `pending` 时保留卡片并等待用户确认。状态为 `applying` 时续读原会话。遇到 `http_409` 或 `http_410` 时，先续读会话刷新卡片状态。未读到新状态时，向用户说明结果待确认。

## 云电脑接管

云电脑是 Bot 干活用的远程桌面。Bot 在回复里请用户到云电脑上亲手操作时，为用户签发一个临时接管链接。用户自己提出要操作云电脑时也签发。链接签出后要在很短的时限内在页面上点「接管」，所以在用户准备好打开链接时执行。

```sh
superun bot takeover --mcp-url "$bot_url" --conversation-id "$conversation_id"
```

- 返回 `url` 时，立即把它交给当前用户，由用户在自己的浏览器里打开。从执行命令起算，用户要在 `claim_within_seconds` 秒内在页面上点「接管」。点了之后，用户一直控制 `bot_name` 的云电脑，直到在页面上点「归还控制权」或关闭页面。错过时限时页面只能观看，再执行一次取得新链接。
- 返回名单 `desktops` 时，这场会话里有几台可接管的云电脑，本次没有签发链接。按 Bot 回复里提到的名字选一项。拿不准时请用户选。再执行一次，加上 `--bot-id`，值是该项的 `bot_id`。
- 请用户操作完后点「归还控制权」并告诉你。然后在原会话用 `ask` 发一条消息，告知 Bot 用户已交还云电脑。
- 拿到链接的人能观看这台云电脑，在时限内也能接管。链接只交给当前用户。
- 收到 `http_409` 时，这场会话没有可接管的云电脑，或云电脑暂时没有就绪，返回的说明会讲是哪一种。向用户说明，没有就绪时稍后再执行一次。云电脑休眠时首次执行可能超时，同样再执行一次。收到 `http_403` 时，向用户说明当前使用权限不含接管。
