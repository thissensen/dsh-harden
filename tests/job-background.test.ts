/**
 * 工具 `job_background`（`src/host/job-background.ts`）的接线测试。
 *
 * **为什么不导出私有函数。** `validateArgs` 与 `resolveWorkdir` 全仓各只有一处引用，为了测试
 * 把它们导出等于把内部实现变成对外承诺。这里改走真实入口：`mountJobBackground` → 假 ctx 的
 * `inject` 立刻同步回调 → 从假 `tools.register` 捕获 definition → 直接
 * `await definition.execute(args, exec)`；参数校验与 workdir 解析因此都是被真实执行的。
 *
 * **为什么假 `register` 只收一个参数。** 0.3.0 起平台只收 definition，多传的第二参被静默丢弃
 * （`.harness/05-坑册.md` 坑 48）；假函数若还按两参写，测出来的就是旧平台的形状。
 *
 * `defineTool` 的产物 `execute` 直接可调、入参形状就是 `(args, exec)`（已用探针核实）。
 *
 * @module dsh-harden/tests/job-background
 */

import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SandboxPreparationError, SandboxUnavailableError } from '@deepseek-ai/dsh-sandbox'
import { mountJobBackground } from '../src/host/job-background.js'
import type { Ctx, Logger } from '../src/host/types.js'

/** 假会话头里的 cwd：用平台自己的路径解析算出来，Windows 与 Linux 上都成立。 */
const 会话工作区 = resolve('dsh-harden-tests', '会话工作区')

/** 假 agent 的 id（断言 job owner 用）。 */
const 代理ID = 'agent-1'

/** 假 `jobs.start` 返回的 job id。 */
const 任务ID = 'job_background-1'

/** `shell.resolve` 收到的请求里本测试断言用到的字段（字段名对齐平台）。 */
interface 请求记录 {
    command: string
    workdir?: string
    timeoutMs?: number
    onExpiry?: 'kill' | 'none'
}

/** `jobs.start` 收到的 spec 里本测试断言用到的字段。 */
interface 任务记录 {
    kind: string
    label: string
    description?: string
    owner?: string
    /** job hooks：平台 registry 会调 `run()`，用例自己调才能拿到 `done`。 */
    run(): { done: Promise<{ status: string; detail?: string; exitCode?: number }> }
}

/** `defineTool` 产物里本测试用到的面。 */
interface 工具定义面 {
    execute(args: unknown, exec: unknown): Promise<{ kind: string; jobId: string }>
}

/** `execute` 的 `exec` 参数（形状对齐平台，只给本工具读的那几个字段）。 */
interface 执行环境 {
    agent: { id: string; session: { header: { cwd: string } } }
    signal: AbortSignal
    callId: string
}

/** 一次 `tools.restrict` 的调用：收到的过滤面 + 它返回的 disposer 被调用过几次。 */
interface 收窄记录 {
    readonly deny: readonly string[] | undefined
    撤销次数: number
}

/** 假 agent：只带 id 与 agent 作用域上下文（`get('tools')` 回同一份假 tools）。 */
interface 假代理 {
    readonly id: string
    readonly ctx: { get<T>(name: string): T | undefined }
}

/** 假宿主：注入立刻回调，服务按名现取，注册、收窄与事件都记账。 */
interface 假宿主 {
    readonly 依赖记录组: (readonly string[])[]
    readonly 请求记录组: 请求记录[]
    readonly 任务记录组: 任务记录[]
    readonly 注册组: 工具定义面[]
    /** 每次 `register` 收到的实参个数：平台只收一个参数，多传的照样被静默丢弃。 */
    readonly 注册实参个数组: number[]
    /** 每次 `restrict` 的调用记录（含返回的 disposer 被撤销几次）。 */
    readonly 收窄记录组: 收窄记录[]
    /** 假注册表里的活跃 agent（用例可增删）。 */
    readonly 代理组: 假代理[]
    readonly 警告组: string[]
    /** `ctx.effect` 注册时当场跑出来的清理函数（插件卸载时按注册顺序调）。 */
    readonly 卸载组: (() => void)[]
    造代理(标识: string): 假代理
    /** 派发一条 `agent/created`（平台语义：新建 agent 后同步跑一遍监听器）；载荷原样给，用例可造残缺形状。 */
    派发创建(载荷: unknown): void
    /** 派发一条 `settings/document-updated`（设置页改完开关后的重挂信号）。 */
    派发设置更新(): void
}

