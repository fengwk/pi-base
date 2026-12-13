# 后台任务重构与修复方案（评审稿）

**状态：已实施。0.2.0 发布检查和未验收项见 §14。** 原评审稿为 `1abee91`。§1–§11 保留原评审要求，§12 记录 `dae8fe0` 的验收结果。**中断语义已另行获批变更：以 §13 为准，替代 §1.1 D、§4–§5 中的中断即停止、§9.2 的中断停止文案和 T28 原停止要求。**评审对象为 pi-base `worktree/bg-jobs@968e209`，对照[技术方案](background-jobs-design.zh-CN.md)和原稿 `c0074d9`。宿主验证基线：Pi 1.9.1、Node 22.23.5、Linux。下文的“原 §”指原技术方案；源码行号按 `968e209` 和该版本 Pi 的 `dist` 计。

## 1. 先看结论

**保留 `shell`、`task`、`jobs` 的接口和现有架构。重构的目标是消除同一件事由两处各自判断的情况。**

- **runner 判断何时能自然汇报。** 子代理自己的工作停下、没有待处理输入、没有未结束的子 Job，才是逻辑 idle。结束一次模型回复或一次 Pi Run 都不够。
- **`task` 根据 Job 事实路由。** 同一子会话有正在工作的 Job 就 steer；已结束就 resume；正在停止就明确拒绝。模型只传 `session_id` 和新要求，不先查状态。
- **控制层决定谁先结束。** 超时、退出、失败和取消中最先被运行时确认的原因生效。终止原因已确定，不等于清理成功。
- **写入会话才算送达。** 可撤回的 steer 和不可撤回的完成回执使用不同的提交方式。两者都不能把“交出草稿”当成成功。
- **会话切换不等于进程退出。** 受管命令须停止；detach 进程继续运行，回到原会话仍可管理。

### 1.1 建议重点评审的选择

| 议题 | 推荐方案 | 取舍 |
|---|---|---|
| A. steer 的提交时机 | 保留“写入前可撤回”。普通 steer 在 Pi 完成当前步的边界处理后同步提交；切换类型或重新起 Run 时，在首次准备模型请求时提交 | 需一个只作用于子会话的薄适配器；不改 Pi 源码，不清空宿主队列。见 §4 |
| B. 停止无法确认 | 从发 TERM 起给 5 秒清理窗口，3 秒时升级 KILL。到期仍不能确认则明确报告清理失败，保留原终止原因 | 不无限挂起，也不谎报已停止；这是原 §15 第 7 条的异常分支，见 §3 |
| C. `jobs` 与工具策略 | `jobs` 严格跟随最终的 `shell` / `task`，不允许单独用 `toolModels.jobs` 配置；错误要明确指出，`permission.jobs` 仍生效 | 不静默忽略现有限制。若希望保留独立模型禁用能力，就必须允许“有 shell 但无 jobs”，与已确定规则冲突。见 §7 |
| D. RPC 只剩后台工作时的 `abort` | 保留“显式 RPC abort 应停止工作”的验收目标；Pi 1.9.1 先保证活跃运行的 abort，等待态需要宿主提供明确来源 | 不能把压缩等内部 abort 当作用户停止。若不改宿主，要明确接受仅中止活跃 Run 的范围，不能把等待态算作已通过。见 §5.4 |
| E. 嵌套取消与超大日志 | 保留嵌套 `jobs cancel`，仅补一条模型不可见的会话结束记录；大日志只读有界尾部，不再为精确总行数扫描全文件 | 不新增数据库、工具或轮询；仅改变嵌套取消的内部记录和大日志截断提示。见 §6、§8 |

不新增 `wait`、`poll`、`steer`、`resume` 工具，不给模型增加模式开关。不自动转后台，不保留 `bash` 工具别名，不改变默认超时、并发上限或 `max_turns` 的软预算语义。不引入第三方调度器、状态机框架、持久任务账本或常驻任务服务。

### 1.2 Review 发现如何处理

| 编号 | 问题 | 修复位置 | 验收 |
|---|---|---|---|
| P1-1 | 手动压缩期间完成的回执滞留 | §5.1–5.3 | T08–T10 |
| P1-2 | 子代理等授权时取消卡住 | §3.3 | T05 |
| P1-3 | steer 交草稿后、写入前无法撤回 | §4.2–4.4 | T11–T13 |
| P1-4 | 旧预算提醒与新指令冲突，切换后旧角色多跑一步 | §4.5 | T14–T15 |
| P1-5 | 省略类型可绕过当前委派白名单 | §4.1 | T16 |
| P1-6 | 切换会话时旧命令仍活着却宣告已停 | §3.2、§5.4 | T03、T06 |
| P1-7 | 已发生的超时被后到的取消覆盖 | §3.1 | T02 |
| P2 | 批量取消、重复取消、错误状态、嵌套结束记录 | §3、§6 | T04、T17–T18 |
| P2 | detach 丢失、归属变化、启动失败；日志和回执边界 | §8 | T19–T22 |
| P2 | 恢复旧工具、`jobs` 宣告与执行不一致 | §7 | T23–T24 |
| P2 | 实时视图漏消息、派发显示完成、ID 查询、状态和快捷键 | §9 | T25–T27 |

### 1.3 原方案和本次实现，哪些保留、哪些修正

| 保留的调整 | 理由 |
|---|---|
| 取消“已经受理的 steer 自动变成 resume” | 结束前同步检查队列，避免一次工作被拆成两份报告。只有已结束之后的新调用才是 resume |
| 注册、控制、送达、记录分开；为 `details` 增加结构化摘要、PID、日志路径 | 共享事实但分工明确；历史回放不必解析回复正文 |
| Pi 边界追加已有 `entries`，仅有 `shell` 时补 skills | 分别避免覆盖其他扩展的输入和丢失原有技能指引 |
| 批量停止的复数文案、面板显示截止时刻、丢失通知不一律称为重启 | 与真实触发原因和 UI 一致 |
| 自然退出以 leader 为准 | 维持普通 `&` 行为；不能拿这个例外放宽主动停止的确认要求 |

**撤销的实现选择**：不再把草稿交接当提交、不再把预算提醒放进 Pi 的 steer 队列、不把所有 `session_closed` 都当 `quit`、不因等待超时就假设只剩僵尸进程、不把清理一个 root 当作释放整个进程的 detach 记录。对原 §10 的文案修改列在 §9.2。

## 2. 谁负责判断状态

### 2.1 Session、Run、Job 是三个不同概念

- `se_…` 是可恢复的子代理会话。一次会话可以先后完成多个 Job。
- `jb_…` 标识一次工作。派发、resume 创建新 ID；steer（包括同时切换角色）不创建新 ID。一个 Job 可以包含多个 Pi Run。
- Pi Run 是一次从输入到 settle 的宿主执行。`session.isIdle` 只表示宿主此刻没有活跃 Run、压缩或分支摘要，不表示业务工作完成。
- 前台 Shell 不创建 Job。detach 沿用 `jb_` 作为管理 ID，但不是受管 Job，不计入等待、并发或递归停止。

将 `JobTable` / `jobTable` 改名为 `JobRegistry` / `jobRegistry`，保留 `src/jobs/registry.ts`。它是进程内共享的活动任务注册中心，不是数据库表。**不另外持久化 Agent 状态，也不维护第二套状态机。**

### 2.2 用 A → B → C 检查设计

| 时刻 | B 的自身执行 | B 还有什么工作 | B 的逻辑活动 | A 此时给 B 追加输入 |
|---|---|---|---|---|
| 1 | 正在执行工具 | C 在工作 | running | steer 到原 Job |
| 2 | 自己已停下 | C 未结束 | waiting | steer，立即解除等待 |
| 3 | 自己已停下 | C 已结束，回执尚未处理 | running | steer，不允许先汇报 |
| 4 | 正在处理 C 的回执 | 无其他工作 | running | steer |
| 5 | 已处理完，队列空 | 无子 Job、无待启动子工作 | idle，原 Job 同步结束 | resume，新 Job |

**关键点在第 3 行。** 不能先移除最后一个子 Job，发出变更通知，再异步生成给 B 的消息。必须先准备好回执或登记待提交的结果，在同一段同步代码中将结果放入 B 的发件箱、移除活动 Job，最后才通知观察者和唤醒 B。批量停止的合并消息在组装完成前同样算待处理工作。

### 2.3 代码所有权和生命周期

