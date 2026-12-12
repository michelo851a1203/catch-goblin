// 連線時的傳送門：房主 + 兩位加入者（記憶體佇列傳訊、可加延遲與封包堆積），加入者走進蘑菇秘境的傳送門要在合理時間內被房主傳送。
// 2026-12-12 回報：三人連線時蘑菇秘境進不了傳送門。原因是房主對加入者回報位置的位移額度上限太小（4 公尺），
// 封包成批到達時房主這邊的位置一直被截短，站在傳送門上好幾秒才會被傳送（見 Game.ts 的 IN_BUDGET_CAP / IN_DESYNC_SNAP）
import './sim/env'
import { describe, expect, it, vi } from 'vitest'

vi.mock('three', async (importOriginal) => {
  const THREE = await importOriginal<typeof import('three')>()
  class FakeRenderer {
    shadowMap = { enabled: false, type: 0 }
    domElement = (globalThis as unknown as { document: Document }).document.createElement('canvas')
    setPixelRatio() {}
    getPixelRatio() {
      return 1
    }
    setSize() {}
    render() {}
    dispose() {}
    forceContextLoss() {}
  }
  class FakePMREM {
    fromScene() {
      return { texture: new THREE.Texture(), dispose() {} }
    }
    dispose() {}
  }
  return { ...THREE, WebGLRenderer: FakeRenderer, PMREMGenerator: FakePMREM }
})
vi.mock('three/addons/effects/OutlineEffect.js', () => ({
  OutlineEffect: class {
    render() {}
  },
}))
// GLB 在 Node 讀不到：精靈維持程序化替身（與遊戲邏輯無關）
vi.mock('../src/game/elf/ElfCharacter', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/game/elf/ElfCharacter')>()
  class HeadlessElfCharacter extends mod.ElfCharacter {
    constructor(opts: ConstructorParameters<typeof mod.ElfCharacter>[0] = {}) {
      super({ ...opts, autoLoad: false, lowEnd: true })
    }
  }
  return { ...mod, ElfCharacter: HeadlessElfCharacter }
})
vi.mock('../src/game/audio', async () => {
  const { sfxLog } = await import('./sim/sfxLog')
  const sfx = new Proxy({} as Record<string, (...a: unknown[]) => void>, {
    get: (_, name: string) => (...args: unknown[]) => void sfxLog.push(args.length ? `${name}(${args.join(',')})` : name),
  })
  return {
    sfx,
    setMuted() {},
    onMuteChange() {},
    audioContext() {
      throw new Error('no audio')
    },
  }
})

// CrazyGames 的 gameplayStart / gameplayStop 也納入紀錄（SDK 不存在時原本就是 no-op）
vi.mock('../src/crazygames', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/crazygames')>()
  const { sfxLog } = await import('./sim/sfxLog')
  return {
    ...mod,
    gameplayStart: () => void sfxLog.push('cg:start'),
    gameplayStop: () => void sfxLog.push('cg:stop'),
  }
})
vi.setConfig({ testTimeout: 3_600_000 })

import * as THREE from 'three'
import type { NetLink } from '../src/net/room'
import type { Slot } from '../src/net/assign'
const { makeGame, seeded } = await import('./sim/harness')
const { setSearch } = await import('./sim/env')

