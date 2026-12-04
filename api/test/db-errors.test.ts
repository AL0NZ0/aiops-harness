import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isTransientDbError } from '../src/db-errors.ts'

test('识别 MySQL 故障切换和连接池打满为可重试错误', () => {
  for (const code of [
    'PROTOCOL_CONNECTION_LOST',
    'ECONNRESET',
    'ETIMEDOUT',
    'ER_CON_COUNT_ERROR',
    'ER_SERVER_SHUTDOWN',
    'ER_OPTION_PREVENTS_STATEMENT',
  ]) {
    assert.equal(isTransientDbError(Object.assign(new Error('x'), { code })), true, code)
  }
  // mysql2 的队列上限没有 code，只能按消息识别。
  assert.equal(isTransientDbError(new Error('Queue limit reached')), true)
  assert.equal(isTransientDbError(new Error('Pool is closed')), true)
  assert.equal(isTransientDbError(new Error('Server has gone away')), true)
  // 业务错误、普通异常和空值不能被误判成数据库故障。
  assert.equal(isTransientDbError(new Error('任务不存在')), false)
  assert.equal(isTransientDbError(Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' })), false)
  assert.equal(isTransientDbError(undefined), false)
  assert.equal(isTransientDbError('connection lost'), false)
})