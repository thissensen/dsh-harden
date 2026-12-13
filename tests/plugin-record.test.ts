/**
 * `plugin:` 记录通道适配层的单元测试。
 *
 * 被测对象是 `src/host/plugin-record.ts`：写入口（落进日志的数据逐字段）、读入口（逐条自验 + 按 seq
 * 增量续接）与通道探测（平台模块没导出那两个函数 ⇒ 静默降级）。
 *
 * **只替掉「平台包在哪」那一层**（`session-repair.js` 的 `加载平台包组`）：它读磁盘上的真平台包，
 * 只有装了 DSH 的机器才有、CI 上没有；真包回放归第二批。断言全部落在本适配层的真实行为上——
 * `appendPluginRecord` 收到的参数、读出来的记录数组、增量读取真正喂进去的事件、探测按什么顺序
 * 问过哪几个包，不 mock 一圈断言 mock。
 *
 * 桩按「当次必需包名组」返回单键映射并记账调用序列，正是 `加载平台包组` 的真实契约
 * （缺任一个必需包就抛）。
 *
 * @module dsh-harden/tests/plugin-record
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { 拦截记录 } from '../src/host/retry-intercept.js'
import type { Logger, SessionEventLike, SessionLike } from '../src/host/types.js'

/** 一次 `加载平台包组` 的调用：问了哪几个必需包、试了哪几个候选包。 */
interface 探测调用 {
    readonly 必需包名组: readonly string[]
    readonly 候选包名组: readonly string[]
}

/** 假平台包环境：模拟「磁盘上有哪些包」与「每个包导出了什么」。 */
const 平台包桩 = vi.hoisted(() => ({
    /** 磁盘上真有这些 `@deepseek-ai` 下一级目录名的包（用来模拟 L 层缺 `dsh-session-store`）。 */
    可用包目录名组: [] as string[],
    /** 包目录名 → 模块对象（接的是它导出了什么）。 */
    包导出表: new Map<string, unknown>(),
    /** 每次 `加载平台包组` 的调用，按发生顺序。 */
    探测调用组: [] as 探测调用[],
    /** true 时 `加载平台包组` 一律抛错（模拟本机没有平台包）。 */
    是否抛错: false,
}))

vi.mock('../src/host/session-repair.js', async (importOriginal) => {
    // 只换掉「平台包在哪」这一步，其余照原样（候选包的常量仍是真的）。
    const 原模块 = await importOriginal<typeof import('../src/host/session-repair.js')>()

    return {
        ...原模块,

        加载平台包组: (必需包名组: readonly string[], 候选组: readonly { 包名: string }[]): Record<string, unknown> => {
            平台包桩.探测调用组.push({
                必需包名组,
                候选包名组: 候选组.map((候选) => 候选.包名),
            })
            if (平台包桩.是否抛错) throw new Error('定位平台包目录失败 —— 两个候选都失败')

            // 真实契约：必需包一个都不能缺，缺了就抛（本模块靠这个异常换下一个候选包名）。
            const 包组: Record<string, unknown> = {}
            for (const 包目录名 of 必需包名组) {
                if (平台包桩.可用包目录名组.includes(包目录名) === false) {
                    throw new Error(`候选目录里没有 ${包目录名}`)
                }

                包组[包目录名] = 平台包桩.包导出表.get(包目录名)
            }

            return 包组
        },
    }
})

/** 无记录通道的平台模块导出面：没有 `appendPluginRecord` / `pluginRecordOf`。 */
const 假无记录通道平台模块 = { Session: class {}, KNOWN_SESSION_EVENT_TYPES: new Set() }

/** 一条拦截记录（与内存账本同形）。 */
const 样例记录: 拦截记录 = { 回合: 1, 步: 7, 序号: 2, 时间戳: 1750000000000 }

/** 让某个包目录名在「磁盘上」存在，并给它一份导出面。 */
function 装上平台包(包目录名: string, 导出面: Record<string, unknown>): void {
    平台包桩.可用包目录名组.push(包目录名)
    平台包桩.包导出表.set(包目录名, 导出面)
}

