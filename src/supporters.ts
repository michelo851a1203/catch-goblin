import { isItch } from './platform'

// 贊助入口：只在 itch.io 版本顯示（CrazyGames 等入口站不允許導向外部付款頁）
export const showSupport = isItch
// itch.io 的贊助視窗；在遊戲 iframe 裡用新分頁開啟
export const SUPPORT_URL = 'https://michelo851a1203.itch.io/run-goblins/purchase'

// 感謝名單：有人贊助後，把對方留的名字加在這裡（依贊助時間先後），push 到 itchio 分支即會更新
// 只放對方同意公開的名稱；不要放 email 或真實姓名
export const SUPPORTERS: string[] = []

export function openSupport() {
  window.open(SUPPORT_URL, '_blank', 'noopener')
}
