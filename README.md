# X 回复筛选与 API 关注

流程在 clone 完成后，以 clone 目标博主为采集对象：读取该博主最近 10 条有回复的帖子，按新到旧逐条用 CommentCrate 导出回复用户 CSV，补充关注/粉丝数并筛选关注；帖子全部处理完后，再用 exporter24 导出博主粉丝 CSV，按同一固定规则筛选关注。关注/粉丝数优先取自 CSV；缺失时用 exporter24 读取，扩展不可用或失败时再用 Playwright 打开候选主页读取。固定规则为两者都大于 50，且较大值不超过较小值的 3 倍。阿拉伯文字筛选和模型评估是可选路径，且只用于帖子回复；粉丝列表没有回复文本。最后通过 X 官方 API 关注每批入选用户。回复内容和公开关注数据不能证明用户所在地或国籍。

控制台账号详情的“复制当前日志”会复制当前显示的一页日志；需要更早的记录时，可先点击“更早日志”。

## 授权与启动

1. 参考 `.env.example` 配置 X 应用和模型，并将 `X_AUTO_START_LOOP` 设为 `false`。X 开发者控制台的 OAuth 回调须与 `X_REDIRECT_URI` 一致，默认为 `http://127.0.0.1:3000/oauth/callback`。
2. 在一个终端运行 `npm start`，打开 [本机授权与 Cookie 页面](http://127.0.0.1:3000/)，完成账号授权并记下数字 ID；授权和 cookie 导入在同一个页面。运行任务期间保持该服务运行。
3. 安装 Playwright 的浏览器（首次运行一次）：

   ```sh
   PLAYWRIGHT_BROWSERS_PATH=.data/playwright-browsers npx playwright install --no-shell chromium
   ```

4. 打开比特浏览器并启用本地 API，从控制台启动账号，或运行 `npm run loop -- <账号数字ID>`。程序默认通过比特浏览器的窗口池，以导入的 Cookie 登录，并在使用 exporter24 前使用 `X_EXPORT_TOKEN` 登录。优先使用账号的首选窗口，窗口忙时使用其他空闲窗口；6 个窗口同时最多运行 5 个任务。**任务可能实际发送关注请求。**

X Cookie 单独保存在 `.data/cookies/`。窗口在不同账号之间切换时，先备份上个账号的 exporter 历史并清理 X 登录资料，再恢复目标账号的历史和 Cookie；没有历史则从头抓取。正常关闭窗口时也会保存历史快照。首次使用未授权的窗口时会显示 CommentCrate 授权页，点击“授权访问 X”并允许后程序自动继续。检测到旧版 exporter 历史时，程序先提取独立快照；读取失败时保留原历史和断点。

账号启动时会优先复用已验证的窗口。如果工作池为空，或找不到可租用窗口且仍有空位，程序会通过本地 API 在当前比特工作区按需创建一个窗口，验证两款插件后再绑定或租用。工作池最多 6 个窗口，手动运行 `npm run bitbrowser:pool -- prepare` 可预先补齐。

使用 `npm run bitbrowser:pool -- open 1`（序号 1–6）打开时会加载 CommentCrate 和 exporter24，`npm run bitbrowser:pool -- close 1` 关闭。窗口关闭 Cookie 与扩展数据同步，并按运行时租约独占分配。

账号的首选窗口保存在 `.data/bitbrowser-bindings.json`；它只是优先选择，忙时可借用其他窗口。窗口必须保持 Cookie、IndexedDB 和扩展数据同步关闭。比特浏览器客户端和本地 API 必须保持运行；账号历史快照保存在 `.data/account-data/<账号ID>/`。

Playwright 从 Chrome 官方更新服务下载扩展包，验证包签名和扩展 ID 后再加载。首次使用窗口时，CommentCrate 会显示授权页：点击“授权访问 X”，并在浏览器权限提示中选择允许。程序等待授权完成后自动继续。X Cookie 需保持有效；新账号启动前需先导入 Cookie。

旧版 `profile:template` 和 `profile:repair` 命令仅用于旧 Chrome 资料，不会修改新的 Chromium 资料。

可用环境变量覆盖：

```env
X_PROFILE_TEMPLATE=.data/profile-template
X_PROFILE_TEMPLATE_SOURCE=/path/to/Chrome/user-data
```

模板不存在时仍走原来的手动安装流程。

### 用 cookie 跳过手动登录

已有登录态时，把 cookie 文件放到 `.data/cookies/<账号数字ID>.json`（Netscape 格式的 `cookies.txt` 或复制来的 `Cookie:` 请求头可命名为 `<账号数字ID>.txt`；也可用 `X_COOKIE_FILE` 指定路径）：

```sh
mkdir -p .data/cookies && chmod 700 .data/cookies
chmod 600 .data/cookies/<账号数字ID>.json
```

当该账号尚未标记 `chromeReady` 时，`npm run loop` 会读取并注入 cookie，跳过 Chrome 登录窗口，随后照常校验账号与 CommentCrate。支持 Playwright storage state（`{ "cookies": [...] }`）、浏览器扩展导出的数组、Netscape `cookies.txt` 或 `auth_token=...; ct0=...` 请求头，也可以只写最简单的：

```json
{ "auth_token": "...", "ct0": "..." }
```

只想确认 cookie 能登录、不执行任务时加 `--check-only`（不会发送关注请求）：

```sh
npm run loop -- <账号数字ID> --check-only
```

`auth_token` 与 `ct0` 必须来自同一次登录；其他 x.com / twitter.com cookie 会一并保留。注入的 cookie 会写入该账号的资料目录，供后续运行复用。cookie 只代替登录，**不会安装 CommentCrate**，该资料仍需已安装并授权插件。cookie 等同于账号密码，`.data/` 已被 git 忽略；校验失败时脚本会提示更新文件或删除文件以回到手动登录。

### 批量导入 cookie 与自动执行

启动 `npm start` 后打开：

```text
http://127.0.0.1:3000/
```

授权和 Cookie 导入位于 `/cookies`。在“已授权账号”输入 X 用户名即可查看该账号的窗口状态、Cookie 和 PIN 保存状态，并保存、更新或移除 XChat PIN。

本机接口均需 `X-Local-Request: 1`。用户名不区分大小写，路径中省略 `@`。

| 接口 | 用途 |
| --- | --- |
| `GET /api/accounts/by-username/<username>/browser-status` | 查看单个账号的浏览器状态、失效标记、Cookie 和 PIN 保存状态 |
| `POST /api/accounts/by-username/<username>/xchat-pin` | 用 `{"pin":"0042"}` 加密保存四位 PIN，用 `{"pin":null}` 移除 |

页面支持一次导入多个账号的 Cookie。单个账号可以直接粘贴 Chrome 扩展导出的 Cookie 数组，账号 ID 会从 `twid`（`u%3D<id>`）自动识别。

```json
[
  { "domain": ".x.com", "name": "auth_token", "value": "...", "httpOnly": true },
  { "domain": ".x.com", "name": "twid", "value": "u%3D1234567890" },
  { "domain": ".x.com", "name": "ct0", "value": "..." }
]
```

多账号导入时，每项提供 `accountId` 或 `username`，以及 `cookie`：

```json
[
  {
    "accountId": "1234567890",
    "cookie": { "auth_token": "...", "ct0": "..." }
  },
  {
    "username": "alice",
    "cookie": "auth_token=...; ct0=...;"
  }
]
```

导入后会写入 `.data/cookies/<账号ID>.json`（权限 0600），并把该账号的 `chromeReady` 清掉，下次运行会重新校验 cookie 和 CommentCrate。cookie 导入只负责登录，**不会安装 CommentCrate**。

自动选择执行会依次检查有 Cookie 的有效授权账号，使用第一个仍能登录的账号执行一轮采集。自动检查使用 `--check-only`，不会发送关注请求；单轮采集写入 Outbox，由主 loop 的 worker 消费。后台自动任务的日志在 `.data/auto-run.log`。所有账号都检查失败时会退出。

`X_AUTO_START_LOOP=true` 可以启用旧版后台账号实例。切换到前台命令前，先用 `npm run account -- stop <账号数字ID>` 停止该账号的旧实例，避免资料目录被占用。

同一账号优先复用已打开且空闲的实例：再次授权或执行 `npm run account -- run <账号数字ID>` 可以启动下一轮。`npm run account -- status <账号数字ID>` 查看状态及错误；`npm run account -- stop <账号数字ID>` 关闭该账号的实例，保留其资料目录。实例只复用给绑定的账号，不在账号间共享登录状态。

授权申请 `tweet.read`、`users.read`、`follows.read`、`follows.write`、`tweet.write`、`media.write`、`dm.read`、`dm.write` 和 `offline.access`。已有账号如缺少权限需重新授权。账号相关状态统一保存在 `.data/accounts.sqlite` 的账号表：自增主键、X 账号数字 ID（uuid）、用户名（索引）、是否已 clone、clone 来源账号信息（用户名/显示名/数字 ID/完成时间）、历史关键词字段（keywords）、是否已在账号资料 Chrome 登录并安装插件、是否已认证，以及 access / refresh 令牌（AES-GCM 加密，密钥在 `.data/key`）。二者位于同一机器，保护范围限于避免意外查看。服务只监听本机，不要将其公开到网络。用户查询和关注会消耗 API 额度，具体权限、费用及限额以 X 开发者控制台为准。

## 单轮调试

正常执行统一使用长时 `npm run loop`。只测试单轮阶段时加 `--loop-only`：

```sh
npm run loop -- <账号ID> --loop-only [--target <博主用户名>] [--language ar] [--evaluate] [--yes]
```

`--loop-only` 不 clone、不启动 mirror、不进入长时模式。恢复任务：

```sh
npm run loop -- <账号ID> --loop-only --resume <任务ID>
```

并行账号各自使用独立的浏览器窗口，最多同时运行五个。X 页面熔断和恢复探测按账号数字 ID 隔离，帖子与用户去重仍使用共享记录。

单轮 loop 使用账号的 clone 目标作为博主（`--blogger` 仅作为未 clone 账号的手动兜底）。流程：

1. 读取博主最近 10 条帖子，按新到旧排序，跳过没有回复的帖子。
2. 对每条帖子：CommentCrate 导出回复 CSV → exporter24/主页补充关注/粉丝数 → 固定规则筛选 → 可选语言/模型评估 → 关注入选用户。
3. 所有帖子处理完后：exporter24 读取一批 200 名博主粉丝 → 同一固定规则筛选 → 入选者写入关注 Outbox。主 loop 在本批入队完成 15 分钟后，从断点处理下一批，直到粉丝读完；最后一批可以不足 200 人。

粉丝断点按授权账号和博主保存在 `.data/loop.sqlite`，分页游标和已抓取记录保存在 exporter24 历史任务及账号快照中。每次抓取先查询该博主最近更新的粉丝历史：同一任务沿用本地偏移，另一条历史任务从该记录开头处理，确认没有历史或任务无法恢复时从头抓取；无法读取数据库时停止并保留原断点。扩展在完整分页边界暂停；本页超出 200 人的记录留给下一批，避免中途暂停漏人。筛选入队成功才推进本地偏移；失败后保留断点。定时调度会恢复尚未产生批次、没有关注操作的失败尝试；已有批次、运行状态不明或关注结果不明的任务仍需人工检查。恢复成功后，同一断点的旧失败尝试会标记为已替代并保留记录。帖子采集完成后才启动粉丝批次；粉丝批次与延迟回复任务串行，忙碌时会顺延。

固定规则：关注数和粉丝数都大于 50，且较大值不超过较小值的 3 倍。阅读会串行并带随机延迟。`--language ar` 只影响帖子回复用户；`--evaluate` 只评估回复用户，粉丝列表不做模型评估。关注时优先使用 CSV 的用户数字 ID，缺失时才批量解析用户名。**该命令会实际发送关注请求。** 粉丝导出依赖 exporter24 的登录/额度；大粉丝量账号可能超时。

同一个账号的采集、登录检查、资料复制和浏览器关注使用该账号的 X 页面熔断。仅统计当前任务页面的主文档及该阶段使用的 X 接口。回复、资料和粉丝采集还会统计对应扩展发出的相关请求。这些请求返回 429 或连续三次服务端错误时暂停账号的网页操作。冷却到期且该账号没有采集调度器负责恢复时，比特浏览器可以执行一次只读首页检查。只有确认首页正常、账号匹配且没有新的熔断时，才恢复页面操作。独立资料复制遇到熔断会退出。已有的账号级状态继续生效，旧的全局记录保留供排查。确认恢复且该账号没有运行中或冷却中的采集任务后，可用 `npm run x:page-circuit-reset -- <账号数字ID>` 人工解除。

X API 按令牌与接口隔离，429 立即熔断，连续三次网络或服务端故障后熔断，冷却至少 15 分钟（遵循更长的 `Retry-After` 或重置时间），到期只放行一个真实请求作半开探测。写操作结果不明确时保留人工核查。API 冷却状态持久化在 `.data/x-api-circuits.sqlite`，令牌仅以哈希用于隔离。

exporter24 粉丝批次及资料补数的暂时故障独立使用持久化退避：依次等待 5、10、15 分钟并添加最多 10% 抖动，第四次失败暂停；账号登录、额度和无法确认扩展任务已停止等情况直接暂停检查。粉丝导出重试前会确认扩展任务已停止，不推进未完成批次的偏移。检查并停止扩展任务、解决原因后，可用 `npm run exporter:retry-reset -- <账号数字ID>` 清除该账号的退避状态，再重新启动任务。退避时间和次数保存在 `.data/loop.sqlite`，与 X 熔断状态分开。

CommentCrate 免费版每个帖子只扫描一级评论（不展开楼中楼和“疑似垃圾”回复），最多导出 200 条；X 帖子上显示的回复数包含这些未导出的回复，因此本地 CSV 往往明显少于页面数字。需要楼中楼和更完整的回复列表时，需要使用 CommentCrate Pro 或另做页面补抓。程序会在日志里同时打印导出条数和帖子显示的回复数。

exporter24 免费账号累计导出 100 条后会弹出“Leave us a 5-star review”提示。配置 `.env` 的 `X_EXPORT_TOKEN` 后，程序首次使用时调用 exporter24 的登录接口换取会话并写入扩展存储，同一浏览器上下文内复用已确认的会话（等价于扩展的 “sign with token”）；出现 5 星评价、登录页或额度弹窗时再次登录。登录需要重新加载页面时，粉丝任务从已保存的历史断点继续。建议把 `X_EXPORT_TOKEN` 配成有 unlimited 权益的账号。未配置令牌时不会尝试登录，浏览器模式的计数读取可回退到主页读取，粉丝分批抓取保留断点并报出需要登录的错误。

### 关注 Outbox

筛选结果按账号和目标 ID 去重写入 `.data/following.sqlite` 中的 Outbox。正常主 `npm run loop` 启动后台 worker，默认自动执行：每批最多 10 人，批次间隔至少 15 分钟，每账号最近 24 小时最多 400 次本程序关注尝试。请求限流或达到本程序配额会保留待处理项；结果不明确或处理中断则转为待核实，不自动重发。网页或其他应用的关注不会计入本程序配额。旧的 `--yes` 保留兼容，默认已经无需确认。

关注默认由 Outbox 使用账号绑定的比特浏览器执行。启用 `X_API_ENABLED` 后改为 X API，API 失败时保留队列或待核实状态，不自动切换浏览器重发。CommentCrate 和 exporter24 继续负责导出。回复候选按原帖链接、回复 ID 和用户名定位，点击该回复「更多」菜单里的关注项。粉丝候选通过 X 搜索的 People 页面进入精确匹配的用户主页，核对数字 ID 后点击关注。筛选阶段暂时查不到数字 ID 的候选会先按用户名入队，完成身份核对后再写回数字 ID。浏览器窗口被采集占用或 X 搜索暂时不可用时，等待后续批次。

API 返回限流或账号封禁时暂停相应操作。浏览器显示限流、登录或验证提示时暂停；点击结果不明确的条目进入待核实状态。私信欢迎与回复遵循同一个开关，两种模式共用账号独立的 Outbox；Chat 读取、解锁和私信发送共用账号的 Chat 页面锁，关注和镜像不占用该锁。

账号节流由 `X_ACCOUNT_ACTION_GAP_MIN_MS` 和 `X_ACCOUNT_ACTION_GAP_MAX_MS` 控制，默认 1000–3000 毫秒，控制同账号相邻关注、私信、发帖的提交放行间隔。节流状态跨进程持久化在 `.data/account-action-throttle.sqlite`；等待时释放数据库事务，已开始的关注或发布可与另一页面的后续操作重叠。同账号 Chat 页始终串行，纯读取不消耗提交间隔。原有关注批次、24 小时关注上限和镜像发帖间隔继续生效。修改设置后重启该账号所有任务，避免新旧锁逻辑混用。

需要每批手动确认时，主 loop 添加 `--confirm-follow`；非交互终端无法确认时 worker 退出，候选人保留在 Outbox。单独的 `--loop-only`、`--mirror-once`、页面单轮任务结束后不会持续运行 worker，队列会保留，启动主 loop 后继续处理。主 loop 或 worker 停止时不会清空队列。

```sh
node scripts/follow/outbox-control.ts status <账号ID>
# 人工核实后，先用 loop:health resolve-api-follow 处理 uncertain，再重新排队
node scripts/follow/outbox-control.ts retry <账号ID> <目标ID>
```

重启 `npm start` 以加载服务端配额改动。仅本程序已记录的请求计入配额；限制无法保证符合 X 自动关注规则。


API 模式先用 X API 每批最多查询 100 个用户名的公开计数，剩余候选使用 exporter24 补数。计数仍不全时保留筛选断点。补充到的关注/粉丝数会写回原 CSV 同目录的 `*-enriched.csv`，新增 `followersCount`、`followingCount` 两列；筛选和关注使用同一份内存数据。

模型配置为 `LLM_API_KEY`、`LLM_BASE_URL`、`LLM_MODEL`，仅在使用 `--evaluate` 时需要。结果和任务状态保存在 `.data/loop-runs`、`.data/loop.sqlite`，API 关注记录在 `.data/following.sqlite`。任务可从断点恢复：

```sh
npm run loop -- <账号ID> --loop-only --resume <任务ID>
npm run loop:health
```

旧的浏览器关注任务不会自动迁移为 API 任务，需要先核对其已关注和结果不明的用户。

## 自动选择目标博主

`--target` 优先：

```sh
npm run loop -- <账号ID> --target <博主用户名>
```

未指定 `--target` 且账号尚未 clone、尚未占用目标时，每个账号独立随机选一个预设关键词，默认用浏览器 People 搜索时尚相关博主，再逐一检查；启用 API 时使用 `users/search`。关键词包括阿拉伯语时尚用词和海湾地区时装周。

- 粉丝数 > `CLONE_TARGET_MIN_FOLLOWERS`（默认 1000）
- 最近最多 3 条非转推、非回复帖子中，至少 `CLONE_TARGET_REQUIRED_POSTS` 条（默认 1）回复数达到 `CLONE_TARGET_MIN_REPLIES`（默认 50）

每页跳过已 clone 或已被其他账号占用的博主。默认使用浏览器 People 搜索并滚动读取候选，打开主页核对数字 ID、粉丝数和帖子回复数；API 模式使用 `next_token` 继续翻页。选中目标后，程序先用数据库事务占用该博主，供帖子回复采集和粉丝筛选复用。中途失败时，同一子账号重试会继续使用已占用的目标。可用参数：

```sh
CLONE_TARGET_MIN_REPLIES=50
CLONE_TARGET_MIN_FOLLOWERS=1000
CLONE_TARGET_REQUIRED_POSTS=1
CLONE_TARGET_MAX_CANDIDATES=0
FASHION_SEARCH_QUERIES='chanel,met gala,fashion week,vogue korea,arab fashion,dubai fashion week,موضة,أزياء عربية,أزياء خليجية,أسبوع الموضة في الرياض'
```

候选检查上限为 `0` 时，搜索会继续滚动或按 API 返回的 token 翻页。配置为正数时，达到该数量会停止并在日志里说明原因。

账号已经 clone 时不会重新搜索，直接使用 `copied_from_username`；传入不同 `--target` 会报错。

运行设置中的 `X_API_ENABLED` 默认 `false`。在控制台「设置」勾选「启用 X API」，或在 `config.toml` 的 `[runtime]` 中设为 `true` 后，重启服务和账号任务生效。该开关控制关注、用户查询、事件监听、私信及镜像；关闭时使用 Playwright 和网页 Network/WS，开启时用 X API 替换对应操作。比特浏览器管理 API、LLM 和导出插件的服务连接独立保留。clone 始终保留原用户名。

## 长时 loop（可选资料复制、镜像和采集）

```sh
npm run loop -- <账号ID> [--target <博主用户名>] [--clone] [--cookie <文件>] [--language ar] [--evaluate] [--loop-only] [--confirm-follow] [--mirror-once|--no-mirror] [--check-only]
```

行为：

1. 账号首次选定目标后，默认直接使用该博主进行采集。显式传入 `--clone` 时，才会先复制该博主的资料。
2. 账号已 clone：跳过 clone，直接使用账号表里的 `copied_from_username`；
   若传入不同的 `--target` 会报错，不会重新 clone 或更换目标。
3. **先启动 mirror 子进程**，持续监听目标新帖并立即镜像发布；子进程异常退出 5 秒后自动重启。
4. 初始 loop 筛选该博主近期帖子的回复者。随后由粉丝定时任务分批筛选同一博主的粉丝。
5. 初始 loop 结束后，父进程保持长时运行，每隔 `MIRROR_REPLY_SCHEDULER_MS` 检查延迟回复任务：
   - 到期任务执行 `loop --loop-only --post <原帖>`，只处理该帖回复，不处理粉丝
   - 任务串行执行，避免和当前 loop 争用账号
   - 失败最多重试 3 次
6. mirror 子进程只负责监听/镜像/登记任务；延迟任务由父 loop 执行。
7. `--mirror-once`：mirror 只回填 3 条，初始 loop 后退出，不进入长时模式。
8. `--no-mirror`：不启动 mirror，保留粉丝定时续抓和关注 Outbox worker。
9. `--loop-only`：只跑一次 loop，不 clone、不启动 mirror、不进入长时模式，用于测试。
10. `--check-only`：只检查登录和插件，并打印 clone 状态/持久化目标，不执行 clone、loop 或 mirror。

持久化位置：

- clone 状态与目标：`.data/accounts.sqlite` 的 `cloned`、`copied_from_username`、`copied_at` 等字段
- mirror 目标、水位线和延迟回复任务：`.data/mirror.sqlite`
- loop 任务/批次状态：`.data/loop.sqlite` 和 `.data/loop-runs/*.json`

## 镜像发帖（准实时 hook）

把某个目标用户的**新发帖**复制文本与图片、用另一个授权账号发新帖（视频/GIF 跳过）。默认通过 Playwright 读取目标主页并操作发布编辑器；启用 `X_API_ENABLED` 后，目标新帖获取、发帖和图片上传改用 X API。以下 filtered stream 与 REST 行为仅适用于 API 模式。X 不提供面向任意第三方的“发帖即回调”webhook，这里启动时先回填目标最新 3 条，随后优先用 **filtered stream**（一条长连接、X 实时推送，需 API 套餐支持 filtered stream，并使用 App-Only Bearer Token：`X_STREAM_BEARER_TOKEN`，未配置时复用 `X_ACTIVITY_APP_BEARER_TOKEN`）；连不上或套餐不支持时自动回退到 REST 轮询（间隔默认 60 秒，可用 `MIRROR_INTERVAL_MS` 调整，`--poll` 强制轮询，`--once` 只跑一次；`--backfill-only` 只复制最新 3 条然后退出，适合测试）。每条实际镜像帖之间随机等待 5–10 秒，可用 `MIRROR_POST_GAP_MIN_MS`、`MIRROR_POST_GAP_MAX_MS` 调整；轮询间隔和每次 API 请求也有随机抖动，可用 `MIRROR_POLL_JITTER_MS`、`MIRROR_REQUEST_JITTER_MS` 调整。状态持久化在 `.data/mirror.sqlite`，重启后从水位线继续，不会重复发同一帖。

### 新帖延迟回复爬取

镜像发帖成功后，会立即把目标原帖登记为一条延迟回复爬取任务。默认 **5 小时后**执行：

```sh
MIRROR_REPLY_DELAY_MS=18000000   # 5 小时，单位毫秒
```

完整 `npm run loop` 中由父 loop 执行；单独运行 `npm run mirror` 时由 mirror 自己的调度器执行。执行时启动：

```sh
npm run loop -- <发帖账号ID> --loop-only --post <目标原帖链接> --target <博主>
```

只处理这一条帖子的回复，不处理粉丝列表。筛选结果写入关注 Outbox；由主 loop 的 worker 分批处理。单独运行 mirror 时需另行启动主 loop 来处理 Outbox。

相关参数：

```sh
MIRROR_REPLY_DELAY_MS=18000000     # 延迟多久执行，默认 5 小时
MIRROR_REPLY_SCHEDULER_MS=60000    # 调度器检查间隔，默认 60 秒
MIRROR_REPLY_RETRY_MS=600000       # 失败重试间隔，默认 10 分钟
```

- 任务持久化在 `.data/mirror.sqlite` 的 `mirror_reply_jobs` 表
- 失败最多重试 3 次
- `--backfill-only` 和 `--once` 不启动调度器，任务会保留到下一次持续监听
- 单独运行 mirror 时不会启动关注 Outbox worker；队列保留到主 loop 启动。


```sh
# 目标用户发新帖后，复制文本用发帖账号发新帖（发帖账号须具备 tweet.write）
npm run mirror -- <目标用户名> <发帖账号数字ID>
npm run mirror -- list
npm run mirror -- remove <目标用户名>
```

默认使用独立的比特任务窗口读取目标主页、定时检查新帖并通过发布编辑器复制文本与图片，发送结果不明确时保留人工核对。启用 `X_API_ENABLED` 后使用以下 API 路径，发帖账号需授予 `tweet.write` 与 `media.write`。程序按目标用户名解析数字 ID，**启动时先回填目标最新 3 条帖子**，随后优先用 filtered stream 实时监听新帖（需 `X_STREAM_BEARER_TOKEN` 或 `X_ACTIVITY_APP_BEARER_TOKEN` 这类 App-Only token；用户 token 会被 X 以 403 拒绝），失败回退 REST 轮询（`since_id` 只取新帖、排除转发）。每条帖子复制文本（截断到 280 字符）与图片（最多 4 张，jpg/png/webp，≤5 MB），**视频和 GIF 跳过**；失败的帖子最多重试 3 次后跳过，收到 429 冷却 15 分钟。**复制原文内容有被 X 判为垃圾/冒充的风险**，请自行评估并控制频率。

## 失败与冷却

采集阶段遇到 X 429 会进入已有的冷却和探测流程。Outbox 关注遇到 429 会停止当前批次并保留条目，在下次批次间隔后再尝试；结果不明记录为 `manual`，需要先核实。插件导出中断也需先核实。

人工核实 API 关注的实际状态后，可记录结果（不发送请求）：

```sh
npm run loop:health -- resolve-api-follow <授权账号数字ID> <目标账号数字ID> following
# 其他结果：pending、not_following
```

旧浏览器关注记录仍可用 `resolve-follow <当前用户名> <目标用户名> following|pending|not_following` 核实。若确需人工重置熔断，可执行 `npm run loop:health -- reset x <账号数字ID>` 或 `-- reset llm`；重置本身不会启动任务。

## 备用与测试

脚本和测试均使用 TypeScript，Node.js 22.18 及以上版本可直接运行。`npm run typecheck` 检查源码、脚本和测试；当前配置尚未开启 TypeScript 严格模式。`npm test` 使用本地模拟接口，不访问真实 X API；浏览器测试可用 `XBOT_BROWSER_TEST=1 npm test` 启用。

## 脚本目录

- `scripts/account/`：账号实例、状态与登录检查。
- `scripts/browser/`：浏览器连接、启动和 exporter24 计数读取。
- `scripts/clone_user/`：独立的账号资料复制，使用 `npm run clone_user -- <目标用户名> <子账号资料名>`，可加 `--cookie <文件>`、`--dry-run`、`--update`。复制头像、显示名称、完整简介和横幅，保留账号原用户名；`--update` 可刷新已 clone 账号的资料。clone 完成后，loop 默认使用该来源博主采集帖子回复。
- `scripts/mirror/`：目标发帖镜像（准实时 hook）。使用 `npm run mirror -- <目标用户名> <发帖账号数字ID>` 注册并持续轮询目标新帖，复制文本用发帖账号发新帖；`npm run mirror -- list` 查看，`npm run mirror -- remove <目标用户名>` 移除。
- `scripts/follow/`：关注操作、回关与私信监听。`npm run loop` 和独立命令 `npm run follow-reply -- <账号数字ID>` 默认以账号的 X Cookie 启动常驻比特监听窗口。`/notifications` 从 `NotificationsTimeline` 的网页响应获取入站关注，`/i/chat` 从 WebSocket 获取入站私信，按消息 ID 在网页读取正文。页面要求解锁时使用账号设置中的 XChat PIN，也可以在监听窗口手动输入 PIN。读取正文会打开相应会话，X 可能将它标记为已读。监听窗口与采集窗口分别运行，采集轮次结束后监听继续。启用 `X_API_ENABLED` 后改用 X Activity API 监听和 API 私信发送。`--mock` 用于本地自测，`--app` 可显式选择应用令牌的 X Activity API。默认网页模式的欢迎与回复通过账号独立的 DM Outbox 在聊天页发送，逐词及逐字符随机延迟；Chat 页面锁只协调会话切换、读取、解锁和发送。关注由主任务窗口租约与关注 worker 协调，镜像发布有独立页面锁；三者在实际提交前共用账号节流，等待窗口、读取消息和生成 LLM 回复不占用账号节流事务。主流程、聊天、通知页面按用途绑定，主流程选页只复用 main 页面，已绑定页面关闭后停止该操作。
- 独立网页私信测试 `npm run dm:web-test -- <发送账号数字ID> <接收方数字ID> --send-test [接收方用户名]`。测试打开通知、聊天和主流程三个标签页，验证指定接收方回关后发送一条欢迎，再对该接收方的回信发送一条回复。传入用户名时从主页只读核对关注关系，否则使用本地已确认的关注记录。请使用同意接受测试的账号，等终端显示 WebSocket 已连接及主流程页已绑定后触发回关。测试成功、超时或按 Ctrl+C 时清理窗口。
- `scripts/loop/`：单轮任务、队列和恢复。
- `scripts/replies/`：回复导出和筛选。

### 运行控制台

打开本地服务的 `/console`（默认 `http://127.0.0.1:3000/console`），也可从授权/Cookie 页面点击「运行控制台」。页面每 5 秒刷新，支持搜索账号和按状态筛选。每个账号都可展开查看：

- 当前采集、筛选、关注、镜像、事件监听与限流调度进程，以及等待、失败或中断状态。
- 已确认关注、待对方批准、排队人数和已观测互关人数；待批准不计入已关注。
- 最近 80 个阶段的开始时间、结果与耗时：同一进程里连续的细步骤会合并为「预处理」「帖子扫描并关注」「扫描粉丝」「执行关注队列」等粗粒度阶段，耗时按已记录步骤累计；纯等待和长驻监听不占表格行。执行日志每页 100 条，可查看更早日志。
- 粉丝断点位置、下一批抓取时间和最早关注时间。

“互关”展示本地已观测互关：存在对方关注事件且本地已确认关注对方。它不区分谁先关注，不补齐历史事件，也不检测取关；回关监听只记录事件并发送私信，不会自动关注对方。统计来自本地累计记录，不等同于 X 主页实时总数。

进程记录保存在 `.data/runtime.sqlite`，按账号隔离。升级后需重启 `npm start` 以及运行中的账号任务，新的步骤和日志才会写入；旧任务只回显已有阶段，不推算缺失耗时。控制台只读展示，不启动或停止任务。进程退出或心跳过期时标记中断，未知结束时间显示为未知。


### 运行设置

API 密钥、OAuth 回调和 LLM 连接信息放在 `.env`；其余原环境运行参数放在 `config.toml` 的 `[runtime]` 节。首次安装可复制 `config.example.toml` 为 `config.toml`，缺省字段使用内置默认值。控制台右上角“设置”支持编辑、范围校验与保存；保存后重启服务和账号任务生效。显式进程环境变量（例如测试端口、子进程 Cookie 路径）优先于 TOML，命令行参数继续用于单次任务覆盖。端口变更时还需同步 OAuth 回调地址。

控制台每 5 秒读取一次状态，隐藏时暂停、重新显示时刷新；不显示时钟。账号左侧灰色代表未执行，绿色代表运行中，红色代表已有失败、中断或待人工核实记录（包括检测到的验证/封禁错误），错误优先显示。颜色来自本地任务记录，不会额外轮询 X 账号来判断是否封禁。

帖子回复用户和粉丝的采集、筛选由 loop 执行；合格候选进入关注 Outbox，由独立子进程发起关注。Outbox 不负责采集、筛选或发送帖子回复。长时 flow 启动 Outbox；仅运行网页服务不会消费队列。


### 从控制台启动长 loop

打开 `/console`，展开账号，点击“启动长 loop”。目标博主可留空，由现有流程选择或复用；确认后在后台执行与 `npm run loop -- <账号ID> --yes` 相同的持续流程。单账号和批量启动时，「复制目标博主的资料到当前账号」默认关闭，每次启动可单独勾选。页面关闭后任务继续运行，进度和日志在账号详情中查看；完整输出保存在 `.data/console-loops/<账号ID>.log`。已检测到运行任务的账号不能重复启动。更新代码后需重启本地服务以加载新接口。

“全部账号”旁的“启动所有账号”会启动所有有效、已授权且未运行的账号，不受页面筛选影响；各账号分别选择或复用目标博主。批量接口为 `POST /api/console/start-all`，请求体 `{"confirm":true}`，需要与单账号接口相同的本机请求头。返回逐账号的启动、跳过或失败结果，单个账号失败不会中断其余账号。

### 删除失效账号

启用 `X_API_ENABLED` 时，浏览器任务启动前通过 X API 自查账号；关闭时读取本地状态并在页面核验登录身份。X API 明确报告当前授权账号被封禁时，服务会保存失效状态，后续启动跳过该账号。在控制台筛选“已失效”，展开账号并确认“删除失效账号”。本机接口为 `DELETE /api/console/<账号数字ID>`，需 `X-Local-Request: 1`。服务先停止该账号的长 loop，再通过比特浏览器 API 关闭并删除实际归属该账号的窗口，最后删除账号记录。API 确认窗口已不存在时可继续清理本地记录。其他清理失败会保留账号以供重试。空位在后续启动需要时自动补建。

### 停止账号任务

控制台展开账号后点击「停止运行」，或向 `POST /api/console/<账号数字ID>/stop` 发请求，携带 `Origin: http://127.0.0.1:3000`（与实际端口一致）和 `X-Local-Request: 1`。接口停止该账号的长 loop 及其子进程，保留队列、断点和日志；重复停止无运行任务的账号也会成功返回。服务重启后可根据本地运行记录定位原有 flow。接口不关闭整个 Web 服务。

初始采集 loop 失败时，主流程现在会停止后台监听和队列工作进程，以失败状态退出，不再进入长期等待。停止无法撤销已发送的外部请求，重新启动前应核实结果未确认的任务。
