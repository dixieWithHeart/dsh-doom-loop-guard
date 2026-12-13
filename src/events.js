/**
 * 防护记录存储：实时命中事件落盘，重启后仍可查。
 *
 * 形态与项目内其他插件一致：`$DSH_HOME/<plugin>-events.json`，独立于设置文件。
 * 设置是可被重置的配置，记录是数据；两者分开，重置设置不会清掉历史。
 *
 * 可靠性：
 *   · 上限 500 条（FIFO），防止无限增长；
 *   · 写盘节流 500ms，合并短时间内的连续命中；
 *   · 临时文件 + rename 原子替换，进程中途退出不会留下半截 JSON；
 *   · 文件损坏时回退为空并 warn，不影响插件启动。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const FILENAME = 'dsh-doom-loop-guard-events.json'
const VERSION = 1
const MAX_EVENTS = 500
const WRITE_DELAY_MS = 500

export function eventsPath () {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, FILENAME)
}

function isEventRecord (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Number.isFinite(value.at)
}

function load (log, file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!parsed || !Array.isArray(parsed.events)) return []
    return parsed.events.filter(isEventRecord).slice(0, MAX_EVENTS)
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      log && typeof log.warn === 'function'
        ? log.warn(`events unreadable: ${error instanceof Error ? error.message : String(error)}`)
        : undefined
    }
    return []
  }
}

/**
 * 创建事件存储。
 * @param {{warn?:Function}} [log]
 */
export function createEventStore (log) {
  const file = eventsPath()
  let events = load(log, file)
  let timer = null

  function persist () {
    try {
      mkdirSync(dirname(file), { recursive: true })
      const tmp = `${file}.tmp`
      writeFileSync(tmp, JSON.stringify({ version: VERSION, events }, null, 2), 'utf8')
      renameSync(tmp, file)
      return true
    } catch (error) {
      log && typeof log.warn === 'function'
        ? log.warn(`events write failed: ${error instanceof Error ? error.message : String(error)}`)
        : undefined
      return false
    }
  }

  function schedule () {
    if (timer !== null) return
    timer = setTimeout(() => {
      timer = null
      persist()
    }, WRITE_DELAY_MS)
    if (typeof timer.unref === 'function') timer.unref()
  }

  return {
    /** 最近事件，最新在前。 */
    list () {
      return events.slice()
    },
    /** 追加一条命中记录。 */
    add (entry) {
      if (!entry || typeof entry !== 'object') return
      events.unshift({ at: Date.now(), ...entry })
      if (events.length > MAX_EVENTS) events.length = MAX_EVENTS
      schedule()
    },
    /** 清空记录。 */
    clear () {
      events = []
      schedule()
    },
    /** 立即落盘（测试与卸载时用）。 */
    flush () {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      return persist()
    },
    /** 卸载：落盘并停止计时器。 */
    dispose () {
      this.flush()
    },
    /** 测试用：文件路径。 */
    path () {
      return file
    }
  }
}
