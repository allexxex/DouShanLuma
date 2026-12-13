# 多人私聊常驻运行与验收

## 慢速窗口中的收发

0.4.12 的桌面操作保留 25 秒应答时限。等待结果时遇到 20 秒连接空闲，已有请求仍可在原连接上取得结果，服务不会把过期的桌面状态当成在线。真正的断线与操作超时仍进入待核实。重新核对依赖持久记录，不能再次点击。使用以下命令对本地管道验证发送、核对、单纯空闲和完全无响应的情况。

```powershell
$prior = $env:DSL_REAL_PIPE_CLOCK
try {
    $env:DSL_REAL_PIPE_CLOCK = '1'
    node --import tsx --test tests/integration/pipe-idle.test.ts
} finally {
    $env:DSL_REAL_PIPE_CLOCK = $prior
}
```

配置式 UIA 在新回执核实后合并 350 毫秒内的变化通知。来自同一批的连续回复最多推迟轮询至上次完整扫描后 8 秒。可见会话驱动在一次切换已出现旧画面时，下一次可从刚刚核实的离开会话中提取前两行标记，提前跳过仍然滞后的第一帧。它只保留上一次切换是否滞后的标记。任何局部读取都不允许输入、点击、收信或修改游标，第六次必须完整读取。

从 0.4.11 开始，模拟窗口按每次选择会话后的采样次序分别计数。报告中的 `msaa.skipsByFrame` 固定为五个整数，之和必须等于 `msaa.staleSkips`，每个值都不能超过切换次数。检查正文延迟时最多跳过前五帧，检查四帧旧标题时第五项必须为零。两项扩展检查都应覆盖第一帧仍属于旧会话的情况。超过第五帧仍请求局部跳过会直接使测试失败。

使用已解压的运行包和本页的 .NET 环境，在隐藏的 Windows 测试窗口里复现迟到的回执。

```powershell
node tests/windows-e2e/desktop-server.mjs --slow-receipts
```

三位模拟联系人发同一句话。第一位在 20 秒后、25 秒内取回原连接上的成功结果。第二位在超时后先记为待核实，随后只读取历史恢复回执。第三位仍能正常收发。测试要求三条来信、三次点击、三份不同回执，重启后编号不变，新增点击为零。第二条不能补发成功操作结果。默认报告为 `artifacts/tests/desktop-slow-receipts.json`。

双人原生窗口每轮固定四条。测试沿用原来的轮询，在 `slowestBatch` 记录最慢一轮中首次观察到第 1 至第 4 条入站、OneBot 事件、任务、已发送记录和操作结果的时间。如果中途失败，已观察到的部分保存在 `interruptedBatch`。这些时间是从注入模拟来信开始的毫秒数，只能说明首次看到该进度的时刻。它们不包含正文和个人编号，也不会延长 55 秒时限。可用 `node --test tests/windows-e2e/native-observations.test.mjs` 验证统计逻辑。

## 托盘退出时正在回复

0.4.10 在桌面回执写入数据库后立即通知等待这个任务的 OneBot 操作。托盘主动退出时，先停止调度新任务和接收新的机器人操作，再为当前发送及结果写入留出 1.8 秒。先前的桌面请求无法取消时，不会为了退出再点一次发送。子进程无响应时仍由托盘执行原有的恢复机制。

服务只在原 WebSocket 连接的写入成功回调中解除对应任务的等待。这个回调说明本机完成写入，不能证明对端的业务逻辑已经处理。断线、崩溃和超时保留原有的分联系人保护。HTTP 客户端请按来源消息编号和任务编号查回执。

```powershell
node tests/windows-e2e/desktop-server.mjs --exit-race
node --test tests/windows-e2e/exit-probes.test.mjs
```

按本页说明先指定已解压的运行包和 .NET 环境。退出测试在隐藏的 Windows 窗口里让三个模拟联系人发送相同内容。第一条点出后，等待托盘退出信号再交回回执。第二条在界面点击后，等服务退出再中断桌面进程，不让桌面账本先写入成功。重新打开后核对来源、出站编号、尝试次数、点击和输入。第三人必须继续正常收发。脚本还检查迟到的本机设置请求和一个没有传完的请求体。

`Test-Preview.ps1 -WithAstrBot` 会另外启动本机模型。普通重启用相同监护进程正常退出，记录每次退出码和耗时，测试端不等待 WebSocket。专门的异常断线场景保留中断，核实其他人仍能获得回复。

### 三人排队时退出

[三组对照](evidence/20261213-queue-v0410.json)均使用真实的 190 秒恢复计时。先让一个任务到达点击位置，再为另外两人排队。退出前只允许第一个任务获得回执。冷启动后先隐藏第二人，让第三人的原任务先完成。第二人恢复后，继续核对同样内容的六条新消息。两人恢复期间必须保留四条来信，另一人能继续收发。最后重启一次，确认所有消息、原任务编号和回复顺序不变，没有多一次输入或点击。

在本页指定运行包和验证程序后，以下命令依次轮换第一位发信人。整个过程约 10 至 12 分钟，只连接本机隔离的 WebSocket。

```powershell
$priorLead = $env:DSL_QUEUE_LEAD
$priorReport = $env:DSL_TEST_REPORT
try {
    foreach ($lead in 1, 2, 3) {
        $env:DSL_QUEUE_LEAD = "$lead"
        $env:DSL_TEST_REPORT = Join-Path (Get-Location) "artifacts/tests/exit-queue-$lead-$([guid]::NewGuid().ToString('N')).json"
        node tests/windows-e2e/desktop-server.mjs --exit-queue
        if ($LASTEXITCODE) { throw "第 $lead 组队列恢复失败" }
    }
} finally {
    $env:DSL_QUEUE_LEAD = $priorLead
    $env:DSL_TEST_REPORT = $priorReport
}
```

