/**
 * dsh-harden —— 项目内共享类型。
 *
 * 本项目**不直接 import 平台包的类型**（会把插件与平台包的类型入口绑死，
 * link 装法下路径未必一致，与 dsh-agent-studio 同纪律）。这里只声明本项目实际用到的成员，
 * 写之前一律去 `<DSH 安装目录>/node_modules/@deepseek-ai/` 的源码核实。
 *
 * @module dsh-harden/host-types
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

// ── 配置领域模型（settings 命名空间 harden 的形态）───────────────────────────

/**
 * 「上下文自动压缩」的作用范围。
 *
 * - `all`：主代理与子代理都压（默认）。
 * - `main`：只压主代理，子代理保持原样。
 * - `subagent`：只压子代理，主代理保持原样。
 */
export type CompactionScope = 'all' | 'main' | 'subagent'

/**
 * 插件配置。字段全部可选——真实值由平台 settings 服务持有，
 * 插件只在 `apply` 时读一次 schema 快照，运行时按引用现取现解包。
 */
export interface HardenConfig {
    /** 规则 H1：工具调用失败被吞。默认 true。 */
    toolFailureGuard?: boolean
    /**
     * 规则 H1：识别「工具失败提示」的整段开头（一行一条，OR；前缀先 trim、区分大小写；空串 = 不拦）。
     * `<` 开头的标记类前缀另可按行兜底（见 `guard.ts`）。
     */
    toolFailurePrefixes?: string
    /** 规则 H2：回合无正文收尾。默认 true。 */
    emptyOutputGuard?: boolean
    /** 规则 H3：网络请求中断时，官方重试耗尽后的兜底重试次数。默认 5。 */
    networkRetryCount?: number
    /** 规则 H3：触发兜底重试的失败特征清单（code 名或 HTTP 状态码，逗号分隔）。 */
    networkRetryTokens?: string
    /** 工具 `job_background`（把命令放后台 job 执行）的开关。默认 true。 */
    backgroundJobTool?: boolean
    /** 规则「上下文自动压缩」的开关。默认 false（见 config.ts 的 DEFAULT_CONTEXT_COMPACTION）。 */
    contextCompaction?: boolean
    /** 规则「上下文自动压缩」：总开关打开时，压缩作用在哪些会话上。默认 `all`。 */
    compactionScope?: CompactionScope
    /**
     * 触发自动压缩的上下文 token 阈值：绝对写法（如 `200K`）或占模型上下文窗口的比例（如 `60%`）。
     *
     * 比例只认 1%~100%；绝对写法超过模型窗口的 90% 时按窗口 90% 算。默认 `200K`。
     */
    compactionThreshold?: string
    /** 交给摘要模型的压缩指令；用户可改。 */
    compactionInstruction?: string
    /** 规则「子代理通知聚合」的开关。默认 false。 */
    subagentAggregation?: boolean
    /** 规则「突破 PTC 120 秒限制」的开关。默认 false（见 config.ts 的 DEFAULT_PTC_BREAK_LIMIT）。 */
    ptcBreakLimit?: boolean
}

/** settings 服务里本插件用到的部分。 */
export interface SettingsService {
    update(namespace: string, patch: object): void
}

/**
 * cordis 上下文里本插件用到的部分。
 *
 * `on` / `inject` / `effect` / `get` 是 cordis 上下文必供的成员；其余服务可能缺席，缺席时如实降级。
 */
