/**
 * wallpaper-playback-test.mjs —— 壁纸视频"该播不播 / 播着不动"的回归测试（零依赖）。
 *
 * 事故有两种形状，都得防住：
 *
 *   1. **冷启动停在第一帧**：浏览器没执行 autoplay，而恢复逻辑又把浏览器可改写的
 *      `video.autoplay` 当成"该不该播"的开关 —— 于是 visibilitychange 与看门狗两条
 *      恢复路径一起跳过，只有最小化还原才看起来恢复。
 *   2. **假播放**：`paused === false`，但 `currentTime` / `totalVideoFrames` 长时间不动，
 *      画面冻在某一帧。只检查 `paused` 的看门狗对这种状态永远不动作。
 *
 * 做法：从 client.js 里取出 `createWallpaperLayer` 原文，在 `vm` 里配一套极小的
 * DOM/视频垫片 + 手动时钟把它跑起来。不启动浏览器、不产生真实等待。
 *
 * 用法：node tools/wallpaper-playback-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')

// 只认"对象成员函数"的边界：4 空格缩进的 function 与收尾的 4 空格 }。
// 函数内部的东西缩进更深，不会被这条规则误切断。
const marker = '    function createWallpaperLayer(options) {'
const start = source.indexOf(marker)
assert.ok(start >= 0, 'client.js 里找不到 createWallpaperLayer')
const boundary = source.indexOf('\n    function ', start + marker.length)
const end = source.lastIndexOf('\n    }', boundary < 0 ? source.length : boundary)
assert.ok(end > start, 'createWallpaperLayer 的收尾括号没找到')
const body = source.slice(start, end + '\n    }'.length)
assert.ok(!body.includes('\n    function '), '切片越界：函数体里出现了同缩进的 function')

const factory = vm.runInThisContext(`(${body})`, { filename: 'client.js' })

/**
 * 一套够用的垫片：原生元素、视频、手动时钟。
 *
 * `progress()` 模拟解码推进（不经过 currentTime 的 setter，因此不算一次 seek）；
 * `playBlocked` 用来复现"play() 被自动播放策略拒绝"——那是第一次修复的核心场景，
 * mock 里绝不能默认永远成功。
 */
function setup({ reducedMotion = false, hidden = false, motionQuery = null, withQuality = false } = {}) {
  const intervals = []
  const timeouts = []
  const listeners = new Map()
  const videos = []
  const elements = []
  class Element {
    constructor(tag) {
      elements.push(this)
      this.tagName = tag.toUpperCase()
      this.children = []
      this.style = { setProperty() {}, removeProperty() {} }
      this.attributes = new Map()
      this.className = ''
      this.paused = true
      this.ended = false
      this.playCalls = 0
      this.playBlocked = false
      this.loadCalls = 0
      this.autoplay = false
      if (tag === 'video') {
        videos.push(this)
        this._time = 0
        this._frames = 0
        this.seekCalls = 0
        Object.defineProperty(this, 'currentTime', {
          configurable: true,
          get() { return this._time },
          set(value) { this.seekCalls += 1; this._time = value },
        })
        if (withQuality) this.getVideoPlaybackQuality = () => ({ totalVideoFrames: this._frames })
      }
    }
    progress(seconds, frames) {
      this._time += seconds
      this._frames += frames
    }
    setAttribute(name, value) { this.attributes.set(name, value) }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null }
    removeAttribute(name) { this.attributes.delete(name) }
    appendChild(child) { this.children.push(child); return child }
    replaceChild(next, old) {
      if (old) this.children = this.children.map((child) => (child === old ? next : child))
      else this.children.push(next)
    }
    remove() {
      this.removed = true
      for (const el of elements) el.children = el.children.filter((child) => child !== this)
    }
    addEventListener() {}
    getBoundingClientRect() { return { width: 100, height: 100 } }
    play() {
      this.playCalls += 1
      if (this.playBlocked) return Promise.reject(new Error('NotAllowedError'))
      this.paused = false
      return Promise.resolve()
    }
    pause() { this.paused = true }
    load() { this.loadCalls += 1; this.src = undefined }
  }
  const document = {
    hidden,
    documentElement: new Element('html'),
    body: new Element('body'),
    head: new Element('head'),
    createElement: (tag) => new Element(tag),
    querySelector: () => null,
    addEventListener(name, fn) { listeners.set(name, fn) },
    removeEventListener(name) { listeners.delete(name) },
  }
  document.body.appendChild(document.head)
  document.body.appendChild(document.documentElement)
  const window = {
    localStorage: { getItem: () => null },
    matchMedia: motionQuery === null ? () => ({ matches: reducedMotion }) : () => motionQuery,
    setTimeout(fn, ms) { timeouts.push({ fn, ms }); return timeouts.length },
    clearTimeout() {},
    setInterval(fn, ms) { intervals.push({ fn, ms }); return intervals.length },
    clearInterval() {},
  }
  const context = {
    window, document, console, Date, URL, MutationObserver: class { observe() {} disconnect() {} },
    MANAGE: '/manage', wallLog() {}, debugOn: () => false,
    getComputedStyle: () => ({ getPropertyValue: () => '#000' }),
    analyzeColors: () => null, resolvePreset: (value) => value, decideTheme: () => ({}),
    deriveTokens: () => ({}), layoutVars: () => ({}), analyzePixels: () => null,
  }
  vm.createContext(context)
  vm.runInContext(`var layerFactory = ${factory.toString()}`, context)
  const layer = context.layerFactory({ onDecision() {} })
  const cfg = {
    enabled: true, file: 'clip.mp4', kind: 'video', src: '/clip.mp4',
    preset: 'night', scrim: 0, blur: 0, saturate: 1, textColor: 'auto', hint: [],
  }
  // 手动时钟：一次 tick 就是一个 4 秒看门狗周期，不产生真实等待。
  const clock = {
    tick(n = 1) {
      for (let i = 0; i < n; i++) {
        for (const job of intervals.slice()) job.fn()
      }
    },
    /** 跑掉所有挂起的 setTimeout（重建的 8 秒兜底、probe 的延迟探测）。 */
    runTimeouts() {
      const pending = timeouts.splice(0)
      for (const job of pending) job.fn()
    },
    advance(ms) { clock.tick(Math.ceil(ms / 4000)) },
  }
  /** 壁纸层容器（`.dsa-wall`）。 */
  const wall = () => elements.find((el) => el.className === 'dsa-wall')
  /** 层里当前真正挂着的视频节点。 */
  const mounted = () => wall().children.filter((el) => el.tagName === 'VIDEO')
  return { layer, cfg, videos, elements, intervals, timeouts, listeners, document, window, clock, wall, mounted }
}