/** 假进程的落定结果：给了就让假 `shell.execute` 回一个已落定的进程句柄。 */
interface 假进程结果 {
    status: 'completed' | 'killed'
    exitCode: number | null
    signal?: string | null
}

/** 造一次工具调用的执行环境。 */
function 造执行环境(): 执行环境 {
    return {
        agent: { id: 代理ID, session: { header: { cwd: 会话工作区 } } },
        signal: new AbortController().signal,
        callId: 'call-1',
    }
}

/**
 * 挂一遍工具并返回各项记账。
 *
 * @param 是否启用 - 现取现解的开关判定（用例可随时翻转）。
 * @param 启动错误 - 假 `shell.execute` 抛出的错误；不给就抛「不该被调用」的哨兵。
 * @param 收窄错误 - 假 `tools.restrict` 抛出的错误（验「监听器不抛」那条）。
 * @param 已有代理数 - 挂载**之前**就在注册表里的 agent 数（验「挂载即收窄」）。
 * @param 进程结果 - 给了就让假 `shell.execute` 回一个已落定的进程句柄（终态用例用）；不给就按 `启动错误` 抛。
 */
function 造宿主(是否启用: () => boolean, 启动错误?: Error, 收窄错误?: Error, 已有代理数 = 0, 进程结果?: 假进程结果): 假宿主 {
    const 依赖记录组: (readonly string[])[] = []
    const 请求记录组: 请求记录[] = []
    const 任务记录组: 任务记录[] = []
    const 注册组: 工具定义面[] = []
    const 注册实参个数组: number[] = []
    const 收窄记录组: 收窄记录[] = []
    const 代理组: 假代理[] = []
    const 警告组: string[] = []
    const 卸载组: (() => void)[] = []
    const 监听器组 = new Map<string, (...args: unknown[]) => unknown>()

    // 假 shell：resolve 记账后原样回抛——工具只消费 resolve 的结果，本测试也只断言那个入参。
    const 假shell = {
        sandboxMode: undefined,
        resolve(request: 请求记录): 请求记录 {
            请求记录组.push(request)
            return { ...request }
        },
        execute: async (): Promise<unknown> => {
            if (进程结果 === undefined) {
                throw 启动错误 ?? new Error('本测试只验到 resolve 为止：shell.execute 不该被调用')
            }

            return {
                status: 进程结果.status,
                exitCode: 进程结果.exitCode,
                signal: 进程结果.signal ?? null,
                done: Promise.resolve(),
                kill: (): boolean => true,
            }
        },
    }

    const 假jobs = {
        start(spec: 任务记录): string {
            任务记录组.push(spec)
            return 任务ID
        },
    }

    // 平台只收一个参数：用 rest 收下全部实参，个数本身就是要断言的事实。
    const 假tools = {
        register(...实参组: unknown[]): void {
            注册实参个数组.push(实参组.length)
            注册组.push(实参组[0] as 工具定义面)
        },
        restrict(过滤器: { deny?: readonly string[] }): () => void {
            if (收窄错误 !== undefined) throw 收窄错误

            const 记录: 收窄记录 = { deny: 过滤器.deny, 撤销次数: 0 }
            收窄记录组.push(记录)

            return (): void => {
                记录.撤销次数 += 1
            }
        },
    }

    const 假agents = {
        list: (): 假代理[] => 代理组,
    }

    /** 造一个假代理：`ctx.get('tools')` 回同一份假 tools（restrict 只能在 agent 作用域里调）。 */
    function 造代理(标识: string): 假代理 {
        return {
            id: 标识,
            ctx: {
                get<T>(name: string): T | undefined {
                    const 服务 = name === 'tools' ? 假tools : undefined
                    return 服务 as T | undefined
                },
            },
        }
    }

    for (let index = 0; index < 已有代理数; index += 1) 代理组.push(造代理(`已有-${index + 1}`))

    const 服务表: Record<string, unknown> = {
        shell: 假shell,
        jobs: 假jobs,
        tools: 假tools,
        agents: 假agents,
    }

    // 外层与内层两个假上下文共用同一套服务取用、注入回调与事件记账。
    const 工具上下文: Ctx = {
        get<T>(name: string): T | undefined {
            return 服务表[name] as T | undefined
        },
        on(事件名: string, 监听器: (...args: unknown[]) => unknown): void {
            监听器组.set(事件名, 监听器)
        },
        inject(依赖组: readonly string[], callback: (ctx: Ctx) => void): void {
            依赖记录组.push(依赖组)
            callback(工具上下文)
        },
        effect(执行函数: () => () => void): void {
            卸载组.push(执行函数())
        },
    }

    const 日志: Logger = {
        info() {},
        warn(消息: string) {
            警告组.push(消息)
        },
        error() {},
    }
    const 上下文: Ctx = { logger: 日志, ...工具上下文 }

    mountJobBackground(上下文, 日志, 是否启用)

    return {
        依赖记录组,
        请求记录组,
        任务记录组,
        注册组,
        注册实参个数组,
        收窄记录组,
        代理组,
        警告组,
        卸载组,
        造代理,
        派发创建: (载荷) => {
            监听器组.get('agent/created')?.(载荷)
        },
        派发设置更新: () => {
            监听器组.get('settings/document-updated')?.()
        },
    }
}