export interface Ctx {
    readonly logger?: Logger
    on(event: string, listener: (...args: unknown[]) => unknown, options?: { prepend?: boolean }): void
    inject(deps: readonly string[], callback: (ctx: Ctx) => void): void
    /**
     * 注册一个随插件卸载自动执行的副作用。
     *
     * 只声明本项目用到的形态（`execute` 返回**同步** disposer）。cordis 4.0.5 的真实签名是
     * `effect(execute: () => Effect, label?: string): Disposable<Promise<void>>`；返回值本项目
     * 不承接，声明成 `unknown`，免得在这里凭空造一个平台类型。
     */
    effect(execute: () => () => void, label?: string): unknown
    get<T = unknown>(name: string): T | undefined
    readonly settings?: SettingsService
    readonly webServer?: WebServerService
    /** 平台 token 计量服务（压缩判定阈值用）。 */
    readonly tokenMeter?: TokenMeterService
    /** 平台 LLM 服务（压缩的摘要调用用）。 */
    readonly llm?: LlmService
    /** 平台 agent 注册表服务（子代理通知聚合判「还有没有别的活跃子代理」用）。 */
    readonly agents?: AgentRegistryService
    /** PTC 运行时服务（服务名 `ptcRuntime`）；没装 PTC 的 profile 里缺席。 */
    readonly ptcRuntime?: PtcRuntimeService
}

export interface Logger {
    info?(message: string, ...args: unknown[]): void
    warn?(message: string, ...args: unknown[]): void
    error?(message: string, ...args: unknown[]): void
}

// ── 平台服务面（压缩模块用，只声明本项目读到的成员）──────────────────────

/** 一条 priced 会话表面节点（`ctx.tokenMeter.measure()` 返回的 `nodes` 元素）。 */
export interface TokenSurfaceNodeLike {
    readonly seq: number
    readonly tokens: number
    readonly heuristicTokens: number
}

/** `ctx.tokenMeter.measure()` 的返回值里本项目用到的字段。 */
export interface TokenMeasurementLike {
    readonly totalTokens: number
    readonly nodes: readonly TokenSurfaceNodeLike[]
}

/**
 * 平台 token 计量服务。
 *
 * 本服务被用到三件事：`measure` 判阈值、`estimateMessage` 做压缩后收缩校验、
 * `contextPressure` 读模型上下文窗口（比例阈值换算与绝对阈值夹取都要它）。
 */
export interface TokenMeterService {
    measure(session: unknown, requestHeader?: unknown): TokenMeasurementLike
    estimateMessage(message: unknown): number
    /**
     * 最近一次请求的上下文压力与路由容量；窗口字段在适配器没有报容量时缺席。
     * 平台实现是投影读取（同步），但只能在服务就绪后（监听器内）调。
     */
    contextPressure(session: unknown): { readonly contextWindow?: number }
}

/** 平台 LLM 服务（本插件只用到流式调用）。 */
export interface LlmService {
    stream(options: unknown): AsyncIterable<unknown>
}

/** 最近一次路由请求的头（只声明本项目读到的字段）。 */
export interface RequestHeaderLike {
    readonly config?: { readonly provider?: string; readonly model?: string; readonly maxTokens?: number }
    readonly tools?: unknown
}

/** PTC 运行时的预算面（只声明本项目要读写的两个数字）。 */
export interface PtcBudgetConfigLike {
    timeoutMs: number
    maxTimeoutMs: number
}

/** 平台 PTC 运行时服务（`ctx.ptcRuntime`）里本项目用到的面。 */
export interface PtcRuntimeService {
    /**
     * 运行时的生效配置。平台没有公开写入口（validateConfig 只在构造时跑一次），
     * 本插件直接改这两个数字抬高预算，见 .harness/05-坑册.md。
     */
    readonly config?: PtcBudgetConfigLike
}

// ── 平台会话与消息（只声明本插件读到的形状）───────────────────────────────

/** 会话日志里的一条消息内容块。只声明本项目会读的两种。 */
export type MessageBlock =
    | { readonly type: 'text'; readonly text: string }
    | { readonly type: 'reasoning'; readonly text: string }
    | { readonly type: 'tool-call'; readonly id: string; readonly name: string }
    | { readonly type: string }

/** 一条 assistant 消息（只声明 content）。 */
export interface AssistantMessageLike {
    readonly content?: readonly MessageBlock[]
}