| 模块 | 唯一负责 | 不负责 |
|---|---|---|
| `jobs/registry.ts` | 活动 Job、所属会话、子会话唯一占用、只读查询与变更通知 | 发送消息、执行系统命令、保留全部历史 |
| `jobs/control.ts` | 首次终止原因、同一次清理、递归停止、结束和回执策略 | 推断子代理是否 idle、渲染文案 |
| `jobs/delivery.ts` | 每个绑定会话一个发件箱、写入确认、唤醒和等待 | 决定 steer 已经送达、终止子进程 |
| `subagent/task-tool.ts` | 参数、授权、派发/steer/resume 路由和直接回复 | 推断 Agent idle、自己扣减各处并发计数 |
| `subagent/runner.ts` | 子会话运行、步边界决策、自然汇报和释放 | 文本拼装、维护第二套 Job 终态 |
| `subagent/steer.ts` | 有序待处理输入、单次提交/撤回、已送达列表 | 全局扫描每个会话的输入源和 veto |
| `jobs/records.ts`、`reminders.ts` | 结构化记录、分支对账、快照和提醒 | 重建可执行进程、靠文本猜 Job 状态 |
| `jobs/ui/` | 呈现状态与用户操作 | 自行判断历史操作、直接修改生命周期 |

注册中心只索引正在启动、工作或清理的对象。`ended` 是不可再变的最终结果，发布后从活动索引移除；调用中的等待者持有同一份结果，历史查询读取会话分支。不要为了重复取消而无限缓存每个 Job 的命令、prompt 和闭包。

子代理并发按“启动预留 + 未结束的子代理 Job”计算。预留在第一次异步操作前取得；启动成功时同步换成活动记录，失败、撤回、晚到的 factory 返回都只释放一次。对同一 `se_`，启动、活动、旧实例释放分别只有一位持有者。等待同一会话的调用可被自己的 signal 中断，不撤销别人的启动。

## 3. 先确定终止原因，再完成清理

### 3.1 一个 Job 只有一条结束路径

保持 `running / stopping / ended`，不增加一批并列布尔量。`stopping` 表示已决定结束、正在执行必要的清理，外部不可再追加输入。自然完成且无需异步清理的子代理可从 `running` 同步到 `ended`。Shell 自然退出后若还在读取尾部，可显示 `finishing`，它不是第四个业务状态。

```ts
// 示意：用类型排除缺失 cause 或原因相互矛盾的组合。
type EndIntent =
  | { kind: 'completed' | 'failed'; exitCode?: number }
  | { kind: 'timeout'; seconds: number }
  | { kind: 'cancel'; by: 'model' | 'owner_stopped' | 'branch_left' }
  | { kind: 'cancel'; by: 'user'; cause: 'turn_aborted' | 'jobs_panel' }
  | { kind: 'cancel'; by: 'session_closed'; cause: 'switch' | 'fork' | 'reload' | 'quit' };

type JobEnd = {
  id: string;
  intent: EndIntent;
  outcome: 'completed' | 'failed' | 'timed_out' | 'cancelled';
  cleanup: 'not_required' | 'confirmed' | 'deferred_on_quit' | 'unconfirmed';
  error?: string;
  stoppedDescendantIds: readonly string[];
};

type JobState =
  | { phase: 'running' }
  | { phase: 'stopping'; intent: EndIntent; done: Promise<JobEnd> }
  | { phase: 'ended'; result: JobEnd };
```

1. 所有终止入口调用同一个控制函数，**先同步确定原因、保存共享完成 Promise，再调用可能重入的监听器或执行任何 `await`**。重复请求只等待已有结果，不改原因、不再发信号或发回执。
2. Shell 以 leader 的退出事件、有效超时回调、显式取消三者中最先被确认的事实为准。处理超时或取消前若 `exitCode` / `signalCode` 已经确定，优先处理已经发生的自然退出。即使 `exit` 和 `close` 都到达，也只执行一次结束逻辑。先确定原因，再异步读日志。
3. 子代理自然结束前最后一次检查队列、子 Job、启动预留、未处理回执和宿主待处理输入。检查、关闭新 steer 入口、登记释放屏障、发布结果之间不 `await`、不调用外部观察者。后来的 resume 可以排队，但必须等旧实例 `dispose` 完成才能打开同一会话。
4. 控制层返回结构化 `JobEnd`，包含原始原因、实际结果、清理是否确认、必要的错误信息和该子树停止的 ID。收到重复请求不等于本次取消成功。只有赢得终止权的操作负责回执。
5. 资源释放使用 `finally`，但不在 `finally` 中无条件宣布 `cancelled`。清理异常不能吞掉成功兄弟的结果，也不能让所属会话无限等待。

例如：命令先触发 120 秒超时，清理中模型又请求取消，后者只能等待这次清理，按真实结果答复，不获得取消权。确认已清理时，超时回执发送一次；无法确认时，按 §3.2 报告超时后的清理失败。反过来模型取消先发生，计时器不能再把它改成超时。

### 3.2 命令停止与无法确认的边界

| 情况 | 结束条件 | 结果 |
|---|---|---|
| 正常退出或自行失败 | Shell leader 退出 | 按退出码完成或失败；不追管普通 `&` 留下的进程 |
| 超时、模型取消、用户停止、离开分支 | 已确认受管进程组退出 | 按首个原因结束 |
| `/new`、`/resume`、`/fork`、`/reload` | 同上；在旧 session 的 shutdown 中等待 | 写原会话，不唤醒；不是退出优化 |
| 真正退出 Pi | 发出 TERM 后可移交已有终止器和 POSIX guardian | 原会话记录已请求停止，不能冒充同步确认 |
| 清理超时、权限错误、停止处理器失败 | 等待有界；明确返回未确认 | 不说“已杀死”；提示可能仍在运行和排查依据 |

- 从首次 TERM 算总时限，3 秒后仍存活则 KILL，最多等待 5 秒，**不能先无限等 leader 退出，再开始计时**。退出确认、强制终止和等待截止由同一次操作管理。POSIX 检查进程组；Linux 只在可验证时排除僵尸，读不到进程状态不等于进程不存在。Windows 复用 `taskkill /T` 和 `/F`，检查执行结果，不把单个 PID 消失描述为整树已经确认退出。
- 正常完成和主动终止是两套退出条件，这是对原 §5.1 和原 §15 第 7 条歧义的澄清。`quit` 快速路径必须由实际退出上下文传递，子会话为释放对象而发出的 `session_shutdown(reason: 'quit')` 不代表 Pi 进程退出。
- **清理无法确认时的建议语义**：结束的是本次管理操作，不是对 OS 进程死亡的保证。保留 `intent`，另记 `cleanup: 'unconfirmed'`，对外用已有 `failed` 状态和明确原因，不能写成成功取消或 `Killed`。模型主动取消仍然不发异步回执，直接回复逐项报错、`isError: true`，并记录失败的结束信息；用户/超时路径写对应失败回执。提示 job ID、PID/进程组、日志位置及“确认后再重启”。不能因为某一项失败把整组说成已停止。
- 已确认退出时释放计时器、监听器、文件和 guardian 登记。仍有可验证存活句柄时保留最小退出监听和必要的 guardian 保护，退出后注销；不得无限重复发信号，也不得用会话历史中的旧 PID 自动补杀。无法确认已停止的子会话保留排他屏障，禁止并行恢复，直到旧实例实际释放；不再把它算作正常成功汇报。
- 扩展收到 `session_shutdown` 时已无法否决宿主切换。清理失败要写旧会话并向用户显式告警；不能承诺此时可以回滚导航。新启动若在建日志、spawn 或登记间中断，在交付启动记录前清理已创建的资源，不能留下匿名受管进程。

### 3.3 递归停止、批量取消和授权

1. 一次性解析并验证所有 ID。兼容 `se_` 仅作输入容错，先映射到当时正在执行的具体 `jb_`。按真实目标去重，移除已由选中祖先覆盖的重复停止；输出按原输入顺序，不按清理速度排序。
2. **先同步封闭整棵待停止子树，后并行停止兄弟，最后停止父代理。** 封闭后立即拒绝新 steer、禁止新子任务启动、取消启动预留、解除 hold。异步 factory 晚到的子会话只能释放，不能重新注册。正在提交的子工具在登记前再检查父 Job。
3. 等子 Job 清理和回执入队后，再 `session.abort()`。子代理的 `agent_before_settle` 看到 stopping 必须退出等待，不能请求继续；在 dispose 前把 `owner_stopped` 记录写入该子会话。父会话只收到自己直接拥有的 Job 的结果，不重复展开整棵树。若任一后代清理失败，父结果必须带出风险，不得宣称整树已停。控制层只等待 runner 的“自身执行已退出”信号；runner 不反过来等待控制层的最终结果。若第三方工具不响应中止，在子树停止后对本实例的 abort/释放等待也设 5 秒保护，超期按未确认处理，隔离旧实例和晚到事件，不允许重新取得同一会话。
4. 同批中的独立 detach 取消也同时启动。`Promise.allSettled` 后按请求目标分别返回实际结果，不能在 `for` 中逐项 `await`。同一个 ID 或其 `se_` 别名只执行一次。无权管理的 ID 不泄露其 session、PID、命令或归属。
5. `permission.ts` 在真实 `tool_call` 入口捕获 **`ctx.signal`**，传给本地对话框和子代理权限中继，排队前、轮到该请求时、授权返回后都检查。Pi 1.9.1 的 `event` 没有 `signal`。队列中的取消必须立即释放调用方；已展示的选择器也必须关闭，不阻塞下一次授权。确认框在命令前标明后台或 detach 及有效时限，三种模式仍应用相同的 `permission.shell` 命令规则。