/** 走到"强制重建已经发起、新节点还没换入"的那一刻（8 个 tick）。 */
const rebuildPending = (h) => {
  h.clock.tick(8)
  return h.videos[1]
}

/** 重建发起 + 新节点首帧到位换入。 */
const rebuildCommitted = (h) => {
  const pending = rebuildPending(h)
  pending.onloadeddata()
  return pending
}

/** 重建发起 + 换入 + 换入后继续停滞 → 进入静帧降级。 */
const rebuildDegraded = (h) => {
  const v2 = rebuildCommitted(h)
  h.clock.tick(4)
  return v2
}

const results = []
function test(name, fn) {
  try { fn(); results.push(`PASS ${name}`) }
  catch (error) { results.push(`FAIL ${name}: ${error.message}`); process.exitCode = 1 }
}

// ───────────────────────── 冷启动与播放意图 ─────────────────────────

test('冷启动：loadeddata 后即使 autoplay 被清也要显式起播', () => {
  const h = setup()
  h.layer.sync(h.cfg)
  assert.equal(h.videos.length, 1)
  assert.equal(h.videos[0].autoplay, true)
  h.videos[0].autoplay = false
  h.videos[0].paused = true
  h.videos[0].onloadeddata()
  assert.ok(h.videos[0].playCalls >= 1, 'loadeddata 必须触发 play()')
})

test('canplay 也起播', () => {
  const h = setup()
  h.layer.sync(h.cfg)
  h.videos[0].oncanplay()
  assert.ok(h.videos[0].playCalls >= 1, 'canplay 必须触发 play()')
})

test('看门狗不依赖 autoplay 属性', () => {
  const h = setup()
  h.layer.sync(h.cfg)
  const video = h.videos[0]
  video.autoplay = false
  video.paused = true
  h.intervals[0].fn()
  assert.ok(video.playCalls >= 1, '看门狗必须按插件记录的意图判断')
})

test('最小化/还原：autoplay 被清也要恢复播放', () => {
  const h = setup()
  h.layer.sync(h.cfg)
  const video = h.videos[0]
  video.autoplay = false
  h.document.hidden = true
  h.listeners.get('visibilitychange')()
  assert.equal(video.paused, true)
  h.document.hidden = false
  h.listeners.get('visibilitychange')()
  assert.ok(video.playCalls >= 1, '恢复可见必须触发 play()')
  assert.equal(video.paused, false)
})