/** 只留第一段探测：把「探测过哪几个包目录名」压成扁平数组，便于整体比对顺序。 */
function 取探测包目录名组(): string[] {
    return 平台包桩.探测调用组.map((调用) => 调用.必需包名组.join(','))
}

beforeEach(() => {
    平台包桩.可用包目录名组 = []
    平台包桩.包导出表 = new Map()
    平台包桩.探测调用组 = []
    平台包桩.是否抛错 = false
})

/**
 * 重新加载被测模块。
 *
 * 模块内有「探测成功」缓存与按会话的读取缓存，用例之间必须互不串——每条用例都从新模块开始。
 */
async function 加载被测模块(): Promise<typeof import('../src/host/plugin-record.js')> {
    vi.resetModules()
    return await import('../src/host/plugin-record.js')
}

/** 造一条本插件的记录事件；覆盖项用来单改某一处形状（逐条跳过的过滤都靠它）。 */
function 造记录事件(覆盖: Record<string, unknown> = {}): SessionEventLike {
    return {
        type: 'plugin:dsh-harden/retry-intercept',
        seq: 0,
        ignorable: true,
        data: { 数据版本: 1, 回合: 1, 步: 7, 序号: 2, 时间戳: 1750000000000 },
        ...覆盖,
    } as unknown as SessionEventLike
}

/** 造一条普通平台事件（没有 ignorable 标记）。 */
function 造普通事件(类型: string, seq: number): SessionEventLike {
    return { type: 类型, seq, data: { turn: 1, step: 1 } }
}

/** 会话桩：只带读取面；`snapshotEvents` 按起点筛（平台语义：起点是**含**的），并记下每次的起点。 */
function 造会话桩(事件组: SessionEventLike[]): { 会话: SessionLike; 读取起点组: number[] } {
    const 读取起点组: number[] = []
    const 会话: SessionLike = {
        snapshotEvents(起点 = 0): readonly SessionEventLike[] {
            读取起点组.push(起点)
            return 事件组.filter((事件) => (事件.seq ?? 0) >= 起点)
        },
    }

    return { 会话, 读取起点组 }
}

/** 假平台模块：真函数的替身，记下落进 `appendPluginRecord` 的参数（`pluginRecordOf` 只作探测面）。 */
function 造平台模块(): { 模块: Record<string, unknown>; 落盘调用组: unknown[][] } {
    const 落盘调用组: unknown[][] = []
    const 模块: Record<string, unknown> = {
        appendPluginRecord(会话: unknown, 记录名: string, 数据: unknown): number {
            落盘调用组.push([会话, 记录名, 数据])
            return 落盘调用组.length
        },
        pluginRecordOf: (): undefined => undefined,
    }

    return { 模块, 落盘调用组 }
}

/** 日志桩：只收 warn（写失败的降级要看它）。 */
function 造日志桩(): { logger: Logger; 警告组: string[] } {
    const 警告组: string[] = []
    const logger: Logger = {
        warn: (消息: string): void => {
            警告组.push(消息)
        },
    }

    return { logger, 警告组 }
}

