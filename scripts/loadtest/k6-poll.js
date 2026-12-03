/**
 * 轮询基线压测：模拟一批已登录浏览器持续访问任务/审批列表。
 *
 * 用法：
 *   BASE_URL=http://127.0.0.1:8787 USERNAME=admin PASSWORD='***' VUS=200 DURATION=2m \
 *     k6 run scripts/loadtest/k6-poll.js
 *
 * 登录只在 setup 做一次，所有 VU 复用同一个会话 Cookie，重点压读取路径和 MySQL。
 * 登录接口本身有每 IP 限流，不要用几百个 VU 同时打 /api/auth/login；
 * 登录链路单独用个位数 VU 验证即可。
 *
 * 可选：
 *   INCLUDE_OVERVIEW=1  额外轮询 /api/overview
 *   POLL_SECONDS=5      每个 VU 每轮之间的等待秒数，默认 5
 */
import http from 'k6/http'
import { check, sleep } from 'k6'
import { Rate } from 'k6/metrics'

const BASE_URL = (__ENV.BASE_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '')
const VUS = Number(__ENV.VUS || 200)
const DURATION = __ENV.DURATION || '2m'
const POLL_SECONDS = Number(__ENV.POLL_SECONDS || 5)

export const options = {
  scenarios: {
    poll: {
      executor: 'constant-vus',
      vus: VUS,
      duration: DURATION,
      gracefulStop: '10s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<500'],
  },
}

const expected = new Rate('aiops_expected_status')

export function setup() {
  const username = __ENV.USERNAME
  const password = __ENV.PASSWORD
  if (!username || !password) throw new Error('需要 USERNAME / PASSWORD 环境变量')
  const response = http.post(
    `${BASE_URL}/api/auth/login`,
    JSON.stringify({ username, password }),
    { headers: { 'content-type': 'application/json' } },
  )
  if (response.status !== 200) throw new Error(`登录失败: ${response.status} ${response.body}`)
  const cookie = response.cookies.aiops_session?.[0]?.value
  if (!cookie) throw new Error('登录响应没有 aiops_session Cookie')
  let csrfToken = ''
  try {
    csrfToken = JSON.parse(response.body).csrfToken || ''
  } catch {
    // 登录响应不是 JSON 时由后续请求直接暴露，不必在这里中断。
  }
  return { cookie: `aiops_session=${cookie}`, csrfToken }
}

export default function (data) {
  const headers = { cookie: data.cookie }
  const paths = ['/api/approvals?status=pending&limit=1', '/api/tasks?limit=20&offset=0']
  if (__ENV.INCLUDE_OVERVIEW === '1') paths.push('/api/overview')
  for (const path of paths) {
    const response = http.get(`${BASE_URL}${path}`, {
      headers,
      tags: { endpoint: path.split('?')[0] },
    })
    expected.add(response.status >= 200 && response.status < 400)
    check(response, { 'status 200/304': (item) => item.status === 200 || item.status === 304 })
  }
  sleep(POLL_SECONDS)
}