test('play() 被拒一次不会关掉播放意图', () => {
  const h = setup()
  h.layer.sync(h.cfg)
  const video = h.videos[0]
  // 模拟"已经停了、再要求起播时被策略拒掉"：paused 必须是停着的，否则测不到拒绝。
  video.paused = true
  video.playBlocked = true
  video.oncanplay()
  assert.equal(video.paused, true, '被拒就是没播起来')
  const calls = video.playCalls
  video.playBlocked = false
  video.oncanplay()
  assert.ok(video.playCalls > calls, '一次拒绝之后必须还能再试')
  assert.equal(video.paused, false)
})

test('系统"减少动态效果"：保持静帧，一次 play 都不发', () => {
  const h = setup({ reducedMotion: true })
  h.layer.sync(h.cfg)
  h.videos[0].onloadeddata()
  h.videos[0].oncanplay()
  h.intervals[0].fn()
  assert.equal(h.videos[0].playCalls, 0)
})

test('运行时切"减少动态效果"：暂停 / 恢复 / 销毁时解绑', () => {
  const motionListeners = []
  const query = {
    matches: false,
    addEventListener(name, fn) { if (name === 'change') motionListeners.push(fn) },
    removeEventListener(name, fn) {
      const index = motionListeners.indexOf(fn)
      if (index >= 0) motionListeners.splice(index, 1)
    },
  }
  const h = setup({ motionQuery: query })
  h.layer.sync(h.cfg)
  const video = h.videos[0]
  assert.equal(motionListeners.length, 1)
  video.paused = false
  query.matches = true
  motionListeners[0]()
  assert.equal(video.paused, true)
  query.matches = false
  const calls = video.playCalls
  motionListeners[0]()
  assert.ok(video.playCalls > calls)
  assert.equal(video.paused, false)
  h.layer.destroy()
  assert.equal(motionListeners.length, 0)
})

test('销毁：移除监听、停掉解码并拆掉壁纸层', () => {
  const h = setup()
  h.layer.sync(h.cfg)
  const video = h.videos[0]
  h.layer.destroy()
  assert.equal(h.listeners.has('visibilitychange'), false)
  assert.equal(h.wall().removed, true)
  assert.equal(video.loadCalls, 1, '销毁要停掉解码器，不能只把节点摘掉等 GC')
  assert.equal(video.src, undefined)
  assert.equal(video.oncanplay, null)
})

test('换素材：旧回调被解绑，排队事件不能操作新视频', () => {
  const h = setup()
  h.layer.sync(h.cfg)
  const oldVideo = h.videos[0]
  const oldPlayCalls = oldVideo.playCalls
  const staleCanPlay = oldVideo.oncanplay
  const stalePause = oldVideo.onpause
  h.layer.sync({ ...h.cfg, file: 'next.mp4', src: '/next.mp4' })
  assert.equal(oldVideo.paused, true)
  assert.equal(oldVideo.loadCalls, 1)
  assert.equal(oldVideo.src, undefined)
  const nextVideo = h.videos[1]
  nextVideo.autoplay = false
  nextVideo.paused = true
  const nextPlayCalls = nextVideo.playCalls
  assert.equal(oldVideo.oncanplay, null)
  assert.equal(oldVideo.onpause, null)
  staleCanPlay()
  stalePause()
  assert.equal(oldVideo.playCalls, oldPlayCalls)
  assert.equal(nextVideo.playCalls, nextPlayCalls)
  nextVideo.oncanplay()
  assert.ok(nextVideo.playCalls > nextPlayCalls)
})

test('暂停抖动：5 秒内第 4 次起放手交给看门狗', () => {
  const h = setup()
  h.layer.sync(h.cfg)
  const video = h.videos[0]
  const calls = video.playCalls
  for (let i = 0; i < 5; i += 1) video.onpause()
  assert.equal(video.playCalls - calls, 3, '连续拉起三次之后必须停手，否则就是 play/pause 风暴')
})

// ──────────────────────── 进度停滞状态机 ────────────────────────

test('正常推进：一次恢复都不做', () => {
  const h = setup({ withQuality: true })
  h.layer.sync(h.cfg)
  const v = h.videos[0]
  const plays = v.playCalls
  for (let i = 0; i < 8; i += 1) {
    v.progress(0.25, 30)
    h.clock.tick(1)
  }
  assert.equal(h.videos.length, 1)
  assert.equal(v.seekCalls, 0)
  assert.equal(v.playCalls, plays)
  assert.equal(v.getAttribute('data-dsa-wall-stall'), null)
})

