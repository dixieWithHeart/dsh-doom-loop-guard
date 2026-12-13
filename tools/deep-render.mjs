// 深度渲染检查：递归执行所有函数组件，捕获真实运行期错误（test-client-render 只渲染顶层）
import { pathToFileURL } from 'node:url'

const FILE = process.argv[2] || new URL('../client.js', import.meta.url).pathname.replace(/^\//, '')

const STATE = {
  version: '0.4.0',
  settings: {
    enabled: true,
    maxDashRun: 300,
    maxParenRun: 60,
    shortSentenceRepeat: 15,
    maxRepeatGap: 15,
    shortRepeatRatio: 0.2,
    windowChars: 4000,
    pressureSensitivity: true,
    pressureBoostStart: 50,
    pressureBoostMax: 0.6
  },
  events: [{
    at: '2026-12-13T05:00:00.000Z',
    kind: 'ngram',
    mode: 'cut',
    inject: 'none',
    sessionId: 'session-aaa',
    title: '示例会话',
    project: 'myDSH',
    percent: 71,
    chars: 5200,
    detail: '重复单元“mm: h”连续 463 次、跨度 2315 字符',
    excerpt: '（示例片段）',
    text: '',
    cut: 1200
  }]
}

let loaded = null
function makeReact () {
  return {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: (fn) => { if (typeof fn === 'function') fn() },
    useRef: (init) => ({ current: init }),
    useCallback: (fn) => fn,
    useMemo: (fn) => fn()
  }
}

globalThis.window = { __ModuleLoader__: { load: (m) => { loaded = m } }, setTimeout: (fn) => { if (typeof fn === 'function') fn(); return 0 } }
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => STATE })
globalThis.document = { hidden: false, addEventListener: () => {}, removeEventListener: () => {} }
globalThis.setInterval = () => 0
globalThis.clearInterval = () => {}

await import(pathToFileURL(FILE).href)
const plugin = loaded.factory((name) => {
  if (name === 'react') return makeReact()
  throw new Error('unexpected require: ' + name)
})

const registered = []
const ctx = {
  effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
  slots: {
    inject: (key, cb) => { cb(); return () => {} },
    register: (options, Component) => { registered.push({ options, Component }); return () => {} }
  }
}
plugin.apply(ctx)

const target = registered.find((r) => r.options && r.options.name === 'settings.section')
if (!target) {
  console.log('FAIL 没有注册 settings.section')
  process.exit(1)
}

const errors = []
function walk (node, depth, path) {
  if (!node || depth > 40) return
  if (typeof node.type === 'function') {
    const name = node.type.name || 'Anonymous'
    try {
      const props = { ...(node.props || {}) }
      if (Array.isArray(node.children) && node.children.length > 0) {
        props.children = node.children.length === 1 ? node.children[0] : node.children
      }
      const child = node.type(props)
      walk(child, depth + 1, path + '/' + name)
    } catch (e) {
      errors.push(`${path}/${name}: ${e && e.message}`)
    }
    return
  }
  if (Array.isArray(node.children)) {
    for (const c of node.children) walk(c, depth + 1, path)
  }
}

let tree = null
try {
  tree = target.Component({})
} catch (e) {
  console.log('FAIL 顶层组件抛错: ' + (e && e.message))
  process.exit(1)
}
walk(tree, 0, 'SettingsPage')

if (errors.length) {
  console.log('FAIL 子组件抛错:')
  for (const e of errors) console.log('  ' + e)
  process.exit(1)
}
console.log('ok  全部组件渲染通过')