describe('通道探测（双候选包名）', () => {
    it('两个包都在时才按 store 优先命中：只探一个包，后续不再探', async () => {
        const 落盘调用组: unknown[][] = []
        const store模块 = 造平台模块().模块
        装上平台包('dsh-session-store', store模块)
        装上平台包('dsh-session', 造平台模块().模块)
        const { writeRetryInterceptRecord } = await 加载被测模块()

        writeRetryInterceptRecord(造会话桩([]).会话, 样例记录)

        expect(取探测包目录名组()).toEqual(['dsh-session-store'])
        expect(落盘调用组).toEqual([])
    })

    it('store 目录不在（L 层实缺）：换 dsh-session 探测并命中', async () => {
        const { 模块, 落盘调用组 } = 造平台模块()
        装上平台包('dsh-session', 模块)
        const { writeRetryInterceptRecord } = await 加载被测模块()

        writeRetryInterceptRecord(造会话桩([]).会话, 样例记录)

        // L 层没有 dsh-session-store 目录 ⇒ 加载平台包组抛 ⇒ 循环换到 dsh-session。
        expect(取探测包目录名组()).toEqual(['dsh-session-store', 'dsh-session'])
        expect(落盘调用组.length).toBe(1)
    })

    it('store 目录在但没导出那两个函数：继续探 dsh-session 并命中', async () => {
        const { 模块, 落盘调用组 } = 造平台模块()
        装上平台包('dsh-session-store', 假无记录通道平台模块)
        装上平台包('dsh-session', 模块)
        const { writeRetryInterceptRecord } = await 加载被测模块()

        writeRetryInterceptRecord(造会话桩([]).会话, 样例记录)

        expect(取探测包目录名组()).toEqual(['dsh-session-store', 'dsh-session'])
        expect(落盘调用组.length).toBe(1)
    })

    it('两个包都没导出那两个函数：通道缺席，且探测结果缓存为 null（不再探第二轮）', async () => {
        装上平台包('dsh-session-store', 假无记录通道平台模块)
        装上平台包('dsh-session', 假无记录通道平台模块)
        const { writeRetryInterceptRecord } = await 加载被测模块()
        const { 会话 } = 造会话桩([])
        const { logger } = 造日志桩()

        writeRetryInterceptRecord(会话, 样例记录, logger)
        writeRetryInterceptRecord(会话, { ...样例记录, 序号: 3 }, logger)

        expect(取探测包目录名组()).toEqual(['dsh-session-store', 'dsh-session'])
    })

    it('给定位器的一级目录名与候选包名按包逐个给', async () => {
        装上平台包('dsh-session', 造平台模块().模块)
        const { writeRetryInterceptRecord } = await 加载被测模块()

        writeRetryInterceptRecord(造会话桩([]).会话, 样例记录)

        expect(平台包桩.探测调用组).toEqual([
            {
                必需包名组: ['dsh-session-store'],
                候选包名组: ['@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-agent'],
            },
            {
                必需包名组: ['dsh-session'],
                候选包名组: ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-agent'],
            },
        ])
    })
})