## 4. `task`、steer、类型切换与预算

### 4.1 路由和授权

| 输入与当前事实 | 行为 | 直接回复时机 |
|---|---|---|
| 没有 `session_id` | 验证类型并派发 | 首条提示进入子会话后 |
| 同一 `se_` 正在启动或旧实例正在释放 | 可中止地等本次预留，再重新读取事实 | 不把旧引用当作当前 Job |
| 有 running Job，包括逻辑 waiting | 验证 owner，向该 Job 排队 | 实际写入后才 `Steered` |
| 有 stopping Job | 返回停止中，不隐式排队 resume | 立即 |
| 无活动 Job，持久会话存在 | 校验会话和类型，resume 创建新 Job | 新提示进入子会话后 |
| 会话不存在、ID 不合法、无权操作 | 直接报错，不占名额、不创建 Job | 立即 |

- 使用完整原始 ID 作为唯一索引键；`se_` 与裸 ID 指向同一键。工具参数不接受 UI 截断 ID。校验打开文件的 header ID 与请求相同。`jb_` 误传时只对已授权可见的目标给出 `se_` 提示。
- 并行 resume 同一会话，第一个取得启动权；其余调用等启动结果，再顺序路由，通常转为该 Job 的 steer。失败不伪造 Job；已受理到旧 Job 的 steer 绝不能悄悄转投新 Job。同步嵌套 `task` 仍然等待报告，不创建对父会话的异步 Job；同一会话也受排他和并发约束。
- 有效类型为显式目标，或**执行到该条输入时**的当前类型。入队时检查调用方、当前委派权限和已知目标；提交前重新读取父 Agent、允许类型、深度、模型工具规则和 owner。特别覆盖：父 Agent 切换、配置刷新、前一条 steer 刚切换了类型。省略类型不享有例外；不同 owner 不得 steer。切换源已不再授权时禁止通过显式切目标继续使用原活跃会话。
- 既有 idle resume 沿用持久会话范围和目标类型校验。不带类型时从最新有效 Agent 记录读取，不能因为缺少记录而回退到权限更大的默认 Agent。切换 Agent 不主动中断已授权、正在进行的旧工作，但新指令必须重新授权。

### 4.2 只保留一个可撤回队列

移除 `SteerQueue.handedOff`、全局 `inputSources` / `holdVetos` 的逐个扫描。每个活动子 Job 持有自己的队列；子会话绑定只需要知道“有待处理输入，释放等待”。发送方不能自己把输入写进子代理会话。

```text
排队 ── 调用方先中止 ──────────→ withdrawn
     ├─ 子代理失败、停止或授权失效 → not_delivered（说明实际原因）
     └─ 同步写入会话成功 ────────→ delivered（才重置预算、记入本次报告）
```

每条输入有 `jobId + sequence`。从最终检查队首、signal、owner、类型权限、运行状态，到 `appendCustomMessageEntry` 返回 entry ID，**中间没有 `await`，也不先解除 abort listener**。成功后立即记为 delivered、移除监听并通知父调用。若持久写失败，该条不得计入 `<steer>`，也不能以成功返回。若写入成功后刷新上下文失败，输入已提交，正确做法是报告子任务失败，不是重投相同输入。

“已提交”指 Pi 会话管理器已接受该条目，持久会话按 Pi 自身同步落盘规则处理；不承诺文件系统断电事务。已写入后父代理中止，按正常递归停止处理，不倒改历史。排队等待期间中止，父工具立即返回，不能等待子代理下一次模型回复。

### 4.3 各个时机如何提交

| 子会话所处时机 | 实施路径 |
|---|---|
| 正常执行，队首不切类型 | 沿用子会话实例的 `agent.finishTurn` 包装。先 `await` Pi 原处理器，让工具结果和其他扩展的 drafts 提交，再重新读取队列。同步提交连续同类型输入，刷新上下文，要求继续当前 Run |
| 当前步结束，队首需切类型 | 不把新输入交给旧角色；结束当前 Run，让 runner 应用新类型，走 §4.4 |
| 正在等待子 Job，或错过最后一次步边界 | 唤醒 hold，交回 runner，走 §4.4。仍是同一 Job，不汇报、不新建 `jb_` |
| 已有不可恢复错误、正在停止 | 不提交新输入。失败或停止优先，处理所有待定调用；Pi 仍在原生重试时不提前宣布失败 |
| 两步间多条 steer | FIFO；只合并不跨越类型变化的连续输入，逐条记录和确认。已发送给旧类型的批次先由该类型处理，后续切换不得吞掉它 |

runner 每次从等待或 Run 返回后重新判断，不能因某次唤醒就认定输入一定还在。若 steer 已撤回且没有新回执，仍有子 Job 则继续等；若有子回执而没有 steer，则由这条真实回执驱动继续，不制造一条虚构的输入。两者同时到达时，回执先进入上下文，steer 在提交点写入，共用下一次请求。只有两者都没有、子工作也全部结束时，才能走自然汇报路径。

普通 steer 的同步写入使用子 runner 已持有的 `AgentSession.sessionManager`，而非只读的扩展 `ctx.sessionManager`；随后调用公开的 `session.refreshContext()`。写入内容为 `pi-base-job-steer`，正文沿用原 §10.8。只在确认当前步工具结果完整后写，不在 `tool_call`、`message_update` 或工具批次中途写。**普通回执仍走 Pi 原生 entries，不把所有消息都改成手动写入。**

### 4.4 重新起 Run 时保持严格撤回

难点：`session.prompt()` 和 `sendCustomMessage(triggerTurn: true)` 都有异步准备阶段；普通 `message_end` 监听器甚至早于该消息的持久化。把“准备开始”或“收到事件”当成提交，仍会有竞态。

推荐在真实子会话工厂中集中一个小适配器，复用现有 `agent.prompt` 保护逻辑。只针对这次由 runner 发起的内部续跑，不影响主会话或普通用户输入：

1. 必要时先保存原有效运行配置，再应用目标 Agent。模型、thinking、工具和角色指令必须一致。显式配置的目标模型不存在、无法授权或工具切换失败，不得声称已经切换。切换尚未提交就撤回时，恢复先前的**实际配置**和持久 Agent 选择，不能只按旧类型名重读配置。
2. 用 `session.sendCustomMessage(..., { triggerTurn: true })` 启动完整的宿主 Run。传入唯一标记的内部触发消息，**不携带待撤回正文**。在本次 `agent.prompt` 入口只移除自己的标记，保留 Pi 准备的 system patch、工具变化及其他扩展输入。找不到唯一标记就停止本次尝试，不猜测删除其他消息。
3. 在子会话的 `agent.prepareRequest` 首次调用、进入 Pi 原处理器之前，执行 §4.2 的同步提交。此时角色与工具更新已写入；原处理器会从规范会话记录重建请求。保证新角色的第一条请求只含一次该 steer，且新 system 更新在输入前。不可直接用低层 `agent.continue()` 代替完整 Run。若宿主或另一扩展强制继续旧 Run，不能把它误当作新 Run 提交；在发出旧角色请求前中止并报告冲突，不允许带着新指令多跑一步旧角色。
4. 在新 Run 的入口和首个请求前都检查中止。若输入撤回，禁止把空标记、正文或虚假的“继续工作”发给模型；中止这次续跑并恢复旧选择。Pi 可能记录一次 `aborted` 或 system 变更，但不出现已撤回的正文、成功确认或额外模型请求。若原工作的工具步还需要下文，不得把被截断的工具步伪装成完成报告：父中止则递归停止；非用户原因导致续跑无法安全恢复则报告失败。
5. `prepareRequest` 在一次 Run 中可能调用多次；只对持有匹配标记的首次请求提交，严格一次消费，后续直接调用原函数。所有临时包装都要在 `finally` 恢复，只还原自己安装的实例方法；不改全局原型，不访问 Pi 的私有队列，不模拟宿主已发出的事件。

