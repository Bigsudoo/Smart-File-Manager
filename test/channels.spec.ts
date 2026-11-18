/** IPC 通道映射：与 OAS 路径一致、参数必须完整（ADR-001 决策四）。 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { OAS_PATHS, buildChannel, channelTemplate } from '../src/ipc/channels.ts'
import { INVOKE_CHANNEL } from '../src/main/routes.ts'

describe('channels', () => {
  it('通道名 = OAS 路径去掉前导斜杠', () => {
    assert.equal(channelTemplate('startScan'), 'v1/tasks/{taskId}/scan')
    assert.equal(channelTemplate('patchProposals'), 'v1/tasks/{taskId}/proposals')
    assert.equal(channelTemplate('getHealth'), 'v1/health')
  })

  it('路径参数被正确替换', () => {
    assert.equal(buildChannel('startScan', { taskId: 'abc' }), 'v1/tasks/abc/scan')
    assert.equal(buildChannel('getExecution', { taskId: 't1', executionId: 'e1' }), 'v1/tasks/t1/executions/e1')
  })

  it('缺少参数时报错，不生成半截通道', () => {
    assert.throws(() => buildChannel('startScan', {}), /缺少路径参数/)
  })

  it('所有路径以 /v1/ 开头', () => {
    for (const path of Object.values(OAS_PATHS)) {
      assert.ok(path.startsWith('/v1/'), path)
    }
  })

  it('preload 里的通道名与 routes 常量一致', async () => {
    // sandbox 化的 preload 不能 require 本地模块，通道名只能写字面量，用契约测试兜住漂移。
    const source = await readFile(new URL('../src/main/preload.ts', import.meta.url), 'utf8')
    assert.ok(source.includes(`'${INVOKE_CHANNEL}'`), `preload.ts 缺少通道名字面量 ${INVOKE_CHANNEL}`)
  })
})