describe('writeRetryInterceptRecord（写入口）', () => {
    it('探测成功：按记录名写一条带版本号的日志数据', async () => {
        const { 模块, 落盘调用组 } = 造平台模块()
        装上平台包('dsh-session-store', 模块)
        const { writeRetryInterceptRecord } = await 加载被测模块()
        const { 会话 } = 造会话桩([])

        writeRetryInterceptRecord(会话, 样例记录)

        expect(落盘调用组).toEqual([
            [会话, 'plugin:dsh-harden/retry-intercept', { 数据版本: 1, 回合: 1, 步: 7, 序号: 2, 时间戳: 1750000000000 }],
        ])
    })

    it('探测成功后不再重复定位平台包', async () => {
        const { 模块 } = 造平台模块()
        装上平台包('dsh-session-store', 模块)
        const { writeRetryInterceptRecord } = await 加载被测模块()
        const { 会话 } = 造会话桩([])

        writeRetryInterceptRecord(会话, 样例记录)
        writeRetryInterceptRecord(会话, { ...样例记录, 序号: 3 })

        expect(平台包桩.探测调用组.length).toBe(1)
    })

    it('平台模块只有写函数（缺 pluginRecordOf）时不启用', async () => {
        const 落盘调用组: unknown[][] = []
        装上平台包('dsh-session-store', {
            appendPluginRecord: (...参数组: unknown[]): number => {
                落盘调用组.push(参数组)
                return 1
            },
        })
        const { writeRetryInterceptRecord } = await 加载被测模块()

        writeRetryInterceptRecord(造会话桩([]).会话, 样例记录)

        expect(落盘调用组).toEqual([])
    })

    it('本机没有平台包（定位抛错）时不写、不抛，只 warn 一行', async () => {
        平台包桩.是否抛错 = true
        const { writeRetryInterceptRecord } = await 加载被测模块()
        const { logger, 警告组 } = 造日志桩()

        expect(() => writeRetryInterceptRecord(造会话桩([]).会话, 样例记录, logger)).not.toThrow()

        expect(警告组).toHaveLength(1)
        expect(警告组[0]).toContain('记录通道')
    })

    it('平台模块没提供这两个函数时不写、不抛、只 warn 一行', async () => {
        装上平台包('dsh-session-store', 假无记录通道平台模块)
        装上平台包('dsh-session', 假无记录通道平台模块)
        const { writeRetryInterceptRecord } = await 加载被测模块()
        const { logger, 警告组 } = 造日志桩()

        expect(() => writeRetryInterceptRecord(造会话桩([]).会话, 样例记录, logger)).not.toThrow()

        expect(警告组).toHaveLength(1)
        expect(警告组[0]).toContain('记录通道')
    })

    it('探测失败也缓存：两次写、每个包只探一轮、只 warn 一次', async () => {
        装上平台包('dsh-session-store', 假无记录通道平台模块)
        装上平台包('dsh-session', 假无记录通道平台模块)
        const { writeRetryInterceptRecord } = await 加载被测模块()
        const { 会话 } = 造会话桩([])
        const { logger, 警告组 } = 造日志桩()

        writeRetryInterceptRecord(会话, 样例记录, logger)
        writeRetryInterceptRecord(会话, 样例记录, logger)

        expect(取探测包目录名组()).toEqual(['dsh-session-store', 'dsh-session'])
        expect(警告组).toHaveLength(1)
    })

    it('写入抛错（平台重入保护）时静默降级，只 warn 一行并报出通道来源包', async () => {
        装上平台包('dsh-session-store', {
            appendPluginRecord: (): never => {
                throw new Error('session append cannot reenter while another append is being published')
            },
            pluginRecordOf: (): undefined => undefined,
        })
        const { writeRetryInterceptRecord } = await 加载被测模块()
        const { logger, 警告组 } = 造日志桩()

        expect(() => writeRetryInterceptRecord(造会话桩([]).会话, 样例记录, logger)).not.toThrow()

        expect(警告组).toHaveLength(1)
        expect(警告组[0]).toContain('拦截记录写入会话日志失败')
        // 通道是从哪个包加载来的必须报出来：store 与 session 两处都有同名函数，排障先看出处。
        expect(警告组[0]).toContain('通道来自 dsh-session-store')
    })
})