普通派发与 resume 继续使用正式 user prompt，保留启动前的模型/授权检查及 `expandPromptTemplates: false`。启动确认依据是本次新增的 user entry，不能仅凭 `message_end` 就发布成功；在首次 `prepareRequest` 核对本轮新增条目，区分旧历史、输入被扩展处理、写入失败和真正已启动。启动确认前的取消清理预留和晚到实例；已确认后停止由 Job 控制层负责。

**方案验证边界：** 已在真实 Pi 1.9.1 离线会话验证 `finishTurn` 后同步提交、持久文件重开、异步扩展阻塞期间撤回；也验证了新 Run 有/无 system 更新及准备期间撤回。只在 `agent.prompt` 中提前提交时，切角色后的实际顺序是 `user → system`，故不采用；在首次 `prepareRequest` 提交得到 `system → user`。这不是对生产工厂、所有 provider 和权限回滚的验收。实施第一步必须把该适配器的行为固定为宿主契约测试；若不能在支持的宿主上保证顺序与撤回，暂停该项，不回退到提前确认。

### 4.5 预算与自然结束

- 不再调用 `session.steer()` 投递 `max_turns` 提醒。成功的 assistant 步结束时只计算“提醒是否到期”，在同一 `finishTurn` 决策中处理：**停止/终止错误 → 有效 steer 或切换 → 预算提醒 → 普通继续或等待**。回执按顺序保留；切换时不让旧角色单独处理刚到的回执。
- 每次派发、resume 或已提交的 steer 开始一段新预算。保留现有计数口径：成功的 assistant turn 计入预算，仅在带工具调用且计数为 `max_turns + 5 × n`（`n ≥ 0`）时提醒。最终纯文本报告不额外唤醒。提醒用与普通 steer 相同的步末同步写入时机，但用独立的消息类型，不记为父代理输入，不重置预算，不进入 `<steer>`。沿用 `prompts/subagent-max-turns.md` 正文，不改为硬中断。
- 只有提交成功的 steer 才重置预算；同批最后一条生效，未传值恢复配置默认值。未提交的旧提醒作废，已写入的历史不篡改。检查预算与写提醒之间不能再异步排队。不得为切换而清空其他扩展或用户的 Pi 队列。
- 用一个小的预算/活动计时 helper 管理计数和 idle watchdog。等待子 Job、执行工具和停止过程中暂停；恢复时重新计时。watchdog 超时也必须走控制层，先处理子 Job，不能直接 `abort()` 绕过停止顺序。
- 旧 Run 已结束但有 steer 时仍属于原 Job。只有 runner 确认逻辑 idle 才汇报本次工作的最后一条有效 assistant 报告，不能从旧 Job 取报告。失败、截断、被停止时保留本次有意义的部分报告，上限 4,000 字符。不能把只有工具调用的消息当作最终报告。

## 5. 回执送达、分支和会话生命周期

### 5.1 每个绑定会话一个发件箱

`delivery.ts` 保留每个会话的消息队列。绑定对象本身就是这一代 session 的身份；旧异步回调必须先核对当前绑定仍是同一对象，再访问 `ctx`。仅比较 `sessionId` 不够，reload 和 resume 可能重用它。

| 当前情况 | 行为 |
|---|---|
| 正在运行 | 在 `turn_end` 或 `agent_before_settle` 追加到已有 `event.entries` 后，保留其他扩展的 `continue`。仅在本批要求唤醒时主动继续 |
| print/json 或子会话正在 hold | 收到回执、steer、停止、解绑时唤醒并重算；没有输入且仍有工作才继续等。绝不在 hold 中等待自己的 `waitForIdle()` |
| TUI/RPC 已 idle | 本批前面的消息只追加，最后一条按整批需求触发至多一次 Run。发出后到真正开始前保留唤醒标记 |
| 既不在 Run 中也非 idle，例如手动压缩或导航 | 为这个绑定登记至多一个 `session.waitForIdle()` 的异步回调，返回后重新检查绑定、分支与队列，不轮询 |
| 会话正在关闭或运行被中止 | 禁止唤醒；把仍有效的回执写到旧会话后再解绑。禁止旧回调访问已失效的 `ctx` |

**不能先 `splice(0)` 再假定已送达。** 区分队列中、已交给 Pi 待确认、已提交三种位置，不建立第二份消息仓库。`entry_appended` 或当前分支的真实结束记录确认提交；通过 `sendCustomMessage` 启动的消息在实际追加后核对，不把异步调用返回或过早的 `message_end` 当作持久化证据。已提交的 ID 不重复投递。扩展替换 drafts、写入失败时，先核对记录，再在下一安全边界重试未提交项；持续失败要报告送达错误，禁止空转或不断唤醒。

### 5.2 防止错过最后一次唤醒

- 通过已有 `src/pi-session.ts` 绑定提供窄接口：读取当前 `AgentSession` 的运行/压缩状态、订阅提交事件、等待一次 idle。`waitForIdle` 只在有回执且宿主正在独立压缩或导航时启动，不作为每个 Job 的常驻后台循环。不得在 Pi 正等待返回的扩展处理器里 `await` 它。
- Pi 手动压缩成功、失败和导航取消都会解除 idle 等待；`session_compact` 触发时可能仍非 idle，取消导航可能没有 `session_tree`。因此仅监听这两个事件不充分。等待结束后再次检查：若新 Run 已启动，交给其安全边界；若用户输入抢先进入 `before_agent_start`，将尚未交付且有效的回执用 `triggerTurn: false` 交给启动中的 Run，由 Pi 在首请求前追加。跳过本次已经作为启动消息的回执，不能等这一步结束才送达。
- `agent_settled` 可能把 `triggerTurn` 延迟到全部 handler 返回之后。`hasJobWork` 同时检查活动工作、未处理的唤醒回执和已安排的唤醒。Goal 续跑、完成通知、逻辑 idle 复用这个事实，不各自猜测。quiet 回执只需写入，不单独唤醒；用户中止优先，不能因回执或 Goal 再次起跑。
- 根会话与子会话的等待策略按所属模式和层级确定。`print/json` 的最后一次请求必须在进程退出前完成；子会话交给 runner 协调重新起 Run，不能由发件箱和 runner 同时发起。仅在 print/json 根会话需要时安装 SIGTERM/SIGHUP 处理器，先封闭并停止受管工作、解除等待，再让宿主完成 abort；不劫持 SIGINT。不得因为 TUI 下某个子会话使用 `print` 就改变根进程信号处理。
- `agent_settled.aborted` 没有记录中止来源。活跃运行被宿主先 abort、后才发 shutdown 时，已按中止停止的 Job 不再二次停止或补发。无法确定用户是否按过 Esc 时，文案只陈述运行被中止。宿主已经确认的 `session_shutdown` 以其具体 cause 处理剩余工作。

### 5.3 分支对账

- 按接收者绑定及当前分支启动记录验证每个目标。快速完成、启动工具结果尚未落盘时先保留，等本步所有工具结果写入；已确定离开分支的部分不写入新分支。合并回执按 Job 保留结构化块，过滤掉无效部分后再拼，不能因为一个 ID 无效丢掉其他有效结果。
- 压缩快照只描述压缩时尚未结束的工作；回执在压缩过程中到达则由发件箱负责，不以快照代替。快照仍从摘要后第一条开始稳定投影；上下文压缩不能遮掉启动记录。结束记录和待提交回执要参与丢失检查，避免同时声称“已丢失”和“正常完成”。
- `session_start` / `session_tree` 对账；模型的丢失提醒在下一次运行开始写入后才消耗，未写入就关闭时下次重新判断。保留 fork、分支、重启、异常中断子会话的不同首行。detach 永远不参与丢失判断。
- 记录只认约定的工具、custom type 和字段组合。未知第三方 `details.job`、`endedJobIds` 不能改变对账；兼容本分支已有的合法记录。恢复时不依赖 `JobRegistry` 中还保留历史对象。

### 5.4 停止原因与唤醒矩阵

| 触发 | 目标及记录 | 唤醒 |
|---|---|---|
| 自然结束、失败、硬超时 | 写直属 owner，单条只报告本 Job | 是；关闭或被中止时只记录 |
| 模型 `jobs cancel` | 通过直接回复记结束；嵌套例外见 §6 | 否，不发回执 |
| 活跃主运行 Esc / RPC abort | 停当前运行和直属 Job 树，合并回执 | 否 |
| `/jobs` 停选中项或全部受管 Job | 仅影响所选树；有子项或批量时确认；显式选 detach 才停止它 | 主会话否；仍工作的子代理 owner 是 |
| 父代理停止 | 子 Job 的 `owner_stopped` 写入子会话，供以后 resume 阅读 | 否 |
| `/new`、`/resume`、`/fork` | UI 确认后，旧会话 shutdown 时清理和写回执；fork 副本靠丢失提醒 | 否 |
| `/tree` | 导航成功后只停新路径没有启动记录的 Job；不向新分支写旧结果 | 否，回旧分支时对账 |
| `/reload`、真正退出 | 旧会话记录；只有真正退出允许快速移交终止器 | 否 |
| 主代理无活跃 Run 时按 Esc | 不碰 Job，保留 Pi 原快捷键 | 否 |