describe('参数校验', () => {
    it('command 空串或全空白被拒，且不启动 job', async () => {
        const 宿主 = 造宿主(() => true)
        const 定义 = 宿主.注册组[0]

        await expect(定义.execute({ command: '' }, 造执行环境()))
            .rejects.toThrow('command 不能为空字符串')
        await expect(定义.execute({ command: '   ' }, 造执行环境()))
            .rejects.toThrow('command 不能为空字符串')

        expect(宿主.任务记录组.length).toBe(0)
    })

    it('description 空串被拒，且不启动 job', async () => {
        const 宿主 = 造宿主(() => true)

        await expect(
            宿主.注册组[0].execute({ command: 'echo hi', description: '' }, 造执行环境()),
        ).rejects.toThrow('description 不能为空字符串')

        expect(宿主.任务记录组.length).toBe(0)
    })

    it('timeoutMs 为 0 或负数被拒，且不启动 job', async () => {
        const 宿主 = 造宿主(() => true)
        const 定义 = 宿主.注册组[0]

        await expect(
            定义.execute({ command: 'echo hi', timeoutMs: 0 }, 造执行环境()),
        ).rejects.toThrow('timeoutMs 必须是正数')
        await expect(
            定义.execute({ command: 'echo hi', timeoutMs: -1 }, 造执行环境()),
        ).rejects.toThrow('timeoutMs 必须是正数')

        expect(宿主.任务记录组.length).toBe(0)
    })

    it('timeoutMs 为 NaN / Infinity 被拒（平台参数层先拦下）', async () => {
        const 宿主 = 造宿主(() => true)
        const 定义 = 宿主.注册组[0]

        await expect(
            定义.execute({ command: 'echo hi', timeoutMs: Number.NaN }, 造执行环境()),
        ).rejects.toThrow()
        await expect(
            定义.execute({ command: 'echo hi', timeoutMs: Number.POSITIVE_INFINITY }, 造执行环境()),
        ).rejects.toThrow()

        expect(宿主.任务记录组.length).toBe(0)
    })
})

describe('workdir 解析', () => {
    it('不给 workdir 时用会话头 cwd', async () => {
        const 宿主 = 造宿主(() => true)

        await 宿主.注册组[0].execute({ command: 'echo hi' }, 造执行环境())

        expect(宿主.请求记录组[0].workdir).toBe(会话工作区)
    })

    it('相对路径相对会话头 cwd 解析成绝对路径', async () => {
        const 宿主 = 造宿主(() => true)

        await 宿主.注册组[0].execute({ command: 'echo hi', workdir: '日志目录' }, 造执行环境())

        expect(宿主.请求记录组[0].workdir).toBe(resolve(会话工作区, '日志目录'))
    })

    it('绝对路径原样传下去', async () => {
        const 宿主 = 造宿主(() => true)
        const 另一种工作区 = resolve(会话工作区, '..', '另一个工作区')

        await 宿主.注册组[0].execute({ command: 'echo hi', workdir: 另一种工作区 }, 造执行环境())

        expect(宿主.请求记录组[0].workdir).toBe(另一种工作区)
    })
})