describe('readRetryInterceptRecords（读入口）', () => {
    it('取出本插件的记录，逐条跳过非记录与不合形状的条目', async () => {
        装上平台包('dsh-session-store', 造平台模块().模块)
        const { readRetryInterceptRecords } = await 加载被测模块()

        const 事件组: SessionEventLike[] = [
            造普通事件('assistant/message', 0),
            造记录事件({ seq: 1, ignorable: undefined }),
            造记录事件({ seq: 2, type: 'dsh-harden/retry-intercept' }),
            造记录事件({ seq: 3, type: 'plugin:其他插件/records' }),
            造记录事件({ seq: 4, data: { 数据版本: 2, 回合: 1, 步: 7, 序号: 2, 时间戳: 1 } }),
            造记录事件({ seq: 5, data: { 数据版本: 1, 回合: 1, 步: 7, 序号: '2', 时间戳: 1 } }),
            造记录事件({ seq: 6, data: '不是对象' }),
            造记录事件({ seq: 7 }),
            造记录事件({ seq: 8, data: { 数据版本: 1, 回合: 2, 步: 1, 序号: 1, 时间戳: 9 } }),
        ]
        const { 会话 } = 造会话桩(事件组)

        expect(readRetryInterceptRecords(会话)).toEqual([
            { 回合: 1, 步: 7, 序号: 2, 时间戳: 1750000000000 },
            { 回合: 2, 步: 1, 序号: 1, 时间戳: 9 },
        ])
    })

    it('通道不可用（加载不出/没导出那两个函数）时回空数组', async () => {
        装上平台包('dsh-session-store', 假无记录通道平台模块)
        装上平台包('dsh-session', 假无记录通道平台模块)
        const { readRetryInterceptRecords } = await 加载被测模块()
        const { 会话 } = 造会话桩([造记录事件({ seq: 0 })])

        expect(readRetryInterceptRecords(会话)).toEqual([])
    })

    it('会话对象缺失 / 事件面缺失 / 读事件抛错时回空数组、不抛', async () => {
        装上平台包('dsh-session-store', 造平台模块().模块)
        const { readRetryInterceptRecords } = await 加载被测模块()

        expect(readRetryInterceptRecords(undefined as unknown as SessionLike)).toEqual([])
        expect(readRetryInterceptRecords({} as SessionLike)).toEqual([])
        expect(
            readRetryInterceptRecords({
                snapshotEvents: (): never => {
                    throw new Error('日志读不动')
                },
            } as unknown as SessionLike),
        ).toEqual([])
        expect(readRetryInterceptRecords({ snapshotEvents: (): string => '不是数组' } as unknown as SessionLike)).toEqual([])
    })

    it('首次读全量，之后按 seq 增量续接（缓存里的旧记录不重解析）', async () => {
        装上平台包('dsh-session-store', 造平台模块().模块)
        const { readRetryInterceptRecords } = await 加载被测模块()

        const 事件组: SessionEventLike[] = [造记录事件({ seq: 0 }), 造普通事件('assistant/message', 1)]
        const { 会话, 读取起点组 } = 造会话桩(事件组)

        expect(readRetryInterceptRecords(会话)).toEqual([{ 回合: 1, 步: 7, 序号: 2, 时间戳: 1750000000000 }])
        expect(读取起点组).toEqual([0])

        // 已读过的那条被改成别的记录、又新写一条：增量读法不该回头重解析已读过的那条。
        事件组[0] = 造记录事件({ seq: 0, data: { 数据版本: 1, 回合: 9, 步: 9, 序号: 9, 时间戳: 9 } })
        事件组.push(造记录事件({ seq: 2, data: { 数据版本: 1, 回合: 2, 步: 1, 序号: 1, 时间戳: 9 } }))

        expect(readRetryInterceptRecords(会话)).toEqual([
            { 回合: 1, 步: 7, 序号: 2, 时间戳: 1750000000000 },
            { 回合: 2, 步: 1, 序号: 1, 时间戳: 9 },
        ])
        expect(读取起点组).toEqual([0, 2])
    })

    it('返回的是副本：调用方改不动缓存', async () => {
        装上平台包('dsh-session-store', 造平台模块().模块)
        const { readRetryInterceptRecords } = await 加载被测模块()
        const { 会话 } = 造会话桩([造记录事件({ seq: 0 })])

        const 首次 = readRetryInterceptRecords(会话)
        首次[0].序号 = 99
        首次.push({ 回合: 9, 步: 9, 序号: 9, 时间戳: 9 })

        expect(readRetryInterceptRecords(会话)).toEqual([{ 回合: 1, 步: 7, 序号: 2, 时间戳: 1750000000000 }])
    })

    it('按会话对象分别缓存，不串台', async () => {
        装上平台包('dsh-session-store', 造平台模块().模块)
        const { readRetryInterceptRecords } = await 加载被测模块()
        const 会话甲 = 造会话桩([造记录事件({ seq: 0 })])
        const 会话乙 = 造会话桩([造记录事件({ seq: 0, data: { 数据版本: 1, 回合: 2, 步: 1, 序号: 1, 时间戳: 9 } })])

        expect(readRetryInterceptRecords(会话甲.会话)).toEqual([{ 回合: 1, 步: 7, 序号: 2, 时间戳: 1750000000000 }])
        expect(readRetryInterceptRecords(会话乙.会话)).toEqual([{ 回合: 2, 步: 1, 序号: 1, 时间戳: 9 }])
        expect(readRetryInterceptRecords(会话甲.会话)).toEqual([{ 回合: 1, 步: 7, 序号: 2, 时间戳: 1750000000000 }])
        expect(会话乙.读取起点组).toEqual([0])
    })
})