## 0.4.9 多人切换和连续回复

服务端发现队列已经清空后，第一批同时到达的回复可以先处理当前打开的会话。只有一个已选中且就绪的私聊、所有可处理队首都在最近 1 秒内创建、没有重试记录时才会调整顺序。接下来按上次处理时间轮转，直到整个队列再次空闲。服务进程刚重启时沿用已保存的轮转顺序。每条回复仍要核对原始来信、权限、频率和目标窗口。

桌面端只在同一次操作内复用已读画面。选中会话、取得输入焦点、键入、核对草稿和确认点击结果都保留独立的检查。标题先变、正文仍是之前的私聊时，如果 4.8 秒内连 6 次检查都没有完成，最多允许在切换后的 6.25 秒内发起第六次读取。下一次复查只保留到首次切换后的 7.25 秒。等待不会替代身份和历史核对。确认回执后，如果紧接着还有回复，下一轮扫描最多推迟 350 毫秒，且不得因此晚于上轮扫描后的第 8 秒。已经开始的单次 Windows 调用可能更久。

只有完整读取已经认出上个联系人的旧正文时，才会临时记下会话区域的层级和两行文字的摘要。接下来的 3.5 秒内，最多有 4 次检查可以仅因两行仍一致而继续等待。路径找不到、字段缺失或内容改变时会重新完整读取。即使两人说了相同的话，也只可能多等几次。快速检查不能更新收信位置、判定身份、触发输入或确认发送。

多人的回复挤在一起时，收到真正的来信提示仍会触发检查。可能推迟的是没有新提示时的主动回看。单次回复耗时达到 1.5 秒后，同一人的连续回复最多可以优先 30 秒。期间处理了第二个人的回复，整个批次可增加一次 10 秒，后面再来人也不续期。回复间隔达到一秒就提前结束等待。若同一人再次发来完全相同的内容，且侧栏、未读数和顺序都没有变化，收信可能等到主动回看。可参考[相同内容的对照测试](evidence/20261213-turn-study.json)。

加 `-ExtendedSwitches` 可以补测三组连续收发。前两组每组 12 轮，每轮 6 位模拟联系人，第 6 轮后重启。第一组使用隐藏的 Windows 窗口，每次切换时连续 5 帧旧正文，每帧延迟 550 毫秒。读取全部消息后还会人为切走。第二组使用模拟窗口，旧正文每帧延迟 180 毫秒，整个收发过程不手动换人。两组都要在每轮提交后 45 秒内收齐所有回执，同时核对输入、点击、回执、数据库、重复来信和残留草稿。原生控件测试另计等待旧正文的次数（`msaa.staleSkips`），不算作完整读取。每次切换总共最多允许 4 次。

第三组让 6 人同时发送测试码。每次切换连续保留旧标题 4 帧，每帧延迟 360 毫秒，共 4 轮，第 2 轮后重启。只有刚离开的会话已完成核对且标题仍一致，才可额外等待标题换过来。每轮最多等 35 秒收齐 6 条入站，再用最多 35 秒核对本轮所有回执。点击次数、实际键入、数据库结果和有效的测试码都必须是 24 次。

```powershell
.\scripts\Test-Preview.ps1 -VisibleOnly -ExtendedSwitches
node scripts/switch-probes.mjs artifacts/tests/visible-only visible-validation.json
node tests/windows-e2e/verify-switch-probes.mjs artifacts/tests/visible-only
```

单独复现可使用下列命令。先按下方说明将 `DSL_PACKAGE` 指向解压后的运行包，并构建匹配版本的模拟驱动。测试只访问模拟账号。单独复现生成的临时报告不会自动计入正式验收。

```powershell
node tests/windows-e2e/desktop-endurance.mjs --msaa --slow-title 360 --rounds 4 --restart 2
node tests/windows-e2e/desktop-endurance.mjs --msaa --slow-pane 550 --rounds 12 --restart 6
node tests/windows-e2e/desktop-endurance.mjs --keep-pane --slow-pane 180 --rounds 12 --restart 6
```

### 侧栏暂时无法确认

在同一个隐藏窗口中保留六行昵称和预览，让侧栏缺少一个必要的分组，重现 `sidebar_unconfirmed`。每轮让六人分别发来一条相同文字，再在侧栏异常时各发一次原文。奇数轮用本机 HTTP 接口，偶数轮用 OneBot。以下命令需要设置 `DSL_PACKAGE`，并事先构建当前的模拟驱动。

```powershell
node tests/windows-e2e/desktop-endurance.mjs --msaa --sidebar-gap --rounds 12 --restart 4 --tag sample-sidebar
```

每四轮包含两种界面。前两轮聊天区域为空，六人的首条回复都应排队。后两轮保留已确认的当前聊天，允许这个人继续收发。其他五人的回复必须等待。第二批同文来信发出后，侧栏继续保持异常至少 15 秒，逐秒检查，未核实的联系人不能发生输入、点击或切换。恢复后逐条比对原任务、新来信、出站编号和目标会话。首批回复从提交开始计时，包含等待恢复的时间，HTTP 和 OneBot 分别使用 60 和 45 秒限时。

