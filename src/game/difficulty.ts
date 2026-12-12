import { store } from '../crazygames'
import { loadStats } from '../stats'
import type { Role } from './config'

// 單機電腦難度：只影響「電腦那一方」的 AI。多人連線一律是中等（normal）。
// 玩家當精靈 → 調整 AI 哥布林（簡單：消極自私、比較晚發現精靈；困難：積極救人、常用大招）
// 玩家當哥布林 → 調整 AI 精靈（簡單：找人慢、反應慢；困難：無情、積極追捕）
// normal 的每一個值都等於原本寫死的數值，亂數的呼叫順序也不變，原本的平衡量測與 golden master 不受影響
export type Difficulty = 'easy' | 'normal' | 'hard'
export const DIFFICULTIES: readonly Difficulty[] = ['easy', 'normal', 'hard']
export function isDifficulty(v: unknown): v is Difficulty {
  return v === 'easy' || v === 'normal' || v === 'hard'
}

export interface GoblinDiff {
  // 隊友被打包時跑去救人的機率、會去救的最遠距離
  rescueChance: number
  rescueRange: number
  // 被打包時使用大招掙脫的機率
  ultChance: number
  // 看得見精靈的最遠距離（視線）、看見後持續逃跑的秒數、精靈多近時衝刺逃跑
  sight: number
  fearTime: number
  fleeDash: number
}

export interface ElfDiff {
  // AI 精靈移動速度倍率、反應時間倍率、視野倍率
  speed: number
  reaction: number
  sight: number
  // 開局多久之後才開始行動（秒）
  startDelay: number
  // 巡邏時「聽到」哥布林的機率倍率（豎琴：洞外的哥布林；遊俠：含洞內）
  hear: number
  // 巡邏到一個點後停下來張望的秒數
  patrolWait: number
  // 開局這麼多秒內，玩家所在的洞被巡邏到的權重乘上 playerCaveWeight（< 1：先放玩家一馬；> 1：先找玩家）
  playerCaveTime: number
  playerCaveWeight: number
  // 紫晶精靈：開局多久之後才會開刺客之眼找人（加在 CONFIG.violin.aiEyeAfter 上）
  eyeDelay: number
  // 遊俠精靈：箭的瞄準誤差倍率
  aim: number
  // 紫晶精靈：兩次刺客之眼之間至少隔幾秒（從上一次開圖算起；技能本身的冷卻另計）
  eyeGap: number
  // 最終狩獵時 AI 精靈感知全部哥布林的秒數（不超過 CONFIG.finalHunt）。
  // 玩家精靈的小地圖照 CONFIG.finalHunt（120 秒）；AI 精靈中等維持改成 120 秒之前的 70 秒，玩家當哥布林的難度才不會跟著變
  huntSense: number
}

export const DIFF: Record<Difficulty, { goblin: GoblinDiff; elf: ElfDiff }> = {
  easy: {
    goblin: { rescueChance: 0.15, rescueRange: 14, ultChance: 0.2, sight: 15, fearTime: 3, fleeDash: 4.5 },
    elf: { speed: 0.97, reaction: 1.4, sight: 0.85, startDelay: 12, hear: 0.5, patrolWait: 2.6, playerCaveTime: 150, playerCaveWeight: 0.25, eyeDelay: 40, aim: 2, eyeGap: 50, huntSense: 40 },
  },
  normal: {
    goblin: { rescueChance: 0.6, rescueRange: 30, ultChance: 0.5, sight: 24, fearTime: 5, fleeDash: 8 },
    elf: { speed: 1, reaction: 1, sight: 1, startDelay: 6, hear: 1, patrolWait: 1.2, playerCaveTime: 90, playerCaveWeight: 0.25, eyeDelay: 0, aim: 1, eyeGap: 0, huntSense: 70 },
  },
  hard: {
    goblin: { rescueChance: 0.95, rescueRange: 55, ultChance: 0.85, sight: 26, fearTime: 6, fleeDash: 9 },
    elf: { speed: 1.04, reaction: 0.6, sight: 1.2, startDelay: 4, hear: 3, patrolWait: 0.5, playerCaveTime: 240, playerCaveWeight: 1.6, eyeDelay: 0, aim: 0.7, eyeGap: 0, huntSense: 120 },
  },
}

// 這一局 AI 用的難度：多人或沒有指定時是 normal；只調整玩家對手那一方
export function aiDiff(role: Role, d: Difficulty, online: boolean) {
  if (online || d === 'normal') return DIFF.normal
  return { goblin: role === 'elf' ? DIFF[d].goblin : DIFF.normal.goblin, elf: role === 'goblin' ? DIFF[d].elf : DIFF.normal.elf }
}

// ───── 設定（存在 CrazyGames 存檔，不可用時為 localStorage）─────
const KEY = 'goblin-game:difficulty'

// 玩家在設定裡選過的難度；沒選過為 null
export function savedDifficulty(): Difficulty | null {
  try {
    const v = store.getItem(KEY)
    return isDifficulty(v) ? v : null
  } catch {
    return null
  }
}

export function saveDifficulty(d: Difficulty) {
  try {
    store.setItem(KEY, d)
  } catch {
    /* 無痕模式等情況忽略 */
  }
}

// 新手教學：還沒打完任何一局（戰績為 0）
export function inTutorial() {
  const s = loadStats()
  return s.elfWins + s.goblinWins === 0
}

// 設定畫面顯示的難度：沒選過就是預設的中等
export function settingDifficulty(): Difficulty {
  return savedDifficulty() ?? 'normal'
}

// 單機開局時實際使用的難度：玩家選過就照選的；沒選過時，新手教學那一局用簡單，之後是預設的中等
export function soloDifficulty(): Difficulty {
  return savedDifficulty() ?? (inTutorial() ? 'easy' : 'normal')
}