**RPC 等待态的限制。** Pi 的 RPC `abort`、手动 `compact()` 和会话 teardown 都会调用 `session.abort()`；没有活跃 Run 时不会产生可识别的 `agent_settled.aborted`。不能包装所有 `abort()` 一律杀任务；否则 `/compact` 也会杀任务。建议把等待态停止放在**显式 RPC 命令入口**：宿主对该命令发出可等待的、带来源的事件；pi-base 复用本节同一停止操作，完成后返回 RPC 成功。不要让 RPC 等在 `agent_before_settle`，也不新增模型工具。

这项宿主能力在 Pi 1.9.1 不存在。若保留原 §17.2 的完整要求，需另行评审 Pi 侧改动与版本支持；在此之前该项是明确的发布阻塞，不改外部仓库。如果决定仅支持活动 Run 的 abort，应同步修订验收措辞和用户文档，明确空闲命令是 no-op。

## 6. `jobs` 结果、取消和记录

- `list` 只列本会话的直属工作和授权可见的 detach。真实显示 `running`、`waiting for N jobs`、`stopping`，不能把停止中显示为运行中。等待中的子代理仍占并发名额。输出中保留日志路径，不附带其他会话的任务树。
- `cancel` 返回每个目标的结果，区分“本次已取消”“已取消过”“已完成，结果另送”“已停止或丢失，不会再报告”“未找到”“无法确认停止”。只有确有自然回执的目标才提示另送。历史信息不足时使用中性文案，不推测。混合成功/失败保留所有行和已结束 ID；清理失败标记工具错误。
- 普通调用继续用工具结果 `details.endedJobIds`，保留原有递归停止 ID 的机器可读契约；按需补 `outcome` 和 `reason`，使 UI、重复取消和恢复无需解析文本。模型只看自己可见的目标和递归停止数量，子层具体回执写子会话。历史查询须匹配本分支的启动记录，不能仅凭某个 ID 出现在递归结束列表中就授予管理权。
- **嵌套 `jobs cancel`**：Pi 不会独立持久化内层结果。停止操作结束后、交还外层前，使用 `pi.appendEntry('pi-base-job-end', { endedJobIds, reason: 'model', outcomes })` 写同一分支的模型不可见 custom entry。只记录已经产生终态且属于该会话的 ID，并区分取消、清理失败；不改第三方工具的 `details`，外层失败也不丢结束事实。`records.ts` 仅对这一 custom type 读取 `data`，不生成 `<system_reminder>`。写入失败明确返回“停止已执行，但记录未保存”，不能再执行一次停止。
- 嵌套识别优先使用真实 `parentToolCallId`；仅在 `execute` 没有该字段时集中使用 Pi 约定的末段 `/<正整数>` 判断，避免各处 `includes('/')`。嵌套 Shell 仍禁止 `background`，允许 `detach`。同步嵌套子代理也传递启动时祖先信息，不因没有异步 Job 而丢掉其 detach 的管理权。

## 7. 工具集合、权限与恢复兼容

**只计算一次有效工具集合，再用于声明、提示词和执行校验。** 不能在一处过滤、另一处无条件加回。

```text
宿主可注册/启用的工具 + 当前 Agent 规则
  → 去掉被替代的原生工具和历史遗留的运行时工具
  → 应用 Agent allowlist、MCP 暴露规则和允许由模型策略补充的普通工具
  → 按深度与可委派类型重新计算 task，按会话状态重新计算 Goal 工具
  → 用 toolModels 限制全部候选工具（包括 shell、task 和 Goal）
  → 最终存在 shell 或 task 就加入 jobs，否则移除 jobs
  → 由同一策略生成模型声明、规则和执行 guard
```

| 最终有 shell | 最终有 task | 自动提供 jobs |
|---|---|---|
| 否 | 否 | 否 |
| 是 | 否 | 是 |
| 否 | 是 | 是 |
| 是 | 是 | 是 |

- Agent 显式列出 `jobs` 没有独立效果。`toolModels.shell` 和 `toolModels.task` 仍能限制来源工具。建议 `toolModels.jobs` 在配置加载时明确报错，指向来源工具和 `permission.jobs`，不暗中放宽原先的限制。`permission.jobs` 继续按工具调用检查，不等于 Agent 声明。`--exclude-tools` 等宿主限制不得被绕过；若宿主根本未注册 `jobs`，显式诊断不完整的工具组合，不向模型承诺不可用的取消能力。
- 在启动、模型或 Agent 切换、`session_tree` 恢复、reload、`before_agent_start` 和动态注册后的必要边界使用相同的纯计算函数；只有成员变化才 `setActiveTools`。隐式 Agent 保留未受策略管理的合法原生工具，不把 deferred、codemode、hidden 或 inactive 工具全部激活。`tool_call` 还要做独立执行校验，不能只信任被其他扩展修改过的 active 列表。
- 原生 `bash` 保留历史渲染能力，不能进入新请求；历史 `bash` 的压缩/错误判断继续兼容。`/tree` 后按目标分支和当前有效授权重算 `task`、Goal 与 `jobs`，不能仅照抄旧 system 消息的工具声明。旧分支不得恢复已经被限制的委派能力。仅有 `shell` 的 Agent 继续补 skills 指引，已有其他扩展自定义段不覆盖。

## 8. Shell、日志与 detach

### 8.1 固定对外语义

| 调用 | 直接回复 | 运行上限 | 随会话停止 |
|---|---|---|---|
| `shell({command})` | 等退出，返回结果 | 默认 120 秒 | 随当前调用中止 |
| `shell({command, background: true})` | ID 和日志；结束自动送回执 | 默认 1800 秒 | 是 |
| `shell({command, detach: true})` | 约 1 秒后返回 ID、PID、日志，或早退信息 | 无 | 否 |

保留互斥校验、正数硬超时、工作目录、用户 Shell 配置和会话环境。超时错误和界面使用实际生效值。普通 `&` 保持 shell 语义：前台 leader 退出后最多收尾 1 秒，随后继续排空管道，不登记为常驻服务。detach 在观察窗口内退出时返回退出码和输出；非零、信号终止或 spawn 失败一律 `isError: true`，不留下运行记录。启动失败保留实际错误，不只报没有 PID。

### 8.2 detach 记录属于进程，不属于当前 UI

- 启动时冻结 `ownerSessionId`、`rootSessionId`、当时的祖先 session ID 和所属子代理 Job 链。可见性按启动时的会话关系确定；报告中的 `<detached>` 按启动时的 Job 链确定，不能靠 `startedAt >= job.startedAt` 或“最近一次父会话”猜测。重用同一 `se_` 不能把旧服务转给新的父代理。
- 切换到别的会话不展示原会话的服务；回到原会话重新可见。fork 出的新会话不获得旧进程管理权。进程退出或确认取消才删除记录；取消未确认时保留并显示清理风险，不能显示已停止。
- Pi reload 会清理扩展 factory 缓存，不能只删除 `removeForRoot()` 中的一段清理逻辑。把**最小进程资源**放在带版本键的进程级共享容器中，沿用项目 `Symbol.for` 的约定，按运行实例/配置域隔离。跨 reload 只保留 detach 活句柄、不可变元数据、必要的退出清理和 guardian 协议状态；不保留旧 `ctx`、UI、Agent、权限回调或 outbox。新绑定重新订阅，旧绑定必须注销。正常 Job 仍在 reload 时停止，不跨代恢复。
- 重启 Pi 后不从 PID 恢复管理权。若历史记录有 PID，只提示先核对再操作。POSIX guardian 不登记 detach，Windows 不承诺崩溃清理。保留临时日志 7 天的策略。

### 8.3 日志只读需要的部分

共享一个有界尾部读取函数，复用现有 `ui/tail.ts` 的定位思路。后台回执读取文件末尾不超过 `50 KiB + 少量 UTF-8/换行边界余量`，再应用 2,000 行 / 50 KiB 限制。UI 继续只取 16 KiB 内的需要行数；日志路径保持不变。读取文件大小快照，持续写入不能让一次读取无限延长。

