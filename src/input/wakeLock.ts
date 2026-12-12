// 連線對局中讓螢幕保持亮著（Screen Wake Lock API）：手機自動熄螢幕會讓瀏覽器暫停網頁，
// 房主一暫停全房都會斷線。切回頁面時鎖會被系統釋放，要重新取得。不支援的瀏覽器什麼都不做
type Sentinel = { release(): Promise<void> }
type WakeLockNav = { wakeLock?: { request(type: 'screen'): Promise<Sentinel> } }

export function keepScreenAwake(): () => void {
  const nav = navigator as unknown as WakeLockNav
  if (!nav.wakeLock) return () => {}
  let lock: Sentinel | null = null
  let stopped = false
  const acquire = () => {
    if (stopped || document.visibilityState !== 'visible') return
    nav.wakeLock!.request('screen').then(
      (l) => {
        if (stopped) void l.release().catch(() => {})
        else lock = l
      },
      () => {
        /* 省電模式、沒有使用者互動等情況會被拒絕，忽略 */
      },
    )
  }
  const onVis = () => document.visibilityState === 'visible' && acquire()
  document.addEventListener('visibilitychange', onVis)
  acquire()
  return () => {
    stopped = true
    document.removeEventListener('visibilitychange', onVis)
    void lock?.release().catch(() => {})
    lock = null
  }
}
