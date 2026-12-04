import { log } from './log.ts'
import type { Store } from './store.ts'

/**
 * 后台任务选主：通过存储层租约保证同一时刻只有一个副本执行探测和告警类后台任务。
 * 租约过期后其他副本可以接管；持有者按 renewMs 续约。
 */
export class LeaderElector {
  private leader = false
  private stopping = false
  private timer: ReturnType<typeof setInterval> | undefined

  constructor(
    private readonly store: Store,
    private readonly name: string,
    private readonly owner: string,
    private readonly ttlMs = 30_000,
    private readonly renewMs = 10_000,
  ) {}

  async start(): Promise<void> {
    await this.renew()
    this.timer = setInterval(() => {
      void this.renew()
    }, this.renewMs)
    this.timer.unref?.()
  }

  isLeader(): boolean {
    return this.leader
  }

  async stop(): Promise<void> {
    this.stopping = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    this.leader = false
  }

  private async renew(): Promise<void> {
    if (this.stopping) return
    try {
      const leader = await this.store.tryAcquireLease(this.name, this.owner, this.ttlMs)
      if (leader !== this.leader) {
        log.info(leader ? '已获得后台任务租约' : '后台任务租约由其他副本持有', { lease: this.name })
      }
      this.leader = leader
    } catch (error) {
      // 数据库瞬时不可用时放弃主身份，避免多个副本同时以为自己选主成功。
      if (this.leader) log.warn('后台任务租约续约失败，暂时放弃主身份', { lease: this.name, error })
      this.leader = false
    }
  }
}