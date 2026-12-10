import { readFile } from 'node:fs/promises'
import { compose } from './compose.ts'
import { createServer } from './http.ts'
import { log } from './log.ts'

const configPath = process.env.AIOPS_CONFIG ?? 'config/platform.json'
const {
  platform,
  role,
  host,
  port,
  internalToken,
  auth,
  allowActorHeader,
  secureCookies,
  modelProviders,
  models,
  agentMaxStepsFallback,
  notifications,
  notifier,
  dingtalkBot,
  dingtalkBotManager,
  redis,
} = await compose(configPath)

// worker 角色不监听端口，只消费队列；保留一个 ref 的定时器避免进程因其它定时器
// 都是 unref 而提前退出。
if (role === 'worker') {
  log.info('platform worker started', { config: configPath })
  const keepAlive = setInterval(() => undefined, 60_000)
  let stopping = false
  const shutdown = (signal: string): void => {
    if (stopping) return
    stopping = true
    log.info('platform worker shutting down', { signal })
    clearInterval(keepAlive)
    const force = setTimeout(() => {
      log.error('worker 优雅退出超时，强制结束')
      process.exit(1)
    }, 25_000)
    force.unref()
    void (async () => {
      try {
        // 先停止领取并等待运行中任务自然结束，超时后中止并标失败；
        // 真正挂死、来不及收尾的任务保留心跳记录，由其他副本的孤儿回收处理。
        await platform.shutdownTasks()
        await dingtalkBotManager.stop()
        await platform.close()
        await redis?.close()
      } catch (error) {
        log.error('关闭 worker 资源失败', { error })
      }
      clearTimeout(force)
      process.exit(0)
    })()
  }
  process.once('SIGTERM', () => shutdown('SIGTERM'))
  process.once('SIGINT', () => shutdown('SIGINT'))
} else {
  startHttp()
}

function startHttp(): void {
  // /metrics 不带鉴权保护时，至少不要对非回环地址开放。
  if (!process.env.AIOPS_METRICS_TOKEN?.trim() && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
    log.warn('AIOPS_METRICS_TOKEN 未设置：/metrics 对外匿名可读；生产或共享网络必须设置')
  }

  // 远程 DSH/浏览器接入走 HTTPS：证书和私钥必须同时提供，缺一个直接拒绝启动。
  const certFile = process.env.AIOPS_TLS_CERT_FILE?.trim()
  const keyFile = process.env.AIOPS_TLS_KEY_FILE?.trim()
  if (Boolean(certFile) !== Boolean(keyFile)) {
    log.error('TLS 配置不完整：AIOPS_TLS_CERT_FILE 和 AIOPS_TLS_KEY_FILE 必须同时设置')
    process.exit(1)
  }

  void (async () => {
    let tls: { cert: Buffer; key: Buffer } | undefined
    if (certFile && keyFile) {
      try {
        tls = { cert: await readFile(certFile), key: await readFile(keyFile) }
      } catch (error) {
        log.error('TLS 证书或私钥读取失败', { error })
        process.exit(1)
      }
    }

    const server = createServer(platform, {
      internalToken,
      ...(auth ? { auth } : {}),
      allowActorHeader,
      // HTTPS 部署自动给会话 Cookie 加 Secure。
      secureCookies: secureCookies || Boolean(tls),
      modelProviders,
      models,
      ...(agentMaxStepsFallback !== undefined ? { agentMaxStepsFallback } : {}),
      notifications,
      notifier,
      dingtalkBot,
      dingtalkBotManager,
      ...(redis ? { redis } : {}),
      ...(tls ? { tls } : {}),
    })
    server.listen(port, host, () => {
      log.info('platform listening', {
        host,
        port,
        scheme: tls ? 'https' : 'http',
        auth: Boolean(auth),
        role,
        config: configPath,
      })
    })

    // 容器停止时先停止接新请求，再关 MCP session 和 MySQL 连接池；25 秒后强制退出。
    let stopping = false
    function shutdown(signal: string): void {
      if (stopping) return
      stopping = true
      log.info('platform shutting down', { signal })
      const force = setTimeout(() => {
        log.error('优雅退出超时，强制结束')
        process.exit(1)
      }, 25_000)
      force.unref()
      // 任务收尾和 HTTP 关闭并行：HTTP 可能还有长轮询占着连接，不能等它关完才停任务。
      const drained = platform.shutdownTasks().catch((error) => {
        log.error('任务收尾失败', { error })
        return 0
      })
      server.closeIdleConnections()
      server.close((error) => {
        void (async () => {
          try {
            await drained
            await dingtalkBotManager.stop()
            await platform.close()
          } catch (closeError) {
            log.error('关闭平台资源失败', { error: closeError })
          }
          await redis?.close().catch((error) => log.warn('关闭 Redis 连接失败', { error }))
          clearTimeout(force)
          if (error) {
            log.error('HTTP server 关闭失败', { error })
            process.exit(1)
          }
          process.exit(0)
        })()
      })
    }

    process.once('SIGTERM', () => shutdown('SIGTERM'))
    process.once('SIGINT', () => shutdown('SIGINT'))
  })().catch((error) => {
    log.error('HTTP 服务启动失败', { error })
    process.exit(1)
  })
}