test('时间不动但帧在涨：不算停滞', () => {
  const h = setup({ withQuality: true })
  h.layer.sync(h.cfg)
  const v = h.videos[0]
  for (let i = 0; i < 8; i += 1) {
    v.progress(0, 24)
    h.clock.tick(1)
  }
  assert.equal(v.seekCalls, 0)
  assert.equal(h.videos.length, 1)
  assert.equal(v.getAttribute('data-dsa-wall-stall'), null)
})

test('时间与帧都停 → 温和恢复（回到起点重播）', () => {
  const h = setup({ withQuality: true })
  h.layer.sync(h.cfg)
  const v = h.videos[0]
  const plays = v.playCalls
  h.clock.tick(4)
  assert.ok(v.seekCalls >= 1, '必须回到起点')
  assert.ok(v.playCalls > plays, '必须重新起播')
  assert.equal(h.videos.length, 1)
  assert.equal(v.getAttribute('data-dsa-wall-stall'), null)
})

test('恢复后进度正常 → 计数复位，不再重试', () => {
  const h = setup({ withQuality: true })
  h.layer.sync(h.cfg)
  const v = h.videos[0]
  h.clock.tick(4)
  const seeks = v.seekCalls
  const plays = v.playCalls
  for (let i = 0; i < 6; i += 1) {
    v.progress(0.5, 20)
    h.clock.tick(1)
  }
  assert.equal(v.seekCalls, seeks)
  assert.equal(v.playCalls, plays)
  assert.equal(h.videos.length, 1)
})

test('强制重建：每个素材最多一次，之后直接降级', () => {
  const h = setup({ withQuality: true })
  h.layer.sync(h.cfg)
  const v2 = rebuildDegraded(h)
  assert.equal(h.videos.length, 2, '重建只能发生一次')
  assert.equal(v2.getAttribute('data-dsa-wall-stall'), 'frozen')
})

test('降级后不再有任何重试，普通事件也唤不醒', () => {
  const h = setup({ withQuality: true })
  h.layer.sync(h.cfg)
  const v2 = rebuildDegraded(h)
  const seeks = v2.seekCalls
  const plays = v2.playCalls
  h.clock.tick(40)
  assert.equal(h.videos.length, 2)
  v2.paused = true
  v2.oncanplay()
  v2.onloadeddata()
  v2.onpause()
  h.listeners.get('visibilitychange')()
  h.clock.tick(4)
  h.listeners.get('visibilitychange')()
  h.clock.tick(4)
  assert.equal(h.videos.length, 2)
  assert.equal(v2.seekCalls, seeks)
  assert.equal(v2.playCalls, plays, '降级终态不许再发一次 play')
})

test('降级后动一下滑杆不会重挂，换素材才复活', () => {
  const h = setup({ withQuality: true })
  h.layer.sync(h.cfg)
  const v2 = rebuildDegraded(h)
  h.layer.sync({ ...h.cfg, blur: 0.6 })
  assert.equal(h.videos.length, 2, '只改滑杆不该把降级终态解开、也不该重挂')
  assert.equal(v2.getAttribute('data-dsa-wall-stall'), 'frozen')
  h.layer.sync({ ...h.cfg, file: 'next.mp4', src: '/next.mp4' })
  assert.equal(h.videos.length, 3)
  assert.equal(h.videos[2].getAttribute('data-dsa-wall-stall'), null)
})

test('"减少动态效果"下不做进度恢复', () => {
  const h = setup({ withQuality: true, reducedMotion: true })
  h.layer.sync(h.cfg)
  const v = h.videos[0]
  h.clock.tick(20)
  assert.equal(v.playCalls, 0)
  assert.equal(v.seekCalls, 0)
  assert.equal(h.videos.length, 1)
  assert.equal(v.getAttribute('data-dsa-wall-stall'), null)
})

test('页面不可见时不做进度恢复', () => {
  const h = setup({ withQuality: true, hidden: true })
  h.layer.sync(h.cfg)
  const v = h.videos[0]
  h.clock.tick(20)
  assert.equal(v.seekCalls, 0)
  assert.equal(h.videos.length, 1)
  assert.equal(v.getAttribute('data-dsa-wall-stall'), null)
})

test('图层销毁后不做进度恢复', () => {
  const h = setup({ withQuality: true })
  h.layer.sync(h.cfg)
  const v = h.videos[0]
  h.layer.destroy()
  const seeks = v.seekCalls
  const count = h.videos.length
  h.clock.tick(20)
  assert.equal(v.seekCalls, seeks)
  assert.equal(h.videos.length, count)
  assert.equal(v.getAttribute('data-dsa-wall-stall'), null)
})

