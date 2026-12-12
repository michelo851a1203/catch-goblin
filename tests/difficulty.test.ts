// 單機電腦難度：預設、新手教學、多人一律中等
import './sim/env'
import { beforeEach, describe, expect, it } from 'vitest'
import { DIFF, aiDiff, saveDifficulty, settingDifficulty, soloDifficulty } from '../src/game/difficulty'
import { recordResult } from '../src/stats'

beforeEach(() => localStorage.clear())

describe('電腦難度', () => {
  it('設定畫面預設是中等；新手教學那一局（還沒打完任何一局）用簡單', () => {
    expect(settingDifficulty()).toBe('normal')
    expect(soloDifficulty()).toBe('easy')
    recordResult('goblin', 'elf')
    expect(soloDifficulty()).toBe('normal')
  })

  it('玩家選過難度就照選的，新手也一樣', () => {
    saveDifficulty('hard')
    expect(settingDifficulty()).toBe('hard')
    expect(soloDifficulty()).toBe('hard')
  })

  it('只調整玩家對手那一方；多人連線一律中等', () => {
    expect(aiDiff('elf', 'easy', false)).toEqual({ goblin: DIFF.easy.goblin, elf: DIFF.normal.elf })
    expect(aiDiff('goblin', 'hard', false)).toEqual({ goblin: DIFF.normal.goblin, elf: DIFF.hard.elf })
    expect(aiDiff('goblin', 'easy', true)).toBe(DIFF.normal)
  })

  it('困難的哥布林比較會救人、簡單的比較自私；困難的精靈反應比較快', () => {
    expect(DIFF.easy.goblin.rescueChance).toBeLessThan(DIFF.normal.goblin.rescueChance)
    expect(DIFF.hard.goblin.rescueChance).toBeGreaterThan(DIFF.normal.goblin.rescueChance)
    expect(DIFF.easy.elf.reaction).toBeGreaterThan(DIFF.normal.elf.reaction)
    expect(DIFF.hard.elf.reaction).toBeLessThan(DIFF.normal.elf.reaction)
  })
})