### HTTP 重启后重复请求

在测试驱动构建完成且 `DSL_PACKAGE` 指向已校验的运行包后，执行以下独立测试。每轮让 6 位模拟发信人给同一桌面账号发相同的正文。其中一人连发 3 条，本轮共 8 条，让该联系人的侧栏选择先失败一次。确认桌面实际遇到选择失败后才恢复该行。逐条按来信编号提交 HTTP 回复，保留原有的 60 秒回执期限。

```powershell
node tests/windows-e2e/desktop-endurance.mjs --msaa --repeat-http --rounds 12 --restart 4 --tag sample-http
```

第 4、8 和最后一轮后，重启桌面进程及服务端。再次提交前一批已经完成的 8 条原请求，原任务编号、来信编号、出站编号和接收人应全部一致。重启后的输入、点击和新入站数量都要为零。核对 `replayedAfterRestart`、`forcedRejections`、`verifiedStorage` 和 `httpTimings`，此测试不计入六项基础长测。

### 一人连续发信与其他人插入

按下文准备好测试驱动并设置 `DSL_PACKAGE`，在独立测试目录运行。此项和静默复测使用同一组隐藏的 Windows 原生模拟会话，单独统计，不加入六组长测。

```powershell
node tests/windows-e2e/desktop-endurance.mjs --backlog --msaa --rounds 30 --restart 0 --tag sample-backlog
node tests/windows-e2e/desktop-endurance.mjs --busy-quiet --msaa --rounds 4 --restart 2 --tag sample-quiet
```

`--backlog` 每轮先为同一个人提交 12 条回复，再为其余 5 人各提交一条。每连续 5 轮换一人先发，6 人各完成一次下面的所有场景。按回执顺序核对是否有人长时间排不上，按入站编号检查每位发信人自己的回复顺序。

| 场景 | 验证内容 |
| --- | --- |
| 同时排队 | 17 条来信已入库，窗口最小化时按前述顺序提交，全部排队后一起恢复 |
| 恢复窗口 | 前 12 条在排队时另 5 人发来消息，窗口可以读取但无法取得输入焦点，再次最小化后追加 5 条请求 |
| 中途重启 | 队列已有 17 条任务时直接重启，收齐后重提全部请求，核实原任务编号 |
| 暂时隐藏发信最多的人 | 其他 5 位收到回复后才恢复该行 |
| 暂时隐藏只发一条的人 | 等其余 4 人都收到回复、连续发信的人收到至少两条回复后才恢复该行 |

`--busy-quiet` 模拟两个有来信提示的会话和另外 4 个没有任何提示的会话。4 人各发一条与当前预览完全相同的文字。桌面先保持忙碌，其间另两人发来 24 条和 4 条带提示的文字。最后等 60 秒让模拟桌面空闲，分别观察持续空闲和每次补收回复后重新等待 60 秒的情况。计时使用实际经过时间，空闲状态由测试控制。不能据此推断某台电脑会如何处理模拟输入的时间戳。

## 0.4.8 AstrBot 重启恢复

`Test-Preview.ps1 -WithAstrBot` 除原有场景外，还要让本地模型返回 15 个可区分的答复。其中一个会话在等待动作结果时失去连接。恢复期里，其他两位发信人继续收到回复。测试保持同一 AstrBot 进程，等真实 180 秒超时过去再检查结果，通常需额外约 4 分钟。运行时不用修改真实服务设置。

`GET /api/reliability` 中的 `botRecovery` 返回处于恢复期的会话数 `contacts`、已保留的新来信数 `queued` 和最早可继续推送的时刻 `nextAt`（Unix 毫秒）。没有等待时前两项为 0，时刻为 `null`。它不包含联系人姓名或正文。单个 WebSocket 事件或回复动作的最长保留时间为 190 秒。新事件的 120 秒授权从推送时起单独计算。无须手动重启或补发旧消息。

```powershell
.\scripts\Verify-BotRecovery.ps1
.\tests\windows-e2e\Verify-BotRecovery.Tests.ps1
```

仅做可见会话专项检查时，两条命令都需指定 `-Report artifacts/tests/visible-only/current-packaged-bot-recovery.json`。详见[旧版失败与新版恢复对照](evidence/20261213-astrbot-recovery-v048.json)。

## 连续运行本机 AstrBot

使用三个模拟联系人、隐藏的 Windows 窗口、同一个本机 AstrBot 进程和本机模型。每轮三人各发一条，部分轮次每人再追发一条。定期隐藏一行、最小化或从空白首页重启。看不到某个人时先核对其余两位的回复。恢复时检查输入次数、点击次数、聊天记录、任务和出站回执。模型的输入包含独立编号和会话标记，每条回执还要与那次模型输出一致。最后从第一条开始重新分页核对所有编号。

先按下方的隔离长测说明设置 `DSL_PACKAGE`、匹配版本的可见会话测试驱动、`DSL_ASTRBOT_PYTHON`、`DSL_LLAMA_SERVER` 和 `DSL_GGUF`。脚本只连接为测试启动的本机模型，使用压缩后的对话历史上限。请在独立的 PowerShell 窗口里执行，路径与现有报告分开。下例用 10 轮检查整条路径。