// ───────────────────── 重建的"保画面"与失败收场 ─────────────────────

test('重建过程中旧节点不先拆：不会先黑一下', () => {
  const h = setup({ withQuality: true })
  h.layer.sync(h.cfg)
  const old = h.videos[0]
  const pending = rebuildPending(h)
  assert.equal(h.videos.length, 2, '应该已经建了新节点')
  assert.equal(h.mounted().length, 1, '层里仍然只有一个视频')
  assert.equal(h.mounted()[0], old, '新节点首帧没到之前，层里还是旧节点')
  assert.equal(old.loadCalls, 0, '旧节点这一步不许被拆')
  assert.equal(old.src, '/clip.mp4')
  assert.equal(typeof old.onloadeddata, 'function')
  assert.equal(h.wall().children.includes(pending), false, '新节点还没换入')
})

test('新节点首帧到位才换入，并立即起播', () => {
  const h = setup({ withQuality: true })
  h.layer.sync(h.cfg)
  const old = h.videos[0]
  const pending = rebuildCommitted(h)
  assert.equal(h.mounted().length, 1)
  assert.equal(h.mounted()[0], pending, '换入的必须是新节点')
  assert.equal(old.loadCalls, 1, '旧节点此时才被拆')
  assert.equal(old.src, undefined)
  assert.equal(old.oncanplay, null)
  assert.ok(pending.playCalls >= 1, '换入后要起播')
  assert.equal(pending.getAttribute('data-dsa-wall-stall'), null)
})

test('重建的 URL 带 dsa_rebuild，且保留原查询参数', () => {
  const h = setup({ withQuality: true })
  h.layer.sync({ ...h.cfg, src: '/asset?path=a%2Fb&quality=web' })
  const pending = rebuildPending(h)
  const url = new URL(pending.src, 'http://dsa.local')
  assert.equal(url.searchParams.get('path'), 'a/b')
  assert.equal(url.searchParams.get('quality'), 'web')
  assert.match(url.searchParams.get('dsa_rebuild'), /^\d+$/)
})

test('只变 dsa_rebuild 不算换素材，不会重复挂载', () => {
  const h = setup({ withQuality: true })
  h.layer.sync(h.cfg)
  rebuildCommitted(h)
  const count = h.videos.length
  h.layer.sync(h.cfg)
  assert.equal(h.videos.length, count, '配置同步不该因为缓存绕过参数而重挂')
})

test('重建失败：保住最后一帧、不撤壁纸、直接降级', () => {
  const h = setup({ withQuality: true })
  h.layer.sync(h.cfg)
  const old = h.videos[0]
  const pending = rebuildPending(h)
  pending.onerror()
  assert.equal(pending.loadCalls, 1, '失败的新节点要拆掉')
  assert.equal(h.mounted().length, 1)
  assert.equal(h.mounted()[0], old, '旧节点必须还在层里')
  assert.equal(old.loadCalls, 0, '旧节点不许被拆——它是唯一的画面')
  assert.equal(h.wall().removed, undefined, '壁纸层不许被撤')
  assert.equal(old.getAttribute('data-dsa-wall-stall'), 'frozen')
})

test('重建超时（8 秒拿不到首帧）也走降级，不撤壁纸', () => {
  const h = setup({ withQuality: true })
  h.layer.sync(h.cfg)
  const old = h.videos[0]
  const pending = rebuildPending(h)
  h.clock.runTimeouts()
  assert.equal(pending.loadCalls, 1)
  assert.equal(h.mounted()[0], old)
  assert.equal(h.wall().removed, undefined)
  assert.equal(old.getAttribute('data-dsa-wall-stall'), 'frozen')
})

test('同文件换 src：重新挂载并重置恢复额度', () => {
  const h = setup({ withQuality: true })
  h.layer.sync(h.cfg)
  rebuildDegraded(h)
  h.layer.sync({ ...h.cfg, src: '/clip.mp4?v=2' })
  assert.equal(h.videos.length, 3)
  const v3 = h.videos[2]
  assert.equal(v3.src, '/clip.mp4?v=2')
  assert.equal(v3.getAttribute('data-dsa-wall-stall'), null)
  h.clock.tick(8)
  assert.equal(h.videos.length, 4, '新素材应该拿到一次新的重建额度')
})

test('sameAs 把 src 变化算作换素材', () => {
  const h = setup()
  h.layer.sync(h.cfg)
  assert.equal(h.layer.sameAs(h.cfg), true)
  assert.equal(h.layer.sameAs({ ...h.cfg, src: '/clip.mp4?v=2' }), false)
})

console.log(results.join('\n'))
