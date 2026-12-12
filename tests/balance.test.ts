// 地圖平衡量測（預設不執行）：以無頭 AI 對 AI 模擬，比較兩張地圖的精靈勝率。
// BAL_DIFF=easy|normal|hard：單機電腦難度；BAL_ROLE=goblin：玩家當哥布林（量測 AI 精靈的難度），預設 elf（量測 AI 哥布林的難度）
// BALANCE=1 BAL_MAP=mushroom BAL_KIND=harp BAL_VARIANT=ai BAL_N=48 BAL_SEED=1000 BAL_SHORT=1 BAL_OUT=file npx vitest run tests/balance.test.ts
// variant：ai＝AI 精靈速度；player＝AI 精靈換成玩家速度（近似真人操控精靈）
import './sim/env'
import { appendFileSync } from 'node:fs'
import { describe, it, vi } from 'vitest'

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

const env = process.env
describe.runIf(!!env.BALANCE)('地圖平衡', () => {
  it('量測精靈勝率', async () => {
    // 短局版（itch.io / CrazyGames）的設定：要在載入 config 之前改網域
    if (env.BAL_SHORT) (globalThis as unknown as { location: { hostname: string } }).location.hostname = 'html-classic.itch.zone'
    const { CONFIG } = await import('../src/game/config')
    const { runSolo } = await import('./sim/harness')
    // BAL_RANGER='{"arrow":{"cooldown":4}}'：暫時覆寫遊俠精靈的參數（各技能的欄位分別合併）
    if (env.BAL_RANGER) {
      const R = CONFIG.ranger as unknown as Record<string, unknown>
      for (const [k, v] of Object.entries(JSON.parse(env.BAL_RANGER) as Record<string, unknown>)) {
        if (v && typeof v === 'object') Object.assign(R[k] as object, v)
        else R[k] = v
      }
    }
    // BAL_TUNE='{"vents":2}'：暫時覆寫蘑菇秘境的平衡參數
    if (env.BAL_TUNE) Object.assign((await import('../src/game/mushroomWorld')).MUSHROOM_TUNE, JSON.parse(env.BAL_TUNE))
    // BAL_DIFFTUNE='{"elf":{"speed":0.97}}'：暫時覆寫 BAL_DIFF 那個難度的參數
    if (env.BAL_DIFFTUNE) {
      const { DIFF } = await import('../src/game/difficulty')
      const D = DIFF[(env.BAL_DIFF ?? 'normal') as 'easy' | 'normal' | 'hard']
      const o = JSON.parse(env.BAL_DIFFTUNE) as { elf?: object; goblin?: object }
      Object.assign(D.elf, o.elf)
      Object.assign(D.goblin, o.goblin)
    }
    const map = (env.BAL_MAP ?? 'meadow') as 'meadow' | 'mushroom'
    const kind = (env.BAL_KIND ?? 'harp') as 'harp' | 'violin' | 'ranger'
    if (env.BAL_VARIANT === 'player') {
      CONFIG.elf.aiSpeed = CONFIG.elf.speed
      CONFIG.violin.aiSpeed = CONFIG.elf.speed
      CONFIG.ranger.aiSpeed = CONFIG.elf.speed
    }
    const n = Number(env.BAL_N ?? 16)
    const seed0 = Number(env.BAL_SEED ?? 1000)
    const duration = CONFIG.matchDuration
    let wins = 0
    for (let i = 0; i < n; i++) {
      const r = runSolo({ role: (env.BAL_ROLE ?? 'elf') as 'elf' | 'goblin', kind, seed: seed0 + i, mode: 'ai', duration, map, difficulty: (env.BAL_DIFF ?? 'normal') as 'easy' | 'normal' | 'hard' })
      if (r.winner === 'elf') wins++
      const line = JSON.stringify({ tune: env.BAL_TUNE ?? '', map, kind, variant: env.BAL_VARIANT ?? 'ai', diff: env.BAL_DIFF ?? 'normal', role: env.BAL_ROLE ?? 'elf', short: !!env.BAL_SHORT, seed: seed0 + i, winner: r.winner, steps: r.steps, caught: r.stats['solo:caught'] ?? 0, warps: r.stats['solo:warp'] ?? 0, packs: r.stats['solo:pack'] ?? 0, frees: r.stats['solo:free'] ?? 0, arrows: r.stats['solo:arrow'] ?? 0, traps: r.stats['solo:trap'] ?? 0, st: env.BAL_STATS ? r.stats : undefined })
      if (env.BAL_OUT) appendFileSync(env.BAL_OUT, line + '\n')
    }
    console.log(`${map} ${kind} ${env.BAL_VARIANT ?? 'ai'}: ${wins}/${n}`)
  })
})