/** 一条会话事件（只声明本项目读到的字段）。 */
export interface SessionEventLike {
    readonly type: string
    /** 事件在会话日志里的序号；按 seq 增量续读的读法（`plugin-record.ts`）靠它推进游标。 */
    readonly seq?: number
    /**
     * 「不认识就保留并跳过」的标记：平台的 `plugin:` 记录写的都是 `true`
     * （见 `.harness/05-坑册.md` 坑 35）。
     */
    readonly ignorable?: boolean
    readonly data?: {
        readonly turn?: number
        readonly step?: number
        readonly message?: AssistantMessageLike
        /** `plugin:` 记录的 data 形状由记录归属方自验，这里不逐个声明字段。 */
        readonly [字段名: string]: unknown
    }
}

/**
 * 会话的来源分类（平台的 `SessionOrigin`）。
 *
 * - `subagent`：子代理的子会话；
 * - `side`：从另一个会话 fork 出来的侧会话；
 * - `rewind`：撤销消息后取代源会话的子会话（平台按普通会话列出与使用）。
 *
 * **缺席 = 普通主会话**。压缩口径与非主会话判定都读它。
 */
export type SessionOrigin = 'subagent' | 'side' | 'rewind'

/** Session 里本项目用到的面。 */
export interface SessionLike {
    /**
     * 读会话事件快照；`fromSeq` 是**含**起点的事件序号（平台语义，省略即从日志开头）。
     *
     * 平台已把它标 deprecated「新调用禁止」，本项目定稿不迁移、先记录（`.harness/05-坑册.md` 坑 26）：
     * `plugin-record.ts` 按 `fromSeq` 增量续读记录；`step-reader.ts` 已改走 `session/event` 观察者，不再调它。
     */
    snapshotEvents(fromSeq?: number): readonly SessionEventLike[]
    /** 追加一条会话事件（规则 H3 写重试事件用）。平台 `Session` 必供。 */
    append(type: string, data: unknown, opts?: unknown): { seq: number } | void
    /** 当前会话表面的节点 seq 清单（压缩判定与区间选择用）。 */
    readonly surface?: { readonly nodes: readonly number[]; readonly replaceGeneration?: number }
    /** 按 seq 取一条会话事件（压缩的摘要调用要复用它派生消息）。 */
    eventAt?(seq: number): SessionEventLike | undefined
    /** 把一条会话事件投影成模型消息（压缩的摘要调用用）。 */
    deriveEventMessage?(event: unknown): unknown
    /** 最近一次路由请求的头（压缩取 provider/model/tools 用）。 */
    requestHeader?(): RequestHeaderLike | undefined
    /** 会话折叠出的工具历史（压缩的摘要调用要原样透传）。 */
    toolHistory?(): unknown
    /** 会话当前的尾部 seq（诊断用）。 */
    readonly seq?: number
    /** 会话 id（压缩的摘要调用要原样透传）。 */
    readonly id?: string
    /**
     * 会话头。压缩判定「主代理还是子代理」读 `origin`（`subagent` 与 `side` 不是主会话）；
     * 子代理通知聚合读 `parentSession`（直接父会话 id，根代理没有）。
     */
    readonly header?: {
        readonly origin?: SessionOrigin
        readonly delegationDepth?: number
        readonly parentSession?: string
    }
}

/**
 * agent 作用域自己的 cordis 上下文（`agent.ctx`）。
 *
 * **为什么只声明 `get`**：`tools.restrict` 只在这个作用域里能调（全局层调用直接抛），
 * 本插件的取法一律是 `agent.ctx.get('tools')`，没有别的成员可读。
 */
export interface AgentContextLike {
    get<T = unknown>(name: string): T | undefined
}

/** Agent 里本项目用到的面。 */
export interface AgentLike {
    readonly session: SessionLike
    /** agent 作用域自己的上下文；注册表里的条目都带它，「按 agent 收窄工具」要用。 */
    readonly ctx?: AgentContextLike
    /** 投递一条引导消息；回合收尾边界上用它把回合掰回再走一步。平台 `Agent` 必供。 */
    steer(message: unknown): void
    /** agent 的选项；压缩的摘要调用用它做 provider/model 的兜底来源。 */
    readonly options?: { readonly provider?: string; readonly model?: string }
}

