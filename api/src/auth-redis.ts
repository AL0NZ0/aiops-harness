import type { AuthCacheInvalidation, AuthService } from './auth.ts'
import { log } from './log.ts'
import type { RedisCoordinator } from './redis.ts'

/**
 * 会话/API key 吊销的跨副本广播。只发 hash/id，不发明文凭据；
 * 发布失败不影响本地吊销，其他副本最多在会话缓存 TTL（默认 3 秒）内看到旧状态。
 */
export function publishAuthInvalidation(redis: RedisCoordinator, change: AuthCacheInvalidation): void {
  void redis.publish('auth:invalidate', JSON.stringify(change)).catch((error) => {
    redis.recordFallback('auth_invalidation')
    log.warn('会话吊销广播失败', { error })
  })
}

/** 每个副本订阅同一个频道，收到后只清本进程缓存，不再转发，避免回环。 */
export async function subscribeAuthInvalidation(service: AuthService, redis: RedisCoordinator): Promise<void> {
  await redis.subscribe('auth:invalidate', (message) => {
    try {
      service.applyRemoteInvalidation(JSON.parse(message))
    } catch (error) {
      log.warn('会话吊销广播内容不合法', { error })
    }
  })
}