describe('timeoutMs 与 onExpiry', () => {
    it('给了 timeoutMs → kill', async () => {
        const 宿主 = 造宿主(() => true)

        await 宿主.注册组[0].execute({ command: 'echo hi', timeoutMs: 1000 }, 造执行环境())

        expect(宿主.请求记录组[0].timeoutMs).toBe(1000)
        expect(宿主.请求记录组[0].onExpiry).toBe('kill')
    })

    it('没给 timeoutMs → none，且请求里根本不带这个字段', async () => {
        const 宿主 = 造宿主(() => true)

        await 宿主.注册组[0].execute({ command: 'echo hi' }, 造执行环境())

        expect(宿主.请求记录组[0].onExpiry).toBe('none')
        expect(Object.hasOwn(宿主.请求记录组[0], 'timeoutMs')).toBe(false)
    })
})

describe('正常路径', () => {
    it('返回 background 与 jobId，job 带上 kind / owner / label', async () => {
        const 宿主 = 造宿主(() => true)

        const 结果 = await 宿主.注册组[0].execute(
            { command: 'echo hi', description: '跑个命令' },
            造执行环境(),
        )

        expect(结果).toEqual({ kind: 'background', jobId: 任务ID })
        expect(宿主.依赖记录组[0]).toEqual(['shell', 'jobs', 'tools', 'agents'])
        expect(宿主.任务记录组[0].kind).toBe('job_background')
        expect(宿主.任务记录组[0].owner).toBe(代理ID)
        expect(宿主.任务记录组[0].label).toBe('echo hi')
        expect(宿主.任务记录组[0].description).toBe('跑个命令')
    })

    it('没给 description 时 label 仍是命令原文（不截断）', async () => {
        const 宿主 = 造宿主(() => true)
        const 长命令 = 'x'.repeat(70)

        await 宿主.注册组[0].execute({ command: 长命令 }, 造执行环境())

        expect(宿主.任务记录组[0].label).toBe(长命令)
        expect(Object.hasOwn(宿主.任务记录组[0], 'description')).toBe(false)
    })

    it('spec 不带 outputLimitBytes（截断交给通知内联与读取两档边界）', async () => {
        const 宿主 = 造宿主(() => true)

        await 宿主.注册组[0].execute({ command: 'echo hi' }, 造执行环境())

        expect(Object.hasOwn(宿主.任务记录组[0], 'outputLimitBytes')).toBe(false)
    })

    it('给了 description 时进 spec.description；不给时 spec 不带这个字段', async () => {
        const 有描述 = 造宿主(() => true)
        const 没描述 = 造宿主(() => true)

        await 有描述.注册组[0].execute({ command: 'echo hi', description: '回显一行' }, 造执行环境())
        await 没描述.注册组[0].execute({ command: 'echo hi' }, 造执行环境())

        expect(有描述.任务记录组[0].description).toBe('回显一行')
        expect(Object.hasOwn(没描述.任务记录组[0], 'description')).toBe(false)
    })

    it('给了 description 时 label 仍是命令原文，70 字以上的长命令不截断（对齐上游）', async () => {
        const 宿主 = 造宿主(() => true)
        const 长命令 = `echo ${'长参数'.repeat(30)}`

        expect(长命令.length).toBeGreaterThan(70)
        await 宿主.注册组[0].execute({ command: 长命令, description: '打印一长串参数' }, 造执行环境())

        expect(宿主.任务记录组[0].label).toBe(长命令)
        expect(宿主.任务记录组[0].description).toBe('打印一长串参数')
    })
})

describe('后台进程的终态', () => {
    it('completed 终态带 exitCode：非零退出仍是 completed，退出码同时进 detail', async () => {
        const 宿主 = 造宿主(() => true, undefined, undefined, 0, { status: 'completed', exitCode: 3 })

        await 宿主.注册组[0].execute({ command: 'exit 3' }, 造执行环境())
        const 终态 = await 宿主.任务记录组[0].run().done

        expect(终态.status).toBe('completed')
        expect(终态.exitCode).toBe(3)
        expect(终态.detail).toBe('exit code: 3')
    })

    it('进程的 exitCode 为 null 时终态 exitCode 记 0', async () => {
        const 宿主 = 造宿主(() => true, undefined, undefined, 0, { status: 'completed', exitCode: null })

        await 宿主.注册组[0].execute({ command: 'echo hi' }, 造执行环境())
        const 终态 = await 宿主.任务记录组[0].run().done

        expect(终态.exitCode).toBe(0)
        expect(终态.detail).toBe('exit code: 0')
    })

    it('killed 终态不带 exitCode（只有 completed 分支带）', async () => {
        const 宿主 = 造宿主(() => true, undefined, undefined, 0, { status: 'killed', exitCode: null, signal: 'SIGTERM' })

        await 宿主.注册组[0].execute({ command: 'sleep 999' }, 造执行环境())
        const 终态 = await 宿主.任务记录组[0].run().done

        expect(终态.status).toBe('killed')
        expect(终态.detail).toBe('signal: SIGTERM')
        expect(Object.hasOwn(终态, 'exitCode')).toBe(false)
    })
})