- 能负担精确计数时保留原有行号；大文件只知道尾部时使用明确的截断提示和完整路径，不能编造总行数。遇到单条超长行、UTF-8 跨界、末尾换行和无换行文件都必须保留最后的有效输出。日志丢失或不可读与空输出分开描述，不更改进程退出原因。
- Shell 命令、输出、路径、子代理报告与提醒中的动态文本按所在 XML 文本/属性位置转义一次；保留标签结构，原始日志不改。UI 日志单独清理终端控制字符。模型文本中的控制规则由 harness 生成，外部输出只作为数据。

## 9. TUI 和模型可见文本

### 9.1 不根据“现在”重构“过去”

- `task` 直接回复增添 `details.taskAction`，记录 `dispatch / resume / steer`、对应 `jobId`、`sessionId`、有效类型及实际切换前后类型。只有派发和 resume 有 `details.job`，steer 不创建第二条启动记录。未出结果时使用中性标题；成功后按结构化结果重绘，历史回放一致。只有最终回执或同步嵌套的真实最终结果能显示 completed。

```text
⟳ dispatched explorer · se_…123456 · jb_…abcdef
↪ steered se_…123456 → coder · jb_…abcdef
✓ jb_…abcdef coder completed · 4m12s
⟳ resumed se_…123456 · jb_…987654
```

- `/subagent` 无参数继续打开 `/jobs`；有参数先去掉 `se_`，再按完整 ID 或无歧义前缀匹配。UI 缩写统一显示 `jb_…xxxxxx`、`se_…xxxxxx`；如接受带省略号的显示形式，必须做唯一后缀匹配，歧义不猜选。模型调用必须使用完整 ID。
- 实时面板处理 `entry_appended(custom_message)`、普通 `message_start(custom)`，以及 §4 同步写入后的**本地视图刷新**。直接调用会话管理器不会发 `entry_appended`；由子会话适配器通知视图按 entry ID 或规范快照补齐，不伪造 Pi 事件。不能按文本去重，两条同文 steer 都要显示。打开、重开、展开看到的内容一致。
- `/jobs` 与 `/subagent` 共用 fullscreen 按键保存/恢复 helper，异常、关闭、切会话时清理订阅、计时器和焦点。选择项消失时不得停止下一行。子任务停止和全部停止保留确认；`X` 不碰 detach。终止中显示 `stopping`；命令详情跟随真实退出，detach 退出后不能继续显示 running。合并停止按实际成功/失败数显示，保持单复数准确。

### 9.2 建议新增或替换的英文文本

下列是需要 review 的差异，不整体重写原 §10。占位符用运行时真实值替换，示例不是额外工具参数。

```text
Task was not started: subagent se_… is stopping. Resume it only after it has stopped.
Not delivered: the current agent is not allowed to delegate to "<type>".
Not delivered: the subagent could not switch to "<type>". <reason>

- jb_…: already cancelled. No result will follow.
- jb_…: already ended. No further result is expected.
- jb_…: timed out before cancellation. Its result is delivered separately.
- jb_…: could not confirm that the process group stopped. It may still be running. Check PID <pid> and <log> before restarting it.

The run was interrupted, so these background jobs were stopped:
pi is exiting and requested shutdown of these background jobs:
Some background jobs could not be confirmed stopped. Check each result below.

[Showing the end of the output. Full output: <path>]
[Output unavailable: <reason>. Log: <path>]

toolModels.jobs: jobs follows shell and task automatically. Configure toolModels.shell or toolModels.task, or use permission.jobs to restrict calls.
```

`prompts/jobs.md` 的取消规则建议替换为：

```text
- `cancel` requests a stop for all selected jobs at once. Its reply tells you which jobs it stopped and whether cleanup failed. Jobs stopped by this call send no separate result. If a job finished or timed out first, its own result still arrives. Stopping a subagent also stops its background jobs, but not its detached processes. You can resume its session with `task`.
```

保留派发、resume、steer 的原有英文直接回复、`<system_reminder>`、`<shell_result>`、`<subagent_result>`、`<partial_result>`、`<detached>` 和模型不轮询规则。模型取消取得终止权时，成功和清理失败均只在直接回复中报告；先发生的自然完成、失败、超时仍走自己的回执。旧预算提醒的正文不改，只改是否发送与发送时机。

## 10. 实施顺序与代码收敛

**先写能失败的回归，再修对应实现。** 不把所有子系统一次性重写。下表是评审通过后的实施顺序，不是本次已执行的开发任务。

| 顺序 | 范围及主要文件 | 交付和依赖 |
|---|---|---|
| 0 | `tests/pi-boundary-contract.test.ts`、`tests/support/offline-session.ts` | 固定真实 Pi 行为，不把 pi-base 业务断言放进纯宿主测试；先验证 §4、§5 的适配可行性 |
| 1 | `jobs/registry.ts`、`control.ts`、`records.ts` | 主 Agent 固定 JobRegistry、唯一预留、终止原因、批量结果、记录和绑定接口；保留可独立运行的测试 |
| 2A | `jobs/shell-jobs.ts`、`guardian.ts`、`process-termination.ts`、Shell 注册层 | 终止确认、进程级 detach、日志尾部、错误与转义；依赖 1 |
| 2B | `jobs/delivery.ts`、`lifecycle.ts`、`reminders.ts`、`pi-session.ts` | 发件箱、等待、分支和关闭；提供子会话释放等待的接口；依赖 1 |
| 2C | `agent-support.ts`、`permission.ts`、`config.ts` | 工具策略、即时授权、可恢复的角色切换；依赖 1 |
| 2D | `jobs/jobs-tool.ts`、必要的 `jobs` 提示词 | 批量取消、重复取消、嵌套结束记录；依赖 1 的共享契约 |
| 3 | `subagent/runner.ts`、`steer.ts`、`task-tool.ts`、子会话工厂 | 接入 2B、2C；同一人负责步边界、预算、切换与提交，避免多处修改 runner |
| 4 | `jobs/ui/`、`subagent/command.ts`、`session-panel.ts`、`index-impl.ts`、Goal/Notify | 视图和接线；主 Agent 统一处理共享入口，检查启动、停止和交付的真实顺序 |
| 5 | 对应自动化集成测试、迁移说明、中英文工具文档及原方案状态 | 按 §11 重新 Review，逐项列出通过、未通过、依赖外部决策的项 |

代码收敛要求：

- `runner.ts` 主流程只保留“取得会话 → 执行 → 处理新输入或结束 → 释放”。将真实 Pi 工厂与实例方法包装集中到一个适配模块；预算/活动计时可先用小函数，不引入抽象基类。`SteerQueue` 返回结构化结果，英文措辞由工具层渲染。
- 将 `pendingResumes`、两个并发计数和 `closingSessions` 的检查统一到注册中心的会话占用接口。运行中的 Job 持有自己的控制句柄和结束 Promise，避免靠多个独立 Map 手工保持同步。`liveHandles` 只服务实时视图，不参与业务判断。
- 共享必要的尾部读取、单行摘要、键位恢复、状态标签和进程终止逻辑；精度需求不同的时长格式不强行统一。默认超时与生效时间只解析一次。新增生产逻辑不引入 `any`，已知联合类型用显式判别字段。
- `src/pi-session.ts` 在主工作区有独立 `/resume-all` 改动。实施只在隔离分支最小增补适配接口，集成前重新核对该文件，不覆盖、暂存或混入用户未提交内容。若有重叠，先在独立候选中验证合并结果。

## 11. 验收矩阵

**判定依据是进程存活、真实 session 文件、实际模型请求和界面输出，而不只是返回字符串。** 用本地 scripted provider 和显式 gate 控制时序；只给进程级用例设置有限的超时保护。测试先写简短意图说明，失败时释放等待、进程组、监听器和临时目录。