```powershell
$env:DSL_MODEL_SOAK_ROUNDS='10'
$env:DSL_MODEL_SOAK_SECONDS='0'
$env:DSL_MODEL_SOAK_INTERVAL='0'
$env:DSL_MODEL_SOAK_RESTART='4'
$env:DSL_TEST_REPORT=Join-Path (Get-Location) 'artifacts/tests/astrbot-sample-model.json'
node tests/windows-e2e/desktop-server.mjs --visible-astrbot --model-soak
.\scripts\Verify-ModelSoak.ps1 -Report $env:DSL_TEST_REPORT
.\tests\windows-e2e\Verify-ModelSoak.Tests.ps1 -Report $env:DSL_TEST_REPORT
```

0.4.10 的模型长测会在每个重启点和最后一次退出时核对 Windows 子进程的退出码。每次服务退出后重新只读统计数据库中全部已确认的出站消息，并要求没有遗留的 WebSocket 操作结果。报告的 `exitReceiptReads` 是这些重复核对的记录总数，不能当成新增发送数量。

本机 WSS 证书仅用于这次隔离测试，信任范围限定在临时进程，系统证书库保持原样。短测签发 1 小时的证书，长测最长 24 小时并预留 1 小时给启动和末次重连。运行 `& $env:DSL_ASTRBOT_PYTHON -B tests/integration/check_local_tls.py` 可独立检查两种有效期、回环地址和反复握手。带 `-WithAstrBot` 的打包验证也会先执行这项检查。长测启动时还会校验临时颁发机构和监听端证书都能覆盖未来 24 小时。

按时间运行时，改为 `ROUNDS=0`、`SECONDS=14400`、`INTERVAL=80`、`RESTART=22`，各变量均保留 `DSL_MODEL_SOAK_` 前缀。用 `-MinimumSeconds 14400` 复核时长。运行中的进度文件以 `.progress.json` 结尾。完成后的正式结果命名为 `astrbot-<Tag>-model.json`。给 `Verify-Endurance.ps1` 和 `Pack-Migration.ps1` 加 `-WithModel` 时，使用与桌面长测相同的报告前缀。模型数据在离线报告中独立展示，不计入六组桌面回复总数。

### 运行途中核对进度

有一整批模型回执后，`-WithModel -AllowRunning` 会读取同名的进度文件。进度页把模型回复、六组桌面计数和真人验证分开。没有启动、还在等待首批、已经完成分别处理。只有结束后核对过历史的模型报告才能进入验收包。

下面使用前缀 `sample` 与 `sample-uia`。请换成正在运行的测试前缀。每次生成用一个新文件名，打开同名 HTML 即可查看。只有隔离测试时使用 `--synthetic-only`。

```powershell
$name = "artifacts/tests/progress-$(Get-Date -Format yyyyMMdd-HHmmss).json"
.\scripts\Verify-Endurance.ps1 -Tag sample -WithMsaa -WithNative -NativeTag sample-uia -WithModel -AllowRunning | Set-Content -LiteralPath $name -Encoding utf8
node scripts/run-report.mjs --input $name --preview --synthetic-only
.\tests\windows-e2e\Verify-ModelProgress.Tests.ps1 -Report artifacts/tests/astrbot-sample-model.json.progress.json
```

最后一条命令只复制一个时点的进度，验证未完成的结果不会被当作正式回执。它涵盖尚无数据、首批等待、错版、重复点击和待核实等情况。

## 0.4.7 原生控件慢加载

`Test-Preview.ps1` 会分别测试普通模拟窗口和通过 Windows MSAA 读取的隐藏模拟窗口。后一组在每次切换后连续保留 5 帧旧正文，每帧另延迟 550 毫秒。两轮、每轮 6 人，所有入站、发送、点击和回执均须一一对应。每轮从最后一个 OneBot 操作提交至最后一条回执到达必须少于 45 秒。单独复测可使用 `node tests/windows-e2e/desktop-endurance.mjs --msaa --slow-pane 550 --rounds 6 --restart 0`。设置 `DSL_PACKAGE` 指向解压后的 Windows 目录才能验证发行组件。

0.4.7 和 0.4.8 在标题已切换、正文仍属于旧会话时，允许继续在当前会话核对。慢速路径在 4.8 秒或 8 次采样后不再增加检查次数，常规等待仍有 2.5 秒。对单次慢调用超时的情况，下一轮轮询最多沿用从首次切换开始 5.8 秒的保留期。不会因为等过一段时间就允许输入。身份、历史、编辑器和发送前检查照常执行。

这两个版本在单次回复耗时至少 1.5 秒时，优先处理紧随其后的回复。连续回复期间的保护从该次操作开始算，最多 30 秒。空闲一秒后即可复查。新来信提示、侧栏顺序变化和已记录的必查任务不经这层等待。[失败对照](evidence/20261213-msaa-slow-baselines.json) 保留了旧版和第一轮修改未能及时返回全部回执的记录。

## 不含正式托盘采样的报告

同版正式服务未在本机运行时，使用 `Verify-Endurance.ps1` 并省略 `-WithLocalHealth`。验证器回归及含长测的迁移包使用 `-SyntheticOnly`，离线网页额外加 `--synthetic-only`。报告单列「真人收发待验证」，不会拼入其他版本的在线状态。六组隔离长测仍需逐项完成。

## 0.4.6 慢加载复测

切换后标题先更新，正文仍显示前一位联系人时，不允许输入或点击。若确认是上一会话的正文，驱动可在原有切换期限内多检查几次。正文在之后的轮询里才核对成功时，先给原回复一次机会，最多保留 2.5 秒。切到另一位、修改绑定或保留时间结束都会释放这次优先权。已确认发送后，普通复查会稍晚执行，新提示照常记录。