describe('启动失败的终态明细', () => {
    it('沙箱不可用的 code 换成中文说明，原文不进终态', async () => {
        // 平台真实抛的就是这个类（原文长达数百字符），顺带证明按 code 的路由吃得下它的子类。
        const 宿主 = 造宿主(() => true, new SandboxUnavailableError('workspace-write'))

        await 宿主.注册组[0].execute({ command: 'echo hi' }, 造执行环境())
        const 终态 = await 宿主.任务记录组[0].run().done

        expect(终态.status).toBe('failed')
        expect(终态.detail).toBe('沙箱不可用：本机没有可用的沙箱后端，命令未执行（SANDBOX_UNAVAILABLE）')
    })

    it('沙箱准备失败的 code 换成中文终态', async () => {
        const 宿主 = 造宿主(() => true, new SandboxPreparationError('private temp dir setup failed', 'SANDBOX_PREPARATION_FAILED'))

        await 宿主.注册组[0].execute({ command: 'echo hi' }, 造执行环境())
        const 终态 = await 宿主.任务记录组[0].run().done

        expect(终态.status).toBe('failed')
        expect(终态.detail).toBe('沙箱准备失败：本机沙箱后端没能准备好受限进程所需的宿主状态，命令未执行（SANDBOX_PREPARATION_FAILED）')
    })

    it('宿主临时目录落在工作区内的 code 单列一条中文终态', async () => {
        const 宿主 = 造宿主(() => true, new SandboxPreparationError('temp root lies inside the workspace', 'SANDBOX_INVALID_TEMP_ROOT'))

        await 宿主.注册组[0].execute({ command: 'echo hi' }, 造执行环境())
        const 终态 = await 宿主.任务记录组[0].run().done

        expect(终态.status).toBe('failed')
        expect(终态.detail).toBe('沙箱临时目录不可用：宿主临时目录落在工作区内，命令未执行（SANDBOX_INVALID_TEMP_ROOT）')
    })

    it('rc.1 运行时的 SANDBOX_UNSUPPORTED_POLICY 仍按码换中文（桌面端还在 rc.1）', async () => {
        // rc.2 的沙箱包已删这条码，但桌面端内嵌运行时仍是 rc.1、仍会抛它；按字段路由，构造等价错误即可。
        const 旧码错误 = Object.assign(new Error('sandbox policy unsupported'), { code: 'SANDBOX_UNSUPPORTED_POLICY' })
        const 宿主 = 造宿主(() => true, 旧码错误)

        await 宿主.注册组[0].execute({ command: 'echo hi' }, 造执行环境())
        const 终态 = await 宿主.任务记录组[0].run().done

        expect(终态.status).toBe('failed')
        expect(终态.detail).toBe('沙箱拒绝这条权限组合：当前部署不支持请求的策略，命令未执行（SANDBOX_UNSUPPORTED_POLICY）')
    })

    it('不认识的错误沿用原文', async () => {
        const 宿主 = 造宿主(() => true, new Error('spawn ENOENT'))

        await 宿主.注册组[0].execute({ command: 'echo hi' }, 造执行环境())
        const 终态 = await 宿主.任务记录组[0].run().done

        expect(终态.status).toBe('failed')
        expect(终态.detail).toBe('spawn ENOENT')
    })
})

