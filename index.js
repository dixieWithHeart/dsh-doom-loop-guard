/**
 * 推理死循环防护 —— 装配层。
 *
 * 一条能力：实时监听 reasoning 增量，命中阈值后注入收敛提醒（顾问式，不打断），
 * 并把每次命中写入防护记录（src/events.js），设置页可查。
 *
 * 装配纪律（模板同款）：
 *   1. 可选服务判断存在性，缺一个不能把其他注册一起带走
 *   2. 所有注册放进 ctx.effect 并返回清理函数
 *   3. 工具注册 try/catch：宿主注册失败是静默的
 *   4. 不做“enabled=false 就 apply 早退”：工具与路由要始终可用
 *
 * @module dsh-doom-loop-guard
 */

import { VERSION } from './src/constants.js'
import { backfillTitles, createEventStore } from './src/events.js'
import { attachLive } from './src/live.js'
import { createNotifier } from './src/notify.js'
import { createPressureProjection } from './src/pressure.js'
import { createRoutes } from './src/routes.js'
import { loadSettings, resolveOptions, saveSettings, settingsPath } from './src/settings.js'
import { createSoundPlayer } from './src/sound.js'

/** Loader identity，与 cordis.patch.yml 的行 id 一致。 */
export const name = 'dsh-doom-loop-guard'

/** 必需服务：会话投影 + agent 注册表（后者缺失时截断降级为提醒）。 */
export const inject = ['sessionProjections', 'agents']

export function apply (ctx, config) {
  const log = ctx.logger('doom-loop-guard')
  let options = loadSettings(log, resolveOptions(config))
  if (!options.enabled) log.info('实时预警已在设置中关闭')

  // ── 上下文压力投影 ──────────────────────────────────────────────────────
  const projections = typeof ctx.sessionProjections?.register === 'function' ? ctx.sessionProjections : null
  if (projections) {
    ctx.effect(() => projections.register(createPressureProjection()))
  } else {
    log.warn('sessionProjections 不可用：上下文关联敏感度关闭，阈值固定')
  }

  // ── 实时预警与音效 ──────────────────────────────────────────────────────
  const sound = createSoundPlayer(log)
  const notifier = createNotifier(log)
  const eventStore = createEventStore(log)
  ctx.effect(() => () => { sound.dispose(); notifier.dispose() })
  ctx.effect(() => () => eventStore.dispose())
  ctx.effect(() => attachLive(ctx, () => options, log, projections, sound, eventStore, notifier))

  // 历史记录回填会话标题：旧记录只有 sessionId（title 为空），
  // 用宿主 sessionQuery 按 id 折叠最新标题（live 与离线会话都支持）。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['sessionQuery'], (qctx) => {
      const query = qctx && (qctx.sessionQuery ?? (typeof qctx.get === 'function' ? qctx.get('sessionQuery') : undefined))
      if (!query || typeof query.readTitleSnapshots !== 'function') return
      qctx.effect(() => {
        backfillTitles(eventStore, query, log).catch((error) => {
          log.warn(`event title backfill failed: ${error instanceof Error ? error.message : String(error)}`)
        })
        return () => {}
      }, 'dsh-doom-loop-guard-title-backfill')
    })
  }

  // ── HTTP 路由 ───────────────────────────────────────────────────────────
  if (typeof ctx.inject !== 'function') {
    log.warn('webServer 不可用：报告路由未注册')
  } else {
    ctx.inject(['webServer'], (wctx) => {
      if (!wctx || !wctx.webServer) {
        log.warn('webServer 服务未就绪：报告路由未注册')
        return
      }
      wctx.effect(() => {
        const routes = createRoutes({
          getOptions: () => options,
          setOptions: (next) => { options = next },
          persist: (next) => saveSettings(log, next),
          playSound: (extra) => sound.play({
            ...options,
            ...(extra || {}),
            // 试听指定音色时必须绕过自定义路径，否则点哪个音色都会播用户自定义文件
            soundPath: extra && extra.soundset ? '' : options.soundPath,
            soundCooldownMs: 0
          }),
          getEvents: () => eventStore.list(),
          clearEvents: () => eventStore.clear(),
          log
        })
        /** 连接准入：宿主 connection 服务缺失时放行，兼容旧宿主与 mock。 */
        const rejectUnadmitted = (req, res) => {
          const connection = (typeof wctx.get === 'function' ? wctx.get('connection') : undefined) ?? wctx.connection
          if (!connection || typeof connection.requestRejection !== 'function') return false
          const rejection = connection.requestRejection(req)
          if (rejection !== 401 && rejection !== 403) return false
          res.writeHead(rejection, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          res.end(JSON.stringify({
            ok: false,
            reason: rejection === 401 ? 'unauthenticated' : 'forbidden',
            error: rejection === 401 ? '需要已认证的 DSH 连接' : '请求未通过连接准入'
          }))
          return true
        }
        /** 写请求同源校验：带 Origin 且与 Host 不一致时拒绝；无 Origin 放行。 */
        const rejectCrossOrigin = (req, res) => {
          const origin = req.headers?.origin
          if (typeof origin !== 'string' || origin === '') return false
          let same = false
          try { same = new URL(origin).host === req.headers?.host } catch { same = false }
          if (same) return false
          res.writeHead(403, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ ok: false, reason: 'cross-origin', error: '只接受同源请求' }))
          return true
        }
        const guard = (handler) => async (req, res) => {
          try {
            if (rejectUnadmitted(req, res)) return
            if (req.method !== 'GET' && req.method !== 'HEAD' && rejectCrossOrigin(req, res)) return
            await handler(req, res)
          } catch (error) {
            log.warn(`route failed: ${error instanceof Error ? error.message : String(error)}`)
            try {
              if (res.headersSent) {
                res.end()
              } else {
                res.writeHead(500, { 'content-type': 'application/json' })
                res.end(JSON.stringify({ ok: false, error: 'plugin internal error' }))
              }
            } catch { /* 连接已断 */ }
          }
        }
        const disposers = routes.map((route) => {
          try {
            return wctx.webServer.register({ ...route, handler: guard(route.handler) })
          } catch (error) {
            log.warn(`route register failed: ${route.path}: ${error instanceof Error ? error.message : String(error)}`)
            return () => {}
          }
        })
        return () => disposers.forEach((dispose) => dispose())
      })
    })
  }

  log.info(`ready v${VERSION} (settings=${settingsPath()})`)
}