`Test-Preview.ps1` 包含两轮六人复测。每次切换后，模拟窗口连续五次返回上一人的正文，每次延迟 220 毫秒。每轮将六个 OneBot 回复交给服务，沿用 45 秒的回执检查时限。两轮必须有 12 条入站、12 个不同出站编号、12 批输入、12 次点击，收件人和正文逐条核对，数据完整且无残留草稿。报告 `current-packaged-delayed.json` 中的 `maxActionWaitMs` 从这一批操作提交完毕开始计时，不能当成真人端到端延迟。

单独复现需要先构建 `visible-driver` 并将 `DSL_PACKAGE` 指向解压后的 Windows 运行包。执行 `node tests/windows-e2e/desktop-endurance.mjs --slow-pane 220 --rounds 2 --restart 0`。可另加 `--msaa` 让 Windows 通过辅助功能接口读取隐藏的模拟窗口。这类复测单独计数，不与普通长测相加。

## 0.4.5 读数说明

六人测试会在同一会话内交替提供普通结构和多一层分组的结构。每轮均单独统计两种消息树的采样次数。`dualLayoutRounds` 必须等于 `completed`，`historyFrames.flat` 和 `historyFrames.wrapped` 都必须至少达到完成轮数。计数描述模拟窗口的采样，不能换算成真实收发量。

测试前请保持主机处于唤醒状态。关闭显示器不等同于让主机睡眠。不同显卡和显示器在断开后可能改变桌面布局，请以会话实际可读状态为准。锁屏后没有可用的交互桌面时，服务会暂停桌面操作。本程序不更改 Windows 的锁屏和电源设置。

长测中应同时查看服务心跳和 `mode`。进程可达不代表聊天可操作。每个收件人的具体状态可在 `/test` 或 `GET /api/test` 查看。测试统计独立计算已确认回复、输入批次、点击和入站去重，运行时间为各场景实际经过时间。不同版本或并行测试不能合并为更长的连续运行。

本机使用一个 Windows 登录号，多个发信人共享一个抖音聊天窗口。服务按会话保存收信位置和待处理任务。每位联系人只能绑定一个已核对的文字私聊。一个会话暂时不可用时，其他已确认会话可以继续收发。

在中断组完成且存在同版的本机采样后，可运行 `./tests/windows-e2e/Verify-Endurance.Tests.ps1 -Tag sample`，把 sample 换成自己的批次名。测试只改动临时副本，核对错误版本、缺失消息结构、重复点击、计数不符、采样时间缺失等情况是否被拒绝，并确认只提供两份正确报告时仍显示未完成。

## 运行前检查

