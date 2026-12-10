import assert from 'node:assert/strict'
import { test } from 'node:test'
import { orphanReaperIntervalMs, resolveAgentLimits } from '../src/compose.ts'

test('provider 模式没有 model 配置时，环境变量提供步骤上限和输出截断', () => {
  assert.deepEqual(resolveAgentLimits({}, { AIOPS_MODEL_MAX_STEPS: '15', AIOPS_MODEL_TOOL_OUTPUT_CHARS: '20000' }), {
    maxSteps: 15,
    toolOutputChars: 20000,
  })
})

test('模型配置里的值优先于环境变量', () => {
  assert.deepEqual(
    resolveAgentLimits(
      { maxSteps: 6, toolOutputChars: 8_000 },
      { AIOPS_MODEL_MAX_STEPS: '15', AIOPS_MODEL_TOOL_OUTPUT_CHARS: '20000' },
    ),
    { maxSteps: 6, toolOutputChars: 8_000 },
  )
})

test('环境变量 0 表示不限制步骤，和页面配置语义一致', () => {
  assert.deepEqual(resolveAgentLimits({}, { AIOPS_MODEL_MAX_STEPS: '0' }), { maxSteps: 0 })
})

test('环境变量缺失或非法时不下发，由 Platform 用默认值', () => {
  assert.deepEqual(resolveAgentLimits({}, {}), {})
  assert.deepEqual(resolveAgentLimits({}, { AIOPS_MODEL_MAX_STEPS: '-1', AIOPS_MODEL_TOOL_OUTPUT_CHARS: 'abc' }), {})
  assert.deepEqual(resolveAgentLimits({}, { AIOPS_MODEL_MAX_STEPS: '  ' }), {})
})

test('孤儿回收定时器只由持久化队列决定，api 角色当主也必须挂', () => {
  // 角色参数已经从判断里去掉：这里锁住“不看角色”的语义，防止再把 api 排除掉。
  assert.equal(orphanReaperIntervalMs(true, '15000'), 15_000)
  assert.equal(orphanReaperIntervalMs(true, undefined), 15_000)
  assert.equal(orphanReaperIntervalMs(true, '2000'), 5_000)
  assert.equal(orphanReaperIntervalMs(false, '15000'), undefined)
  assert.equal(orphanReaperIntervalMs(true, '0'), undefined)
  assert.equal(orphanReaperIntervalMs(true, '-1'), undefined)
  assert.equal(orphanReaperIntervalMs(true, 'abc'), undefined)
})