| ID | 场景 | 必须观察到的结果 |
|---|---|---|
| T01 | 并行 resume、启动失败、等待者中断、旧实例未释放 | 一次打开，一个活跃 Job；预留不重复计数或泄漏；晚到实例不抢绑定 |
| T02 | 超时先于取消、取消先于超时、退出后读日志期间取消、exit/close 重复 | 首原因不变；只清理一次；自然/超时一条回执，模型取消零条 |
| T03 | TERM 后 leader 退出、后代迟退、忽略 TERM、探测不可用 | 正常路径检查实际进程组；超期明确未确认，不伪报死亡或无限等待 |
| T04 | 批量取消中首项阻塞、别名重复、父子重叠、某项失败 | 其他目标已同时开始停止；每个目标只停一次；结果按请求顺序返回 |
| T05 | 真实 `tool_call` 触发权限 ask，排队中或展示中取消 | `ctx.signal` 传至 root UI；不回答也能退出，下一请求仍可正常展示 |
| T06 | 真实 runtime 的 new/resume/fork/reload、退出；子会话 dispose | 仅真正退出走快速路径；切换前旧组已清理或有明确失败；旧回执不串到新会话 |
| T07 | 停止 A → B → C，含 waiting、正在启动的任务与 detach | 自下而上，先子后父；无新工作逃逸，无 abort 死锁，子会话可恢复，detach 仍活着 |
| T08 | 手动压缩成功、失败、取消时最后一个 Job 完成 | 无需用户输入即送达一次；后续首个有效请求可见，快照与回执不矛盾 |
| T09 | `/tree` 导航完成、取消、摘要中止期间到达回执 | 保留分支不丢消息，离开分支不串消息，返回时只提醒一次；批量回执只保留有效项 |
| T10 | 同步快速结束、其他扩展已有 entries、最后一步晚到、切换绑定、Goal/Notify | 工具结果在前，一批最多一次唤醒；旧回调失效，无提前续跑或完成通知 |
| T11 | 后续异步 `turn_end` handler 暂停，父调用在真正写入前中止 | 父调用立即释放；会话文件、请求和最终 `<steer>` 都没有该输入 |
| T12 | steer 提交成功后立即停止；同文多条；写入失败 | 一次提交对应一次确认；按序不丢重复文本；失败无假成功、无重复投递 |
| T13 | waiting、Run 结束瞬间、新 Run 准备中、已汇报未被父读取 | 前三种仍是原 Job；最后一种是新 Job。切换准备中撤回不得发送新输入 |
| T14 | 预算临界步有普通 steer、无 steer、重复提醒 | 新预算生效，无旧停止提醒；无新输入时保持软预算规则 |
| T15 | 预算临界步同时切类型，模型或工具切换失败，切换后省略类型 resume | 请求角色顺序 `worker → other`；新模型、thinking、工具、角色一起生效；失败不谎报，恢复读取正确类型 |
| T16 | 父 Agent 变更、配置刷新、其他 owner、队首切换后下一条省略类型 | 显式与隐式目标遵守相同权限，未授权输出不泄露元数据 |
| T17 | `ctx.executeTool('jobs', …)` 取消，外层丢弃结果或抛错，再导航/重开 | 成功取消有分支结束记录，零回执、零丢失误报；直接取消不写额外元数据 |
| T18 | 重复取消、自然完成、丢失、停止中和未知 ID | 每类文案符合事实，`list` 不把 stopping 标作 running |
| T19 | 真实 loader reload、切走再回来、fork、子会话换父、同步嵌套子任务启动 detach | 进程仍活着，原授权链可查可停，其他会话不继承；旧 UI/宿主闭包释放 |
| T20 | detach 快速成功、非零、信号、spawn 失败，启动中止 | 输出、退出码、错误标记准确；失败无虚假记录，无意外遗留进程 |
| T21 | 超大日志、UTF-8 边界、单行超长、空日志、日志删除 | 用读取字节上限断言有界 I/O，不用耗时猜；尾部、提示和路径正确 |
| T22 | 命令、输出、路径和报告含标签与控制字符 | 结构边界清晰，不二次转义，原始文件不变，终端无控制字符污染 |
| T23 | 四种 `shell/task` 组合、显式声明 `jobs`、`toolModels.jobs`、宿主排除 | 模型声明、系统规则、实际可调用性一致；合法 `permission.jobs` 仍能限制调用 |
| T24 | 真实 `navigateTree` 到旧 `bash` / 不同 Agent 和 Goal 的历史分支 | 检查 provider 最终工具声明；无旧工具复活、无越权 task、无错误 Goal 工具 |
| T25 | 实时面板打开后接收真实边界回执、同步提交 steer、普通 custom，再重开 | 实时和历史一致，各出现一次，支持展开；不能只构造 `message_start` |
| T26 | 派发、resume、steer、切类型、失败、结束后回放、`/subagent se_…` | 历史操作稳定，派发不显示 completed；ID 和有歧义前缀行为正确 |
| T27 | `/jobs` 真实 fullscreen 键位、确认框、退出清理和选中项消失 | 焦点恢复，不误停下一项，`X` 不停 detach，没有残留计时器 |
| T28 | TUI 活跃 Esc、空闲 Esc、RPC 活跃 abort、RPC 仅有 Job、RPC compact | 分项实测；空闲 RPC 按 §5.4 单独判定，不能拿活跃态成绩替代 |
| T29 | print/json CLI 子进程运行、等待时真实 SIGTERM/SIGHUP、SIGKILL 后重开 | 结果处理后才正常退出；信号中止不挂，guardian 清理受管组，重开只提醒一次 |
| T30 | 常规工作流：并行委派、长测试、dev server、压缩后继续 | 离线检查工具和消息顺序；真实模型偏好及交互式 TUI 另行验收 |

### 11.1 本次已验证的只是宿主能力

评审准备期间，在仓库外使用 `tests/support/offline-session.ts` 做了 11 个独立的 Pi 边界探针：步结束提交/撤回 2 个，第一次尝试的新 Run 写入时机 4 个，改到首请求准备阶段 4 个，手动压缩与取消导航的 idle 唤醒 1 个。共 11 个通过，其中早写方案因实测 system 顺序不理想而淘汰。此处没有把探针计入仓库测试，也没有宣称业务修复通过。

宿主依据：

- `pi:core/agent-session.js:559–604,707–712,827–873`：边界 drafts、`entry_appended`、普通消息事件与实际写入的先后。
- `pi:core/agent-session.js:505–525,1110–1113,1521–1570,1997–2040`：规范投影、`refreshContext`、完整 Run 与 custom 启动。
- `pi:core/agent-session.js:1144–1150,1317–1320,2124–2141,2358–2361,3546–3567`：idle、压缩、导航恢复与取消。
- `pi:core/session-manager.js:816–860,988–1000`：同步追加、失败回滚和持久化条件。
- `pi:core/agent-session.js:398–410,2966–2971`：`tool_call` 的真实字段与 `ctx.signal`；`pi:core/nested-tool-calls.js:152–165`：嵌套结果不单独持久化。
- `pi:modes/rpc/rpc-mode.js:350–352`、`pi:core/agent-session-runtime.js:121–132`、`pi:core/agent-session.js:2377–2380`：相同的 `abort()` 入口并不代表相同的用户意图。
- `pi:core/resource-loader.js:372–376`、`pi:core/extensions/loader.js:492–513`：reload 不能假设旧模块继续存在。

其中 `pi:` 指 `node_modules/@earendil-works/pi-coding-agent/dist/`。切换角色和普通消息顺序还要验证 `pi-agent-core/dist/agent-loop.js:48–61,128–158,184–212`。项目仍声明 Pi `^1.2.0`；新增适配须对最低支持版本做定向能力核查，不可只通过 1.9.1 测试就承诺旧版本兼容。不能满足时另列最低版本调整供评审。

### 11.2 完成条件

1. 每个已复现缺陷先固定回归。真实 SDK 测试复用生产适配器，不复制一份简化 runner 代替实际接线；mock 只用于精确制造清理失败、平台差异等条件。
2. 合并候选执行 `npm run typecheck`、`npm run test:coverage`（含全量测试）、`git diff --check`。覆盖率门槛不降低；按矩阵核对行为，不能仅凭测试总数验收。
3. 更新原方案状态、迁移说明和中英文工具文档，修复已删除的 `subagent-widget.test.ts` 链接。补一份独立迁移说明：`bash → shell`、Agent 工具列表、权限、渲染、压缩、模型规则和历史行为。
4. 保留原 §17.3 的真实模型检查与原 §17.4 的手动 TUI 检查，限合成数据和获准的账号/额度；未执行时明确标为未验收。用户实际配置应与安装版本同步迁移，避免旧版失去权限规则。kk-studio 的 `<system_reminder>` 改名单独评审和提交，不混入 pi-base。
5. 只有评审通过后才进入实施。评审阶段不改原方案、功能代码、用户配置、Pi 或 kk-studio，不合入 main，不 push、不发布。

## 12. 实施后复审（历史候选 dae8fe0）

**原复现的七个 P1 问题均有修复和对应回归。仍不满足 T28 中“只有后台工作时 RPC abort 也应取消任务”的要求。** 本节按可观察结果列出证据，不把探针通过视为产品要求已满足。下表文件均在 `tests/` 下。