// ── 事件载荷（agent/turn-stopping）─────────────────────────────────────────

/**
 * `agent/turn-stopping` 的载荷。
 *
 * serial 模式：监听器在回合收尾前被依次等待，没有 `next`。要反对收尾就调
 * `agent.steer(...)`，平台会重读收件箱——有新的引导就再走一步，没有才真正关闭回合。
 *
 * 规则 H1 与 H2 都挂在这个点上。
 */
export interface TurnStoppingPayload {
    readonly agent: AgentLike
    readonly turn: number
    readonly signal?: unknown
}

// ── 事件载荷（agent/request-finish）────────────────────────────────────────

/**
 * 平台归一化后的模型请求失败事实（只声明本插件读到的字段）。
 *
 * `code` 一定有（平台保证），`status` 只在 provider 返回了 HTTP 状态时才有——
 * 超时与流中断这两类常见网络故障没有 status，判定时必须允许只看 code。
 */
export interface LlmFailureLike {
    readonly message?: string
    readonly code?: string
    readonly status?: number
}

/**
 * 一次模型请求尝试的收尾原因（只声明本项目读到的字段）。
 *
 * 只有 `error` 与 `aborted` 两个分支带 `failure`；`stop` / `tool-calls` / `max-tokens` 没有。
 * 平台的 FinishReason 是合并可扩展联合、适配器可能新增 kind ⇒ 写 `string`，判定只认这两个。
 */
export interface FinishReasonLike {
    readonly kind: string
    readonly failure?: LlmFailureLike
}

/**
 * `agent/request-finish` 的载荷（只声明本项目读到的字段）。
 *
 * 这个事件对每次走完流的尝试都派发（含成功），失败事实在 `reason.failure`。
 */
export interface RequestFinishPayload {
    /** 发起这次请求的 agent。 */
    readonly agent: AgentLike
    /** 这次尝试所在的回合。 */
    readonly turn: number
    /** 这次尝试所在的步。 */
    readonly step: number
    /** 这次请求实际发出的调用配置（与本次 `request/header` 一致）。 */
    readonly config: { readonly provider: string; readonly model?: string }
    /** 收尾原因；失败事实只在 `error` / `aborted` 两个分支的 `failure` 里。 */
    readonly reason: FinishReasonLike
    /** 这次请求的适配器重试策略；`mode: 'always'` 表示官方自己无上限重试。 */
    readonly retryPolicy?: { readonly mode?: string }
    /** 回合的中止信号。平台必带；声明成可选是让测试桩不必每处补。 */
    readonly signal?: AbortSignal
}

/**
 * `agent/request-finish` 监听器能返回的动作。
 *
 * 返回 `{ kind: 'retry' }` = 让 loop 丢弃这次尝试、重发本步请求；`undefined` = 不接管。
 * H3 只接失败尝试，而失败尝试在监听器运行前已由 loop 落 `assistant/attempt`，所以不需要
 * `beforeResend`（它只给未失败尝试补顺序）。不接管时原样返回官方决定，别吞它带的 `beforeResend`。
 */
export type RequestFinishAction = { readonly kind: 'retry'; readonly beforeResend?: () => Promise<void> } | undefined

// ── 规则「子代理通知聚合」用到的平台面 ──────────────────────────────────────

/** Agent 收件箱里本项目用到的面。 */
export interface InboxLike {
    /** 摘掉一条还在 pending 里的消息；已被取走时返回 false。 */
    remove(messageId: string): boolean
    /** 就地替换一条还在 pending 里的消息；已被取走时返回 false。 */
    replace(messageId: string, newMessage: unknown): boolean
}

