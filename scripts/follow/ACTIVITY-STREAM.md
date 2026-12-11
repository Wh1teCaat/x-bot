# 关注事件流独立测试

无需 webhook、公网地址或 Cloudflare Tunnel；不会接入现有关注或聊天流程。先在项目目录运行 `npm start`，并完成账号 OAuth 授权。脚本从 `.data/accounts.sqlite` 和密钥读取指定账号的 Access Token；调用本地授权服务检查并在必要时刷新令牌，不需要复制令牌。X 是否接受用户令牌访问 Activity 接口以实际响应为准。

先查看已有订阅，避免重复创建或影响其他应用：

```bash
node scripts/follow/follow-stream.ts list 账号数字ID
```

对照测试应用令牌时，在 `.env` 配置 `X_ACTIVITY_APP_BEARER_TOKEN`，然后运行 `node scripts/follow/follow-stream.ts list 账号数字ID --app`。不要将令牌提交或分享。用户令牌和应用令牌的访问权限可能不同。

创建指定账号的入站关注订阅（此操作会修改 X 应用订阅，事件可能计费）：

```bash
node scripts/follow/follow-stream.ts subscribe 账号数字ID
```

启动监听：

```bash
node scripts/follow/follow-stream.ts stream 账号数字ID
```

用另一个账号关注该账号，观察终端输出；按 Ctrl+C 停止。需要能从本机访问 X API：系统 VPN 可直接使用，环境变量代理是否生效取决于 Node 版本和配置，不能假定 Node 默认读取代理变量。订阅不随进程结束自动删除，按需在 X 管理订阅。脚本断线后重连、仅在内存中去重，不补漏、不保存事件，也不判断是否互关。收到事件只能证明事件流接收成功。关于流的具体计费，请在 X 开发者控制台核对。

`npm run loop -- <账号ID>` 在 `X_API_ENABLED=false`（默认）时启动网页监听，使用通知页的 `NotificationsTimeline` 和聊天页的 WebSocket。账号设置里保存的 XChat PIN 用于解锁网页，正文按 WebSocket 消息 ID 从会话读取。收到单向关注时仍加入关注 Outbox，只有关注状态确认 `following` 后才发送欢迎。回关欢迎与入站回复共用队列。启用 `X_API_ENABLED=true` 后，监听器自动用 `X_ACTIVITY_APP_BEARER_TOKEN` 查询订阅并连接应用事件流，创建关注或私信订阅以及发送私信使用账号 OAuth 令牌；两种模式共用账号独立的私信 Outbox 和 Chat 页面锁。Chat 页读取、解锁和发送互斥；关注、镜像使用各自页面协调，仅在实际提交前与私信共用账号节流，默认放行间隔 1000–3000 毫秒。`--app` 显式选择应用令牌，其他 Activity API 命令可用于对照测试。

长时 loop 和普通 `follow-reply` 启用 API 后优先使用 Activity 流和私信 API。Activity 流不可用或连续三次连接中断时，在该账号的共享比特浏览器中打开通知和 XChat 标签页。私信 API 明确因额度、授权或服务不可用而没有发送时，同一条消息等网页会话就绪后再发送。发送结果不明的消息保留待核实。切换后沿用已有的消息去重和会话记录，账号任务重启时重新优先使用 API。使用 `--app` 进行独立测试时只走 API。

## 独立命令：回关监听 + 私信回复

API 模式按最后收到的流数据或保活信号估算断线时长。重连间隔在 5 分钟内时，通过 `backfill_minutes` 补录入站关注。进程启动、超过 5 分钟后重连，或 X 拒绝回放参数时，用当前账号的 OAuth 凭证分页读取 `followers` 和 `connection_status`，需要 `follows.read`。完整读取后，快照和已核验的关系写入 `.data/following.sqlite`，初始化标记写入 `.data/accounts.sqlite` 的账号表。两项写入在同一事务提交，0 位粉丝也会建立空基线。首次及后续对账都检查已核验的粉丝。互关进入现有欢迎私信流程，符合条件的单向关注进入回关队列，确认回关后进入同一个欢迎流程。待批准的关系等待确认。对账失败保留上一次完整快照，15 分钟后重试。分页能确认对方当前仍在关注，无法恢复准确的关注时间。