1. 登录官方 1.1.36.0，保持 Windows 在已解锁的交互桌面。展开聊天窗口，关闭名片和搜索页，让目标行在左侧可见。不要使用含相同标题的两个会话。
2. 在「会话管理」逐人启用收信、后台切回和允许回复。核对联系人名单规则。在「连接诊断」查看已就绪和可回复人数。
3. 不希望窗口自己出现时保留自动展开关闭。最小化期间，服务只尝试读已经确认的当前聊天。要在最小化后自行恢复切换和发送，须允许自动展开，窗口可能出现在前台。系统锁屏、退出登录或客户端要求重新认证时需要人工恢复。
4. 两人以上开启后台切回后，桌面空闲复查默认生效。它会改变当前选中的会话。通常优先处理新提示和切走前尚待复查的会话。0.4.12 起，连续处理六次提示后，若有已到期的静默复查且桌面仍空闲，可让一位等候最久的联系人先检查一次。已识别的其他来信会保留。桌面至少空闲 60 秒、距上次核对至少 90 秒，两次静默复查至少相隔 4 秒。用户持续操作、侧栏目标不可见时不保证及时补收。
5. 打开 [收发测试](http://127.0.0.1:17631/test)，选两位或更多已授权的发信人，各生成两轮测试码。先切到别的会话，再按甲、乙、乙、甲的顺序原样发送各自的码。观察是否逐条切回、匹配来源并各确认一次。停止托盘再用相同数据目录启动，核对旧码没有新增出站。重新生成新码验证仍能回复。请勿重复使用过期测试码。
6. 测试码只验证本机收发。普通聊天自动回复另需启用 OneBot、配置目标机器人和名单，并检查「连接诊断」的事件与动作通道。使用自己的 HTTP 程序时请按 [本机接口](WINDOWS-SERVER.md) 保存收件游标并用消息 ID 回复。

## 如何判断服务是否健康

使用 [运行状态接口](http://127.0.0.1:17631/api/reliability) 或「连接诊断 → 桌面收发状态」。接口只返回统计与原因码。日期字段为 Unix 毫秒，持续时间字段为毫秒，进程工作集单位为 MiB。

| 字段 | 如何判断 |
| --- | --- |
| `mode` | `ready` 表示桌面可收发，`partial` 表示部分会话受限，`receive_only` 为只收信，`passive` 仅能读已打开的聊天，`blocked` 暂停操作，`offline` 表示没有有效桌面心跳。 |
| `enabled`、`ready`、`writable` | 分别为启用、可投递、允许回复的会话数。名单规则也会影响最后一项。外部机器人连接另查 `/api/health`。 |
| `heartbeatAgeMs`、`startedAt`、`changedAt` | 分别为最近一次桌面通信距今时长、本机服务启动时间、上次整体可用状态变化时间。空心跳表示未取得有效值。 |
| `pending`、`working`、`unknown`、`oldestAgeMs` | 依次为在排队、执行中、回执未知和最早未完成任务已等待的时长。未知回执不应手动补发。 |
| `lastReceivedAt`、`lastConfirmedAt` | 数据库里最近的收信和确认出站时间。确认以本机客户端的可见回执为准，不能证明对方已读。 |
| `workerRestarts`、`coreRestarts` | 本次托盘启动后，桌面进程和本机服务分别被重新启动的次数。两者独立计数。 |
| `workerMemoryMB`、`serviceMemoryMB` | 桌面进程及 Core 的当前内存工作集。结合持续时间看趋势，单次峰值不足以判断泄漏。 |

托盘检测到自己的子进程退出，或其约 45 秒没有实际处理进度，会单独拉起对应进程。已点击且结果不明确的任务进入只读复核。同一联系人的后续任务等待原任务得到结论。核对历史失败会保留原位置，按 [故障排查](TROUBLESHOOTING.md) 处理。切勿删除数据库、凭空生成消息 ID 或通过重复发送来确认结果。

## 从空白首页恢复

桌面客户端重启后，侧栏和聊天内容可能晚于服务启动。已绑定的联系人暂时不可见时，服务保留收信位置，其他可核对的联系人继续处理。有同名候选时暂停相应操作。侧栏恢复唯一匹配且能接续历史后，才允许处理该会话。若列表未提供任何提示，或聊天历史已经无法接续，不能凭昵称、正文或经过的时间推断新消息。

运行包回归包含独立的三人恢复测试 `node tests/windows-e2e/desktop-server.mjs --reentry`。先构建可见会话测试程序，再将 `DSL_PACKAGE` 指向解压后的运行包根目录。测试在临时目录保留模拟会话历史，连续 5 次以没有已选会话且目标行不可见的方式启动，依次检查部分恢复、同名冲突解除、三人相同正文和并发提交。测试不访问日常账号。

## 离线验收页

完整的开发迁移包中可以直接打开 `artifacts/tests/endurance-validation.html`。页面将隔离回复与真实桌面只读采样分开。每轮耗时包含多条输入和故障注入，不代表普通私聊的单条响应延迟。切换次数是各测试程序记录的操作统计，不能直接与消息数比较。

如需在源码目录生成，先用下方的核验命令带上 `-WithMsaa -WithNative -WithLocalHealth`，把输出以 UTF-8 保存为与原始报告同目录的新 JSON 文件，再运行 `node scripts/run-report.mjs --input 文件路径`。默认要求全部完成并逐一核对 7 份记录的 SHA-256。未完成时可用 `-AllowRunning` 生成快照，渲染时必须另加 `--preview`。快照不能替代最终验收。渲染器只创建同名 HTML，不覆盖已有文件。

如已有同版的模型联调与打包验收报告，可额外使用 `--release`，把接入与恢复检查列到离线页。正式页从同目录 `migration-validation.json` 核对运行包版本和独立报告的散列。预览页加 `--preview --release` 时，只读同目录下 `visible-only/visible-validation.json` 对应的专项结果。24 人容量、三人空白首页和三人本地模型的回复数均不计入长测总量。

## 复现隔离长测

按 [构建说明](INSTALL.md) 准备源码环境，先执行 `pnpm build` 和以下 PowerShell 命令。使用 `--tag` 时每次指定新名称，省略则以当前毫秒时间命名。测试程序仅对临时目录中的模拟联系人发信，不接触正式配置。

```powershell
dotnet build tests/windows-e2e/visible-driver/DouShanLuma.VisibleTests.csproj -c Release
dotnet run --project tests/windows-e2e/visible-driver/DouShanLuma.VisibleTests.csproj -c Release --no-build -- --watchdog-test
node --import tsx tests/windows-e2e/queue-scale.ts
node tests/windows-e2e/desktop-endurance.mjs --rounds 12 --restart 6
node tests/windows-e2e/desktop-endurance.mjs --overlap --rounds 6 --restart 3
node tests/windows-e2e/desktop-endurance.mjs --crash --rounds 4 --restart 0
```

需要验证解压出的运行包时，先把 `$env:DSL_PACKAGE` 指向包含 `DouShanLuma.Agent.dll` 的目录。测试会在临时目录加载包内 Agent 程序集、Core 和 Node。示例用同一前缀区分一组报告，每次复测请更换前缀。各场景可分别运行。默认类型轮流验证 OneBot、HTTP 和测试码，`--restart 0` 保持同一对进程运行。正数表示每若干轮重启，还会在丢回执场景额外重启。`--overlap` 每轮在旧动作未完成时继续产生新来信。`--crash` 会刻意中断隔离进程。

```powershell
node tests/windows-e2e/desktop-endurance.mjs --seconds 43200 --interval 16 --restart 0 --tag sample-continuous
node tests/windows-e2e/desktop-endurance.mjs --overlap --seconds 7200 --interval 15 --restart 30 --tag sample-overlap
node tests/windows-e2e/desktop-endurance.mjs --crash --rounds 24 --restart 4 --tag sample-cuts
node tests/windows-e2e/desktop-endurance.mjs --quiet --seconds 10800 --restart 10 --tag sample-quiet
```

0.4.3 的六人连续场景每 12 轮验证一次延迟的 HTTP 回复。收信后临时隐藏第六人，保留按原编号提交的答复，等其余五人全部确认后才恢复这一行。报告中的 `heldHttpReplies` 统计这些实际经过排队验证的任务。接入侧的延迟状态见[本机接口](WINDOWS-SERVER.md)。

`--quiet` 使用真实经过时间和模拟的桌面空闲标志。五位后台联系人分别发与自己上一条预览相同的文字，不改变角标、时间和侧栏顺序。首轮先把桌面保持为忙碌 96 秒，核对没有主动切换，再转为空闲，逐条核对补收和回复。

报告写入 `artifacts/tests/endurance-*.json`。验收要求 `result=pass`、`verifiedStorage=true`、`duplicateIncoming=0`，入站数、已确认出站数、输入次数、点击次数一致。每轮核对联系人、回复正文和顺序，并检查两个 SQLite 账本。使用真实的本机服务、消息协议、管道和桌面驱动，测试窗口模拟辅助功能对象、输入焦点及键盘。模拟通过不能替代多个获准真实账号的联合验证。

## Windows 原生辅助功能路径

`--msaa` 让六人场景经过 Windows 的 `oleacc` 接口。测试程序在单独的线程创建永不显示的窗口，按 1.1.36.0 的会话结构提供控件。驱动通过实际的 `VisibleDesktop.Capture` 遍历控件，读取标题、侧栏和编辑框，执行切换和发送按钮的默认动作。联系人、控件内容、焦点和键盘仍由测试程序模拟。测试没有连接真实账号。报告中的 `msaa.captures` 为完整读取次数，`msaa.objects` 是累计遍历的节点数量。

短回归检查三个联系人同时发来相同文字、重开数据库、逆序回复和重复提交。长测追加六个联系人的交替收发，覆盖三类接入方式。长测运行前需要设置 `$env:DSL_PACKAGE`。带 `--crash` 的故障注入与这项测试分开执行。

```powershell
dotnet run --project tests/windows-e2e/visible-driver/DouShanLuma.VisibleTests.csproj -c Release --no-build -- --msaa-window
node tests/windows-e2e/desktop-endurance.mjs --msaa --seconds 68400 --interval 55 --restart 0 --tag sample-msaa
```

## 运行包专项检查

如果双人 UIA 长测正在运行，可先执行 `./scripts/Test-Preview.ps1 -VisibleOnly`。它会在独立目录 `artifacts/tests/visible-only` 写入报告，使用 ZIP 中的驱动验证会话切换、HTTP、OneBot、测试页和托盘监护。此模式只检查独立探针能否启动，不遍历另一组测试正在改变的 UIA 控件。如果已配置 `DSL_ASTRBOT_PYTHON`、`DSL_LLAMA_SERVER`、`DSL_GGUF`，可同时传入 `-VisibleOnly -WithAstrBot`。此时本地模型接到隐藏的原生窗口，三位模拟联系人依次经历同时收信、重启、缺少一行、重新显示和再次重启。测试记录 `visibleAstrbot` 单独列出，完整的 `-WithAstrBot` 还会运行双人 UIA 模型场景。专项结果不替代完整迁移验收。

## 扩展测试

24 人模拟侧栏使用可调节的时钟和加高的虚拟窗口，测试行消失、切换失败、收信顺序和重启后不重复点击。双人测试使用 WinForms 和 UI Automation（UIA），直接运行 ZIP 中的托盘及受监护的子进程。该测试只使用模拟的甲乙会话，每轮四条消息，包含切换过程中到达的第四条以及相同正文。每个会话只展示最近 20 条，按原始消息 ID、目标会话、按钮点击数和数据库回执核对。每轮从注入到四条全部确认超过 18 秒会计入慢轮次，超过 55 秒会失败。0.4.9 的长测使用单调时钟，每轮必须在同一时限内取得 4 个发送成功状态和 4 个对应的 OneBot 结果。即使最后一次读取显示成功，超过时限仍判为失败。

双人测试将界面中的来信与回复编号、服务端的会话与消息编号、发送任务、OneBot 返回的出站编号逐条对应。每次托盘重启后，重新打开两个数据库，从首条开始比对所有历史任务、来源编号、收件人、回复内容和出站编号。全部结束时再完整核对一次。报告中 `checkedReceiptIds` 和 `finalReceiptReads` 应与确认数一致。`restartsVerified` 应等于托盘重启次数。`priorReceiptReads` 统计历次重启回读的记录数，会重复计算早期记录，不能算作新回复。

单独验证核对逻辑可运行 `node --test tests/windows-e2e/native-receipts.test.mjs`。在完整的进程中断报告和至少重启一次的双人长测都通过后，可用 `./tests/windows-e2e/Verify-Endurance.Tests.ps1 -Tag sample -NativeTag sample -SyntheticOnly`。两个参数分别对应六人分组和双人窗口的报告前缀。验证会在临时副本中删改历史回读计数、伪造点击次数或延长截止时间，并核对这些副本都被拒绝。

```powershell
dotnet run --project tests/windows-e2e/visible-driver/DouShanLuma.VisibleTests.csproj -c Release -- --capacity
dotnet build tests/windows-e2e/fixture/DslFixture.csproj -c Release
node tests/windows-e2e/run.mjs --native-soak --seconds 7200 --interval 45 --restart 40 --tag sample
```

运行原生测试前同样要设置 `$env:DSL_PACKAGE`。保持会话处于解锁状态，同一时间只运行一个原生测试窗口。不能与 `Test-Preview.ps1` 同时使用。双人长测窗口使用不激活样式，编辑器只接受程序设置值。报告记录激活次数和被忽略的输入事件总数，不保存键值。原生结果写入 `artifacts/tests/native-sample.json`。它复核 Windows 控件接口和托盘行为。官方客户端使用可见会话驱动，需分开看待。

### 重启时 OneBot 有没有收到结果

操作结果由 WebSocket 异步写出。数据库中的发送任务先进入「待核实」，机器人稍后才可能收到 `1502`。本机服务一进入待核实就退出，可能打断上一次操作结果的传递。两种情况要分别检查。都使用已构建的隔离测试窗口，运行前设置 `DSL_PACKAGE` 指向解压目录，设置 `DSL_FIXTURE_BACKGROUND=1` 和 `DSL_TRACE_UIA=1`。

```powershell
node tests/windows-e2e/run.mjs --newest-first
node tests/windows-e2e/run.mjs --newest-first --lose-unknown-result
```

第一条命令等到机器人确实收到一次待核实结果后重启。恢复同一条迟到的桌面回执后，两位模拟联系人再发与之前相同的文字。两条新回复要在 30 秒内确认，另查两条 OneBot 回执。完整的 `Test-Preview.ps1` 包含这一步。

第二条命令在第一次点击后主动断开本机测试连接，让机器人收不到待核实结果。重新启动桌面、服务和窗口，先核对另一位联系人的新回复，再观察发生断线的联系人。其后续消息应已入库，只在该联系人的恢复期内等待，时间按实际剩余时长计算。到期后单独检查新消息在 30 秒内确认。请勿在这个阶段主动重发。该独立用例耗时约 4 到 6 分钟。

## 正式服务只读采样

以下命令只访问本机状态和运行统计。示例每 15 秒采样一次，持续 12 小时。不会生成测试码或发消息。

```powershell
node tests/windows-e2e/watch-health.mjs --seconds 43200 --interval 15 --tag sample-live
```

`artifacts/tests/watch-*.json` 分别统计服务可访问次数、心跳样本、可收发状态、内存和采样缺口。窗口最小化导致的只读时段应单列，不能记作正常收发时长。机器休眠造成的未观测时间也会单独记录。没有真实来信的时段只能验证服务可达和当前窗口条件。

### 单一已授权会话的只读核对

有时需要先确认新版能否接续本机现有的消息编号。可使用 `tests/windows-e2e/watch-selected.mjs`。这个诊断工具仅适用于事先获准的一位联系人，且当前配置只能有这一位已启用的绑定。请保持聊天页打开。工具不会选择会话、打开编辑器、重启客户端或与机器人通信。每次核对在新进程里完成，直接比较两次可见历史和两份只读数据库里的编号。未确认侧栏、窗口最小化或选中了另一会话时，不会尝试代为切回。

将 `DSL_PACKAGE` 设置为已校验的解压目录，`DOTNET_ROOT` 指向测试使用的 .NET 10。把编译好的可见会话测试驱动目录复制到单独路径，再将运行包的 `DouShanLuma.Agent.dll` 复制到该路径。用 `DSL_E2E_BIN` 指向这份副本。仅在当前 PowerShell 会话内明确设置 `DSL_PRESENCE_ONLY=1`，并将 `DSL_VERIFY_TITLE` 和 `DSL_VERIFY_CONTACT` 分别设为授权的准确标题和绑定标识。未匹配时终止，不自动选择别的会话。请勿将配置文件和真实标识放入开发包。

```powershell
node tests/windows-e2e/watch-selected.mjs --tag sample --seconds 300 --interval 90
```

默认诊断把最小化记为不可用。如需在 0.4.12 中单独检查窗口最小化后能否核对已有编号，可在上面的命令末尾添加 `--include-minimized` 并换一个新的 `--tag`。只读检查继续要求选中的会话、标题、侧栏和历史对应。结果分别列出 `verifiedVisible` 与 `verifiedMinimized`。检查成功只说明当前控件能读且历史一致，不能据此判断后台新消息一定会出现，也不能授权自动展开或发送。

输出保存在 `artifacts/tests/selected-sample.json`。首次失败按原因计入 `firstIssues`。可重试时等待两秒再读一次，分别统计恢复与仍未就绪的次数。前台如果恰好发生变化，会单独计数。`finished` 仅表示观察时间已结束，应结合 `verified`、`unavailable` 和 `recovered` 阅读。采样间隔内可能出现短暂不可用。这项诊断不能证明已发送消息，不计入模拟长测，也不随开发包复制个人数据。

## 复核同一版的报告

```powershell
.\scripts\Verify-Endurance.ps1 -Tag sample -AllowRunning
.\scripts\Verify-Endurance.ps1 -Tag sample -WithLocalHealth
```

给第二条命令增加 `-WithMsaa` 可校验六人原生辅助功能长测。增加 `-WithNative` 可校验双人 UIA 长测。双人复测可指定不同前缀，例如 `-WithNative -NativeTag sample-uia`。保留所有未通过的历史文件，每次复测使用新名称。两个选项可一起启用。

第一条命令查看进度，仅汇总已完整通过的场景。第二条要求四份长测和一次本机采样全部结束。工具核对 ZIP 校验码、包内三个组件与各份长测的散列、实际时长、重启次数、收发和持久化计数。并行运行的时长不能相加。`verified` 表示证据匹配且隔离测试通过。本机采样按版本单独核对，`continuousReachability` 和 `continuouslyReady` 分别表示采样期间每次服务可达、每次桌面就绪且未出现计量缺口。实际可收发与否还要检查 `modes` 和已启用联系人的权限。