/** 消息的生产者标记里本项目读到的字段。 */
export interface MessageSourceLike {
    /** 结算通知为 `'subagent-settled'`。 */
    readonly kind?: string
    /** 结算通知里 = 发通知的子代理会话 id。 */
    readonly senderSessionId?: string
}

/** 一条收件箱消息里本项目读到的面（结算通知与聚合消息同形）。 */
export interface InboxMessageLike {
    /** 消息身份：`inbox.remove` / `inbox.replace` 与防重入记账都按它比对。 */
    readonly id: string
    /** 模型可见内容块。 */
    readonly content: readonly MessageBlock[]
    readonly source?: MessageSourceLike
}

/**
 * agent 注册表里一条目的公共面：身份、会话与 agent 作用域上下文。
 *
 * 每个活跃 agent 都带 `ctx`，而工具收窄（`tools.restrict`）只能在这个作用域里调，
 * 所以「按 agent 关掉某个工具」必须从这里取上下文。
 */
export interface AgentRegistryEntryLike {
    readonly id: string
    readonly session: SessionLike
    readonly ctx?: AgentContextLike
}

/** Agent 里聚合模块用到的面。 */
export interface AggregationAgentLike extends AgentRegistryEntryLike {
    readonly inbox: InboxLike
    /** 排队一条普通后续回合并唤醒（兜底投递用）。 */
    followup(message: unknown): void
}

/** 平台的 agent 注册表服务（`ctx.agents`）：本项目只读这三个方法。 */
export interface AgentRegistryService {
    /** 按会话 id 取活跃 agent；不在时返回 undefined。 */
    get(id: string): AggregationAgentLike | undefined
    /** 全部活跃 agent（注册顺序）。 */
    list(): readonly AggregationAgentLike[]
    /**
     * 会话里记录的回合/步位置。`openTurnStartSeq === null` 表示当前没有打开的回合
     * （据此判「有没有打开着的回合」不必再扫会话日志）。
     */
    turnBoundaryOf(session: SessionLike): { readonly openTurnStartSeq: number | null; readonly lastTurn: number }
}

/**
 * `agent/inbox/inserted` 的载荷（emit 模式：每次收件箱插入都同步发一次，
 * 含平台投递的结算通知与插件自己的 replace / followup 投递）。
 */
export interface InboxInsertedPayload {
    readonly agent: AggregationAgentLike
    readonly message: InboxMessageLike
}

/** `agent/disposed` 的载荷（emit 模式：被移除的是 agent 自己，不是它的父）。 */
export interface AgentDisposedPayload {
    readonly agent: AggregationAgentLike
}

// ── 平台会话查询服务（读一份「没打开过」的会话日志用）─────────────────────

/**
 * 平台会话查询服务（`ctx.sessionQuery`）里本项目用到的面。
 *
 * `readSession` 的注释原文是「Read and replay-validate one complete logical session log
 * **without making it live**」——不开会话、不创建 agent 也能拿到完整原始事件数组（含带 `ignorable`
 * 标记的 `plugin:` 记录）。「查看会话」正是这种没打开过的会话，模块七的只读端点靠它读日志里的记录。
 */
export interface 会话查询面 {
    readSession(会话ID: string): Promise<{ events: readonly SessionEventLike[] }>
}

// ── webServer（api.ts 注册前缀路由用）─────────────────────────────────────

/**
 * 宿主 webServer 服务：插件据此注册自己的前缀路由。
 *
 * 形状照平台公开面：`kind: 'prefix'` 表示 `path` 是前缀（其下所有路径都进同一个 handler）。
 */
export interface WebServerService {
    /**
     * 注册一条路由，返回删掉这条路由的删除器。
     *
     * **平台只入表、不自动挂 effect**：调用方必须把返回的删除器交给 `ctx.effect`，否则插件 reload /
     * 服务重启让注册重跑时，旧路由还在表里，重挂会撞 `webserver: duplicate prefix route`。
     */
    register(opts: {
        kind: string
        path: string
        handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
    }): () => void
}
