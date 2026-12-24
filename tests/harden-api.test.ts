/**
 * 设置页写端点助手（`src/client/harden-api.ts`）的单元测试。
 *
 * `postJson` 是面板写回（配置、会话修复）的写请求出口：写围栏要求的自定义头与 JSON
 * content-type 由它一次给齐。这里用 `vi.stubGlobal('fetch', …)` 桩掉网络，验真打出去的
 * 方法、头与 body，以及失败时抛出的 error 暗号 / 状态码兜底。
 *
 * @module dsh-harden/tests/harden-api
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { postJson } from '../src/client/harden-api'

/** 一次 fetch 调用的记录。 */
interface Fetch调用 {
    url: string
    init: RequestInit
}

/** fetch 桩回的响应形状：被测函数只读 `status` 与 `json()`。 */
interface Fetch响应桩 {
    ok: boolean
    status: number
    json: () => Promise<unknown>
}

/** 造一份 fetch 桩：把每次调用记进 `调用组`，并回给定的响应。 */
function 造Fetch桩(调用组: Fetch调用[], 响应: Fetch响应桩): (url: string, init: RequestInit) => Promise<unknown> {
    return async (url: string, init: RequestInit) => {
        调用组.push({ url, init })

        return 响应
    }
}

afterEach(() => {
    vi.unstubAllGlobals()
})

describe('postJson', () => {
    it('打 POST 并带写围栏头', async () => {
        const 调用组: Fetch调用[] = []
        vi.stubGlobal('fetch', 造Fetch桩(调用组, { ok: true, status: 200, json: async () => ({ ok: true }) }))
        const 请求体 = { toolFailureGuard: true, networkRetryCount: 3 }

        await postJson('/api/dsh-harden/config', 请求体)

        expect(调用组).toHaveLength(1)
        expect(调用组[0].url).toBe('/api/dsh-harden/config')
        expect(调用组[0].init.method).toBe('POST')

        const headers = 调用组[0].init.headers as Record<string, string>
        expect(headers['x-dsh-harden']).toBe('1')
        expect(headers['content-type']).toContain('application/json')
        expect(调用组[0].init.body).toBe(JSON.stringify(请求体))
    })

    it('服务端 ok 不为 true 时抛它给的 error 暗号', async () => {
        vi.stubGlobal('fetch', 造Fetch桩([], {
            ok: true,
            status: 200,
            json: async () => ({ ok: false, error: 'api.writeFailed|x' }),
        }))

        await expect(postJson('/api/dsh-harden/config', {})).rejects.toThrow('api.writeFailed|x')
    })

    it('服务端没给 error 文本时抛 HTTP <状态码>', async () => {
        vi.stubGlobal('fetch', 造Fetch桩([], { ok: false, status: 500, json: async () => ({ ok: false }) }))

        await expect(postJson('/api/dsh-harden/config', {})).rejects.toThrow('HTTP 500')
    })
})