describe('设置开关（按 agent 收窄工具）', () => {
    it('关着挂载：注册表里已有的 agent 逐个被收窄一次，过滤面只有本工具', () => {
        const 宿主 = 造宿主(() => false, undefined, undefined, 2)

        expect(宿主.收窄记录组.length).toBe(2)
        for (const 记录 of 宿主.收窄记录组) expect(记录.deny).toEqual(['job_background'])
    })

    it('关着挂载后新建 agent：agent/created 补挂一次收窄', () => {
        const 宿主 = 造宿主(() => false)
        const 新代理 = 宿主.造代理('新 agent')

        宿主.代理组.push(新代理)
        宿主.派发创建({ agent: 新代理 })

        expect(宿主.收窄记录组.length).toBe(1)
        expect(宿主.收窄记录组[0].deny).toEqual(['job_background'])
    })

    it('开着挂载：一个 agent 都不收窄，工具照常注册', () => {
        const 宿主 = 造宿主(() => true, undefined, undefined, 2)

        expect(宿主.收窄记录组).toEqual([])
        expect(宿主.注册组.length).toBe(1)
    })

    it('关→开：撤销收窄（disposer 被调用），之后不再新增收窄', () => {
        let 启用中 = false
        const 宿主 = 造宿主(() => 启用中, undefined, undefined, 1)

        expect(宿主.收窄记录组.length).toBe(1)

        启用中 = true
        宿主.派发设置更新()

        expect(宿主.收窄记录组[0].撤销次数).toBe(1)
        expect(宿主.收窄记录组.length).toBe(1)
    })

    it('开→关：全量重挂；重复触发后每个 agent 上仍只有一条生效的收窄', () => {
        let 启用中 = true
        const 宿主 = 造宿主(() => 启用中, undefined, undefined, 2)

        expect(宿主.收窄记录组).toEqual([])

        启用中 = false
        宿主.派发设置更新()

        expect(宿主.收窄记录组.length).toBe(2)

        // 重复触发：先撤后加（不靠「已 deny 就跳过」的记账），最终仍是每 agent 一条生效。
        宿主.派发设置更新()

        const 生效组 = 宿主.收窄记录组.filter((记录) => 记录.撤销次数 === 0)
        expect(生效组.length).toBe(2)
        expect(宿主.收窄记录组.slice(0, 2).map((记录) => 记录.撤销次数)).toEqual([1, 1])
    })

    it('插件卸载时把已有收窄全部撤销（disposer 挂在 agent 作用域上，不随卸载失效）', () => {
        const 宿主 = 造宿主(() => false, undefined, undefined, 2)

        expect(宿主.收窄记录组.map((记录) => 记录.撤销次数)).toEqual([0, 0])
        expect(宿主.卸载组.length).toBe(1)

        for (const 清理 of 宿主.卸载组) 清理()

        // 不撤的话旧 deny 会留到 agent 销毁：热重载后新实例的账本里没有这笔，无从收拾。
        expect(宿主.收窄记录组.map((记录) => 记录.撤销次数)).toEqual([1, 1])
    })

    it('restrict 抛错不外泄：挂载与 agent/created 都不抛，各只 warn 一行', () => {
        const 宿主 = 造宿主(() => false, undefined, new Error('restrict 只能在 agent 作用域里调'), 1)
        const 新代理 = 宿主.造代理('新 agent')

        宿主.代理组.push(新代理)
        expect(() => 宿主.派发创建({ agent: 新代理 })).not.toThrow()

        expect(宿主.警告组.length).toBe(2)
        for (const 行 of 宿主.警告组) expect(行).toContain('收窄失败')
    })

    it('agent/created 载荷缺 agent 时不抛（serial 事件，监听器抛错 = 建不出 agent）', () => {
        const 宿主 = 造宿主(() => false)

        // 载荷形状由平台给，认不出就跳过：这里直接派一条空载荷。
        expect(() => 宿主.派发创建({})).not.toThrow()

        expect(宿主.收窄记录组).toEqual([])
        expect(宿主.警告组).toEqual([])
    })

    it('全程只注册一次，且 register 只收到一个实参', () => {
        const 宿主 = 造宿主(() => true, undefined, undefined, 1)

        宿主.派发设置更新()
        宿主.派发设置更新()

        expect(宿主.注册组.length).toBe(1)
        expect(宿主.注册实参个数组).toEqual([1])
    })

    it('关掉后直调 execute 被自守拦下，不起 job', async () => {
        const 宿主 = 造宿主(() => false)

        // 平台侧的 deny 收窄只在 agent 作用域生效；绕开派发直调这一层必须由工具自己拦。
        await expect(宿主.注册组[0].execute({ command: 'echo hi' }, 造执行环境()))
            .rejects.toThrow('job_background 已在设置里关闭')

        expect(宿主.任务记录组.length).toBe(0)
        expect(宿主.请求记录组.length).toBe(0)
    })
})