type Msg = { at: number; from: string; to: string; m: string }
// 固定亂數（AI 哥布林的走位）：結果不因機器、測試順序而異
function run3(hostSlot: Slot, aSlot: Slot, bSlot: Slot, walker: 'A' | 'B' | 'H', warpIdx: number, delay: number, burst = 1, arc = false, speed = 11) {
  setSearch('?fast=60')
  const origRandom = Math.random
  Math.random = seeded(3)
  try {
  const ids = { H: 'host', A: 'pa', B: 'pb' }
  const slots: Record<string, Slot> = { host: hostSlot, pa: aSlot, pb: bSlot }
  const queue: Msg[] = []
  const listeners = new Map<string, Set<(from: string, m: { t: string }) => void>>()
  const names = () => new Map<Slot, string>([[hostSlot, 'H'], [aSlot, 'A'], [bSlot, 'B']])
  const numbers = () => new Map<Slot, number>([[hostSlot, 1], [aSlot, 2], [bSlot, 3]])
  let step = 0
  const link = (id: string): NetLink => {
    const host = id === 'host'
    listeners.set(id, new Set())
    return {
      host, me: slots[id], elfKind: 'harp', map: 'mushroom',
      peers: host ? new Map([['pa', aSlot], ['pb', bSlot]]) : new Map(), numbers: numbers(), names: names(),
      send: (msg) => {
        const s = JSON.stringify(msg)
        if (host) for (const to of ['pa', 'pb']) queue.push({ at: step + delay, from: id, to, m: s })
        else queue.push({ at: step + delay, from: id, to: 'host', m: s })
      },
      listen: (fn) => (listeners.get(id)!.add(fn), () => listeners.get(id)!.delete(fn)),
      onLeave: () => () => {},
      onRejoin: () => () => {},
    }
  }
  const role = (s: Slot) => (s === 'elf' ? 'elf' : 'goblin')
  const games = { host: makeGame(role(hostSlot), 'harp', link('host'), 'mushroom'), pa: makeGame(role(aSlot), 'harp', link('pa'), 'mushroom'), pb: makeGame(role(bSlot), 'harp', link('pb'), 'mushroom') } as Record<string, any>
  const wid = ids[walker]
  const W = games[wid]
  const warp = W.world.warps.filter((x: any) => x.kind === 'portal')[warpIdx]
  let warpedAt = -1, arrivedAt = -1, startAt = -1
  let arcC = new THREE.Vector3(), arcR = 0, arcA = 0, arcEnd = 0
  for (step = 0; step < 30 * 25; step++) {
    for (const m of step % burst === 0 ? queue.filter((q) => q.at <= step) : []) {
      queue.splice(queue.indexOf(m), 1)
      for (const fn of listeners.get(m.to)!) fn(m.from, JSON.parse(m.m))
    }
    // 走路腳本
    const a = W.actorOf(W.me)
    if (W.hud.phase === 'play' && startAt < 0) {
      startAt = step
      const pl = W.world.plateaus.find((p: any) => p.region === (warp.region || warp.toRegion))
      const dir = new THREE.Vector3().subVectors(warp.from, pl.center).setY(0).normalize()
      if (warp.region !== 0) dir.negate()
      a.pos.copy(warp.from).addScaledVector(dir, warp.region === 0 ? 8 : 3)
      if (arc) { arcC = pl.center.clone(); arcR = pl.radius + 4.5; arcA = Math.atan2(warp.from.z - pl.center.z, warp.from.x - pl.center.x) + Math.PI; arcEnd = arcA - Math.PI; a.pos.set(arcC.x + Math.cos(arcA) * arcR, 0, arcC.z + Math.sin(arcA) * arcR) }
      games.host.inBudget.clear()
    }
    if (startAt >= 0 && step - startAt <= delay + burst + 2) games.host.inBudget.clear()
    if (arc && startAt >= 0 && arcA > arcEnd + 0.01) {
      arcA = Math.max(arcEnd, arcA - speed / 30 / arcR)
      a.pos.set(arcC.x + Math.cos(arcA) * arcR, 0, arcC.z + Math.sin(arcA) * arcR)
    } else if (startAt >= 0 && warpedAt < 0) {
      const d = new THREE.Vector3().subVectors(warp.from, a.pos).setY(0)
      if (d.length() < 0.3 && arrivedAt < 0) arrivedAt = step
      if (d.length() > 0.05 && W.world.regionOf(a.pos) === warp.region) a.pos.addScaledVector(d.normalize(), Math.min(0.2, d.length()))
      if (W.world.regionOf(a.pos) !== warp.region) warpedAt = step
    }
    for (const g of Object.values(games)) g.tick(1 / 30, false)
  }
  for (const g of Object.values(games)) g.dispose()
  return { arrivedAt, warpedAt, after: warpedAt < 0 ? Infinity : warpedAt - arrivedAt }
  } finally {
    Math.random = origRandom
  }
}

describe('連線時的傳送門（蘑菇秘境，三人）', () => {
  it('網路正常：加入者（哥布林 / 精靈）一走進傳送門就被傳送', () => {
    for (const [h, a, b] of [['elf', 0, 1], [0, 'elf', 1]] as [Slot, Slot, Slot][])
      for (const w of [0, 1]) expect(run3(h, a, b, 'A', w, 3).after).toBeLessThanOrEqual(10)
  })

  it('封包每 0.6 秒才成批到達、繞著台地衝刺過去：1 秒多內被傳送（修正前要 3 秒以上）', () => {
    const r = run3('elf', 0, 1, 'A', 0, 3, 18, true, 11)
    expect(r.arrivedAt).toBeGreaterThan(0)
    expect(r.after).toBeLessThanOrEqual(40)
  })

  it('封包每 1 秒才成批到達：2 秒內被傳送（修正前要 4～8 秒）', () => {
    expect(run3('elf', 0, 1, 'A', 0, 3, 30, true, 6).after).toBeLessThanOrEqual(60)
    expect(run3('elf', 0, 1, 'A', 0, 3, 30, true, 11).after).toBeLessThanOrEqual(60)
  })
})