网页监听首次就绪、断线重连或通知恢复后，Xporter 会在独立的临时浏览器资料中完整导出当前账号的粉丝，包括私密账号。新账号首次完整导出只建立基线。之后按数字 ID 对比上次完整快照，把新增粉丝交给同一套回关和欢迎私信流程。导出失败时保留原快照，15 分钟后重试。

实时与补拉确认的互关都使用 `scripts/follow/dm-skill.md`。所有账号的首条欢迎都用一句英文感谢关注，并引导到 WhatsApp 客服。首条校验 WhatsApp 和目标号码是否出现在同一句中，失败后最多重试 3 次。仍未通过时记录生成失败。未配置 LLM 时使用预设欢迎语。

对方发来消息后，由 LLM 结合对话回答，并按话题引导到同一个 WhatsApp。账号设置中的四位 XChat PIN 用于解锁加密消息，更新 PIN 会重置解锁失败标记。消息和欢迎去重状态存于 `.data/customer-service.sqlite`，发送结果不明确时保留待核实。升级启动时，旧版尚未发送的定时引导会取消。

### 入站 DM 和 XChat 流测试

先停止占用 Activity 流锁的旧接口监听，配置 `X_ACTIVITY_APP_BEARER_TOKEN`，启动本地授权服务 `npm start`，并为账号授权 `dm.read`。在项目目录执行 `npm run dm:stream-test -- <账号数字ID>`。命令用应用令牌查询 `dm.received` 和 `chat.received` 订阅并连接同一条流；缺少订阅时使用账号 OAuth 用户令牌创建。收到事件时仅输出事件类型及元数据，不解密、不发回复。Ctrl+C 停止，已创建的 X 端订阅保留。重复消息只在本次进程内去重，断线期间不补漏。

要测试读取 XChat 正文，使用 `npm run dm:stream-test -- <账号数字ID> --decrypt`，在机器本地交互终端输入该账号已有的 XChat PIN（不回显、不保存）。程序从账号的现有安全备份恢复密钥，获取参与者签名公钥并验证消息，成功后会在终端显示正文；不要录屏或公开日志。首次读取会查询会话历史以获取密钥变更，不发送消息、不生成新密钥。实际账号的备份、历史和签名密钥能否访问仍需实测；首次 PIN 失败请勿反复尝试，以免耗尽备份允许的尝试次数。

若 X 返回 403，日志会标明失败的请求方法和路径。`GET /subscriptions` 是查询订阅，`POST /subscriptions` 是创建订阅，`GET /stream` 是连接流；检查账号 OAuth scope、X 应用权限和套餐后再排查对应步骤。账号页面显示已授权关注不代表已经授权 `dm.read`。

不启动完整 loop 也可以单独跑「监听回关 → 落库 → LLM 生成 → 发私信」：

```bash
# 终端 1：本地授权服务（私信发送与用户令牌刷新依赖它）
npm start

# 终端 2：独立使用旧 Activity API 监听（默认命令使用网页）
npm run follow-reply -- <账号数字ID> --app
```

先跑一遍本地自测（不访问 X、不调真实 LLM、不写真实数据库）：

```bash
npm run follow-reply -- <账号数字ID> --mock
```

该命令会串行处理事件、失败只记录不阻塞，行为与 loop 内的 `run` 子进程一致。真实发送仍需：账号重新授权拿到 `dm.read`/`dm.write`、应用具备 Direct Message 访问、并配置 `LLM_API_KEY`/`LLM_MODEL`/`LLM_BASE_URL`。