| 验收项 | 复审结果和主要证据 |
|---|---|
| T01、T07 | 启动预留、释放屏障、并行恢复、晚到 factory、等待中的递归停止：`jobs-registry.test.ts`、`jobs-control.test.ts`、`subagent-task-tool.test.ts`、`subagent-async-integration.test.ts`。启动中的命令先中止并释放，再进入父会话 abort。 |
| T02–T04 | Linux 真实进程组验证退出、超时与取消顺序，模拟信号失效验证未确认路径。批量取消与重复目标只停止一次：`shell-lifecycle.test.ts`、`jobs-control.test.ts`、`jobs-tool.test.ts`。Windows 只模拟 `taskkill`，未做真机验证。 |
| T05–T06 | `permission-cancellation.test.ts` 用真实 SDK 调用和测试选择器验证授权取消与复用；`jobs-lifecycle.test.ts`、`jobs-outbox.test.ts` 验证切换顺序、旧会话回执、fork 文件和子实例释放。 |
| T08–T10 | `jobs-outbox.test.ts`、`jobs-delivery.test.ts`、`jobs-reminders.test.ts`、`goal-runtime-integration.test.ts` 验证压缩、导航取消、首请求、替换草稿、有限重试、过期绑定及 Goal/通知。还修复了最后一条 assistant 正常结束后才收到 abort 时 Goal 多开一次运行的问题。 |
| T11–T16 | `subagent-async-integration.test.ts`、`subagent-role-boundary.test.ts`、`subagent-task-tool.test.ts`、`subagent-runner.test.ts`、`agent-support-native-policy.test.ts` 验证写入、撤回、软预算、切换与权限。修复 Pi 缓存 `prepareRequest` 后重复消费同一输入，以及空闲超时在回执正文中误标为失败的问题。 |
| T17–T18 | `jobs-tool.test.ts`、`jobs-outbox.test.ts` 验证真实嵌套取消后重开、重复取消和停止中状态。任务退出到回执真正写入之间的取消也按已排队结果回答。 |
| T19–T22 | `shell-lifecycle.test.ts`、`fixtures/jobs-detach-reload.mjs`、`shell-jobs.test.ts` 等验证实际 loader 重载、进程存活、归属、日志读取字节数、UTF-8 和控制字符。会话换父和 fork 的管理权通过模拟归属链验证。 |
| T23–T24 | `agent-support-native-policy.test.ts`、`agent-policy-tree.test.ts`、`config.test.ts` 等验证工具声明、执行校验、旧工具名和真实 `navigateTree` 后的 provider 请求。 |
| T25–T27 | `jobs-ui.test.ts`、`subagent-command.test.ts`、`subagent-session-panel.test.ts` 验证实时更新和回放。`jobs-cli.test.ts` 还使用 Linux PTY 打开 `/jobs`，取消全部停止的确认框，进入详情，停止所选命令并返回编辑器。 |
| T28–T29 | `jobs-cli.test.ts`、`jobs-guardian.test.ts` 验证活跃 RPC abort、RPC compact、两种 Esc、print/json 等待、信号及重开。**等待态 RPC 不通过**：Pi 1.9.1 的 `abort` 返回成功，worker 仍存活，放行后收到自然完成回执。该用例记录宿主现状，不是取消成功的测试。 |
| T30（部分验证） | 并行委派、命令执行、detach、压缩续跑已分场景用离线 provider、SDK 和真实子进程验证。未执行原 §17.3 的真实模型偏好检查和原 §17.4 的完整手工 TUI 验收。 |

**版本范围。** 开发基线 Pi 1.9.1 跑全量覆盖率。另在临时副本用缓存的 `pi-coding-agent`、`pi-agent-core`、`pi-ai`、`pi-tui` 1.2.0 验证宿主边界、子代理适配、发件箱、授权取消及 Goal/通知，5 个文件共 61 项通过。旧版在取消摘要的特定时机抛出 `AbortError`；两版都验证了随后回执实际送达。其余依赖部分沿用开发环境，不等于完整旧版依赖组合的认证。

**当时的决定。** 保留 §5.4 的等待态 RPC 阻塞，直至另行决定变更契约。不拦截所有 `session.abort()` 来模拟显式 RPC 指令。用户配置与安装版本按[迁移说明](shell-migration.zh-CN.md)同步更新，kk-studio 的改名单独交付。

## 13. 追加决策与复验：中断运行，不停止已派发的 Job

**决策依据。** AGY 1.5.30 真实终端配合离线模型实测：按 Esc 停止前台命令，已在后台的 Shell 和子代理继续。主动中断后结果等用户再发消息，正常结束后仍会自动唤醒。用户确认 pi-base 采用这一交互，不再要求空闲 RPC `abort` 停止 Job。**旧 T28 的失败保留在 §12，新契约不再依赖 Pi 增加 RPC 事件。**

**决定权。** 运行中断只改变当前绑定的唤醒策略，不再产生 `turn_aborted` 终止原因。`/jobs` 里的 `x` 停止选中项，`X` 停止全部受管工作，不含 detach。`jobs cancel`、会话关闭、分支离开、超时与递归停止的契约不变。中断不改写已提交的 steer，不撤销子代理已完成的工作。

| 变更后验收点 | 复验方式与结果 |
|---|---|
| T28：活跃和空闲的 Esc / RPC `abort` | `jobs-cli.test.ts` 运行真实 Pi CLI、Linux PTY 和受控进程，核对模型请求、退出状态、会话文件。活跃中断终止前台命令，后台任务自然结束且回执只写一次，下一条用户消息才触发请求；空闲中断不阻止自动唤醒。RPC 另验证已登记的 detach 继续运行且无回执。 |
| 子代理独立运行 | `subagent-async-integration.test.ts` 在真实父会话调用 `task` 后中断父请求，子代理仍可完成；原报告进入下一次用户请求。`subagent-role-boundary.test.ts` 还复现并修复了撤回切换时遗留未处理工具结果的问题：恢复原角色和预算提醒，不向新模型提交输入。 |
| 用户输入与 Goal | `jobs-delivery.test.ts` 验证 `message_end` 的 `user` 消息，包括 `sendUserMessage()` 和已送达的 steer、follow-up。被拦截的输入、清空的队列、普通自定义运行不解除暂停。`goal-runtime-integration.test.ts` 验证显式设置和恢复 Goal 不会因等待 Job 而卡住。 |
| 压缩和持久化 | `jobs-outbox.test.ts`、`jobs-cli.test.ts` 验证活跃、空闲和模型流正在响应中断时的压缩。`compact()` 自己触发的中断不改变唤醒策略；压缩前排队及中断收尾时到达的回执在压缩结束后重查。中断后的静默追加失败时只重试一次。 |
| 关闭、界面与版本 | `jobs-lifecycle.test.ts` 验证退出不误记为用户取消；Pi 1.2.0 可在活跃运行结束前发出 quit，扩展须在解绑前等它结束。`jobs-ui.test.ts` 验证中断后的提示、恢复和停止选择；`jobs-cli.test.ts` 验证真实面板的选中停止与焦点恢复。 |

**验证范围。** 沿用 §12 的临时副本方式，四个核心包使用 Pi 1.2.0，8 个定向文件共 103 项通过，包括原 5 个文件和 `jobs-delivery.test.ts`、`jobs-lifecycle.test.ts`、`subagent-role-boundary.test.ts`。Pi 仍不提供通用的 abort 来源，第三方直接中断活跃运行也会暂停回执唤醒。此轮复验未完成 T30 的真实模型、完整手工 TUI 验收以及 Windows 真机验证。

## 14. 0.2.0 发布检查

- **关闭与日志。** 复现了旧会话在 LSP 关闭期间仍能完成任务的竞态。现在先停止任务，再关闭共享 LSP。`goal-runtime-integration.test.ts` 验证没有新模型请求。`shell-lifecycle.test.ts` 和 `shell-jobs.test.ts` 验证日志目录安全和清理边界：拒绝链接、拒绝其他用户可写的 POSIX 目录，保留当前进程仍在跟踪的日志。重启后仍无法识别先前的 detach 进程。
- **Linux 终端。** 按原 §17.4 逐项操作 Pi 1.9.1 的真实 TUI（tmux、临时用户目录、离线 provider、仅安装生产依赖的扩展）。以 detach 启动本地 HTTP 服务，后台端到端请求成功。核对任务树、子代理和命令详情、前台和活跃根会话的 Esc、静默回执与下一条消息、`X` 保留服务和 `x` 停止服务。另检查 `/reload`、`/compact`、Goal 暂停与恢复、正常退出重开、`/tree` 离开及返回、fork、强制结束 Pi 后的守护进程清理和重开提醒。
- **最低版本。** 在独立目录重新安装四个 Pi 1.2.0 核心包和对应依赖，生产代码类型检查及 §13 所列 8 个文件的 104 项定向测试通过。这不是整个测试套件在旧宿主上的认证。
- **未验收。** 未使用真实模型或账号额度，原 §17.3 的模型自主选择偏好未验证。Windows 进程树仍只做模拟验证，未在 Windows 真机上执行。
