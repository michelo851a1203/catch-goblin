import { reactive } from 'vue'
import Peer, { type DataConnection, type PeerOptions } from 'peerjs'
import { MAX_PLAYERS, VOTE_SECONDS, assignSlots, canPick, pickMap, tallyVotes, type Pick, type Slot } from './assign'
import { store } from '../crazygames'
import { iceServers } from './ice'
import { NAME_MAX, cleanName } from './names'
import { isCrazyGames, isItch } from '../platform'
import { t } from '../i18n'
import { isElfKind, isMapId, randomElfKind, type ElfKind, type MapId } from '../game/config'

// 多人連線：使用 PeerJS（WebRTC P2P）。預設使用 PeerJS 的公用信令伺服器，可用 VITE_PEER_* 改成自架的 PeerServer。
// PeerJS 內建的 TURN 網域已無法解析，TURN 改由 Cloudflare 提供（見 ./ice.ts 與 worker/turn）。
// 建立房間的玩家是房主，負責整場模擬；其他玩家只傳送自己的操作，接收房主廣播的狀態。
// 房主以固定前綴 + 6 碼房號註冊 peer id，加入者直接用房號連線，所以不需要大廳列表。
// 各平台的版本與設定不同（CrazyGames／itch.io 是短局、網站版是長局），房號互不相通
const ID_PREFIX = isCrazyGames ? 'elf-and-goblins-cg-' : isItch ? 'elf-and-goblins-itch-' : 'elf-and-goblins-'
const env = import.meta.env
const SIGNALING: PeerOptions = env.VITE_PEER_HOST
  ? {
      host: env.VITE_PEER_HOST,
      port: Number(env.VITE_PEER_PORT) || 443,
      path: env.VITE_PEER_PATH || '/',
      key: env.VITE_PEER_KEY || 'peerjs',
      secure: true,
    }
  : {}
async function peerOptions(): Promise<PeerOptions> {
  return { ...SIGNALING, config: { iceServers: await iceServers() } }
}
// 通訊格式版本：不同版本的遊戲不能同房
const PROTO = 5
const TIMEOUT = 15000
// ICE 斷線後等待恢復的時間，超過就視為對方離線
const ICE_GRACE = 8000
const RECONNECT_DELAY = 3000
// 加入者：房主斷線後等待房主回來的時間（手機房主鎖螢幕、切 App 時連線會被系統暫停），期間每 HOST_RETRY 毫秒重連一次
const HOST_GRACE = 60000
const HOST_RETRY = 3000
// ───── 房主端的防濫用限制 ─────
// 連上後這段時間內沒有被接受為玩家（沒送 hello、或 hello 不合格）就斷開，避免陌生連線一直掛著偷看廣播
const HELLO_TIMEOUT = TIMEOUT
// 送出 reject 後等一下再斷線，讓對方收得到原因
const REJECT_LINGER = 1000
// 同時保留的連線上限：玩家 + 幾條正在握手的連線；超過的新連線直接回絕
const MAX_CONNS = MAX_PLAYERS + 3
// 房主收到的單一訊息大小上限（加入者只會送操作、暱稱這類小訊息）
const MAX_MSG_BYTES = 4096
// 每條連線的訊息速率（token bucket）：加入者正常約 20 則/秒（位置）+ 零星技能，超過的訊息直接丟掉
const MSG_RATE = 40
const MSG_BURST = 80
// 同一個 peer 重開同名通道的次數上限（正常網路重連只會有幾次）
const MAX_SWAPS = 4
// CrazyGames 使用者名稱最長 20 字元
export { NAME_MAX }
const NAME_KEY = 'goblin-game.nickname'
const REJOIN_KEY = 'goblin-game.rejoin'

// 重新連線用的識別碼：同一個房號沿用上次的識別碼（關閉遊戲、斷線後重新輸入房號即可回到原本的角色）
function rejoinToken(code: string) {
  try {
    const last = JSON.parse(localStorage.getItem(REJOIN_KEY) ?? 'null') as { code?: string; token?: string } | null
    if (last?.code === code && typeof last.token === 'string') return last.token
  } catch {
    /* 格式錯誤就重新產生 */
  }
  const token = Math.random().toString(36).slice(2, 12)
  try {
    localStorage.setItem(REJOIN_KEY, JSON.stringify({ code, token }))
  } catch {
    /* 存不了就只能以新玩家身分加入 */
  }
  return token
}

// 暱稱的清理與不雅字詞過濾見 names.ts
export { cleanName }
// 平台（CrazyGames）登入的使用者名稱：有的話一律使用，不能改（CrazyGames 規定多人遊戲顯示平台使用者名稱）
let lockedName = ''
export function lockName(name: string) {
  lockedName = cleanName(name)
  if (lockedName) saveName(lockedName)
}
export function nameLocked() {
  return !!lockedName
}
// 大廳顯示用：沒填暱稱時顯示「玩家N」
export function displayName(p: { n: number; name: string }) {
  return p.name || t('playerN', { n: p.n })
}
export function loadName() {
  if (lockedName) return lockedName
  try {
    return cleanName(store.getItem(NAME_KEY))
  } catch {
    return ''
  }
}
export function saveName(name: string) {
  try {
    store.setItem(NAME_KEY, name)
  } catch {
    /* 無痕模式等情況存不了，只影響下次預設值 */
  }
}

export type RoomError = 'full' | 'notFound' | 'started' | 'netFail' | 'hostLeft' | 'version' | 'kicked'
// 房號長度：6 碼（100 萬種）讓陌生人難以逐一嘗試、闖進別人的私人房間
export const CODE_LEN = 6
export const CODE_RE = new RegExp(`^\\d{${CODE_LEN}}$`)
function randomCode() {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 10 ** CODE_LEN
  return String(n).padStart(CODE_LEN, '0')
}
// 房間的生命週期：連線中 → 大廳 → 投票選地形 → 遊戲中 → 大廳…；任何時候都可能 → 已關閉（離開、被拒絕、房主離開、斷線，不會再回來）
export type RoomPhase = 'connecting' | 'lobby' | 'voting' | 'playing' | 'closed'

// 投票選地形：房主按下開始時已分配好角色（決定每個人的票數），倒數結束（或全員投完）後開局
export interface MapVote {
  slots: [string, Slot][]
  kind: ElfKind
  // 玩家 id → 投的地形
  votes: Record<string, MapId>
  // 本機時鐘（Date.now()）的截止時間
  endsAt: number
}

export interface LobbyPlayer {
  id: string
  n: number // 玩家編號 1~9（房主是 1）
  pick: Pick
  // 選精靈時的角色（豎琴 / 紫晶）
  elf?: ElfKind
  name: string // 空字串時顯示「玩家N」
}

// 開局後交給 Game 使用的連線介面
export interface NetLink {
  host: boolean
  me: Slot
  // 這一局的精靈角色（選精靈的玩家決定；精靈由 AI 控制時由房主隨機）
  elfKind: ElfKind
  // 這一局的地形（投票決定）
  map: MapId
  // 其他真人玩家：peer id → 角色
  peers: Map<string, Slot>
  // 角色 → 玩家編號（含自己）
  numbers: Map<Slot, number>
  // 角色 → 暱稱（含自己；沒填暱稱時為空字串）
  names: Map<Slot, string>
  // 房主：廣播給所有人；其他玩家：傳給房主
  send(msg: object, reliable: boolean): void
  listen(fn: (from: string, msg: { t: string }) => void): () => void
  onLeave(fn: (peer: string) => void): () => void
  // 房主：斷線的玩家重新連回來（prev 是原本的角色），回傳分配到的角色；回傳 null 表示不能加入
  onRejoin(fn: (peer: string, prev: Slot, name: string, n: number) => Slot | null): () => void
}

type LobbyMsg =
  | { t: 'hello'; v: number; name: string; token: string }
  | { t: 'pick'; pick: Pick; elf?: ElfKind }
  | { t: 'name'; name: string }
  | { t: 'lobby'; players: LobbyPlayer[] }
  | { t: 'reject'; why: RoomError }
  | { t: 'vote'; slots: [string, Slot][]; kind: ElfKind; votes: Record<string, MapId>; ms: number }
  | { t: 'mapVote'; map: MapId }
  | { t: 'start'; slots: [string, Slot][]; kind?: ElfKind; map?: MapId }
  // 房主主動離開（不是斷線）：加入者不用等房主回來
  | { t: 'bye' }

interface Conn {
  reliable?: DataConnection
  unreliable?: DataConnection
  connected: boolean
  iceTimer: number
  // 房主：等待 hello 的計時器
  helloTimer: number
  // 房主：已送出 reject，等待斷線中（不再處理對方的訊息）
  rejected: boolean
  // 同名通道被重開的次數
  swaps: number
  // 房主：訊息速率限制
  tokens: number
  lastRefill: number
}

class RoomFail extends Error {
  why: RoomError
  idTaken = false // 房號已被使用（建立房間時換一個重試）
  constructor(why: RoomError) {
    super(why)
    this.why = why
  }
}

export class Room {
  readonly state = reactive({
    phase: 'connecting' as RoomPhase,
    code: '',
    host: false,
    me: '',
    players: [] as LobbyPlayer[],
    vote: null as MapVote | null,
    // 加入者：房主斷線、等待房主回來的截止時間（Date.now()）；0＝沒有在等
    hostWait: 0,
  })
  // 開局（房主按下開始、或收到房主的開局訊息）
  onStart: ((link: NetLink) => void) | null = null
  // 房間關閉（被拒絕、房主離開、斷線）；自己離開時 why 為 null
  onClose: ((why: RoomError | null) => void) | null = null

  private peer: Peer
  // 每位對方兩條資料通道：reliable 與 unreliable（不保證順序，對應遊戲狀態廣播）
  private conns = new Map<string, Conn>()
  // 連線階段的 PeerJS 錯誤交給正在等待的 Promise
  private pendingFail: ((why: RoomFail) => void) | null = null
  // 關閉分頁 / 離開頁面時主動斷線（房主先告訴大家不用等）。persisted＝頁面進入 bfcache、之後可能回來，不斷線
  private unload = (e: PageTransitionEvent) => {
    if (e.persisted) return
    if (this.state.host) this.broadcast({ t: 'bye' })
    this.peer.destroy()
  }
  private hostWaitTimer = 0
  // 房主送出 bye 後稍等再斷線，讓訊息送得出去
  private byeSent = false
  private hostRetryTimer = 0
  private hostId = ''
  private gameListeners = new Set<(from: string, msg: { t: string }) => void>()
  private leaveListeners = new Set<(peer: string) => void>()
  private welcomed: (() => void) | null = null
  private name = loadName()
  private token = ''
  private link: NetLink | null = null
  private rejoinHandler: ((peer: string, prev: Slot, name: string, n: number) => Slot | null) | null = null
  // 房主：peer id → 重新連線識別碼；遊戲中斷線的玩家（識別碼 → 原本的資料）
  private tokens = new Map<string, string>()
  private dropped = new Map<string, LobbyPlayer & { slot: Slot }>()
  // 房主：被踢出的 peer id 與重新連線識別碼（這個房間不再接受）
  private banned = new Set<string>()
  // 房主：投票倒數 / 全員投完後的開局計時器
  private voteTimer = 0

  private constructor(opts: PeerOptions, id?: string) {
    this.peer = id ? new Peer(id, opts) : new Peer(opts)
    // 只有房主接受別人連進來；加入者只連房主，陌生人直接連加入者（例如從大廳名單拿到 peer id、想取得對方 IP 或塞訊息）一律關閉
    this.peer.on('connection', (c) => (this.state.host ? this.attachConn(c) : c.close()))
    this.peer.on('error', (e) => {
      const why = e.type === 'peer-unavailable' ? 'notFound' : 'netFail'
      const fail = new RoomFail(why)
      fail.idTaken = e.type === 'unavailable-id'
      this.pendingFail?.(fail)
    })
    // 只是跟信令伺服器斷線：已建立的 P2P 連線不受影響，持續嘗試連回去，新玩家與重新連線的玩家才找得到房間
    this.peer.on('disconnected', () => {
      if (this.closed) return
      setTimeout(() => {
        if (!this.closed && this.peer.disconnected && !this.peer.destroyed) this.peer.reconnect()
      }, RECONNECT_DELAY)
    })
    // 關閉分頁時主動斷線，對方才能立刻知道
    window.addEventListener('pagehide', this.unload)
  }

  // 建立房間：隨機產生沒人用的 6 碼數字房號（已被使用的 id 伺服器會拒絕）
  static async create(): Promise<Room> {
    const opts = await peerOptions()
    for (let i = 0; i < 10; i++) {
      const code = randomCode()
      const room = new Room(opts, ID_PREFIX + code)
      try {
        await room.ready()
        room.hostId = room.peer.id
        Object.assign(room.state, { phase: 'lobby', code, host: true, me: room.peer.id, players: [{ id: room.peer.id, n: 1, pick: 'random', name: room.name }] })
        return room
      } catch (e) {
        room.dispose()
        if (!(e instanceof RoomFail && e.idTaken)) throw e instanceof RoomFail ? e.why : 'netFail'
      }
    }
    throw 'netFail'
  }

  // 依 6 碼房號加入；失敗時丟出 RoomError（人數已滿、已開局等由房主回覆）
  static async join(code: string): Promise<Room> {
    const room = new Room(await peerOptions())
    try {
      await room.ready()
      room.hostId = ID_PREFIX + code
      room.token = rejoinToken(code)
      room.state.code = code
      room.state.me = room.peer.id
      const welcome = new Promise<void>((resolve) => (room.welcomed = resolve))
      const peerFail = new Promise<never>((_, reject) => (room.pendingFail = reject))
      room.attachConn(room.peer.connect(room.hostId, { label: 'reliable', reliable: true, serialization: 'raw' }))
      room.attachConn(room.peer.connect(room.hostId, { label: 'unreliable', reliable: false, serialization: 'raw' }))
      // 等房主回覆大廳狀態（P2P 連線建立需要一點時間）
      await Promise.race([welcome, peerFail, room.failAfter(TIMEOUT), room.closedPromise()])
      room.pendingFail = null
      return room
    } catch (e) {
      room.dispose()
      throw e instanceof RoomFail ? e.why : 'netFail'
    }
  }

  private get closed() {
    return this.state.phase === 'closed'
  }

  // 已開局時的連線介面（重新連線時，開局訊息可能比 onStart 設定得還早）
  get current() {
    return this.link
  }

  get isHost() {
    return this.state.host
  }

  setPick(pick: Pick, elf?: ElfKind) {
    if (this.state.phase !== 'lobby') return
    if (this.state.host) this.applyPick(this.state.me, pick, elf)
    else this.sendTo(this.hostId, { t: 'pick', pick, elf })
  }

  get myName() {
    return this.name
  }

  setName(v: string) {
    const name = lockedName || cleanName(v)
    saveName(name)
    if (name === this.name) return
    this.name = name
    if (this.state.host) this.applyName(this.state.me, name)
    else this.sendTo(this.hostId, { t: 'name', name })
  }

  canPick(pick: Pick) {
    return canPick(this.state.players, this.state.me, pick)
  }

  // 房主按下開始：分配角色，進入投票選地形（倒數 VOTE_SECONDS 秒）
  start() {
    if (!this.state.host || this.state.phase !== 'lobby') return
    const slots = [...assignSlots(this.state.players)]
    const elfId = slots.find(([, slot]) => slot === 'elf')?.[0]
    const chosen = this.state.players.find((p) => p.id === elfId)?.elf
    const kind: ElfKind = chosen ?? randomElfKind()
    this.state.vote = { slots, kind, votes: {}, endsAt: Date.now() + VOTE_SECONDS * 1000 }
    this.state.phase = 'voting'
    this.broadcastVote()
    clearTimeout(this.voteTimer)
    this.voteTimer = window.setTimeout(() => this.finishVote(), VOTE_SECONDS * 1000)
  }

  // 投票（可以改票）
  vote(map: MapId) {
    if (this.state.phase !== 'voting') return
    if (this.state.host) this.applyVote(this.state.me, map)
    else this.sendTo(this.hostId, { t: 'mapVote', map })
  }

  // 這一局自己的角色（投票中才有）
  get mySlot(): Slot | undefined {
    return this.state.vote?.slots.find(([id]) => id === this.state.me)?.[1]
  }

  private broadcastVote() {
    const v = this.state.vote
    if (!v) return
    this.broadcast({ t: 'vote', slots: v.slots, kind: v.kind, votes: v.votes, ms: Math.max(0, v.endsAt - Date.now()) })
  }

  // 房主：記下一票；還在房間裡的玩家都投完時，稍等一下（讓大家看到最後一票）就開局
  private applyVote(id: string, map: unknown) {
    const v = this.state.vote
    if (this.state.phase !== 'voting' || !v || !isMapId(map) || !v.slots.some(([pid]) => pid === id)) return
    v.votes[id] = map
    this.broadcastVote()
    if (this.state.players.every((p) => v.votes[p.id])) {
      clearTimeout(this.voteTimer)
      this.voteTimer = window.setTimeout(() => this.finishVote(), 1200)
    }
  }

  // 房主：開票並開局。投票期間離開的玩家不算票，角色交給 AI
  private finishVote() {
    const s = this.state
    const v = s.vote
    clearTimeout(this.voteTimer)
    if (!s.host || s.phase !== 'voting' || !v) return
    const slots = v.slots.filter(([id]) => this.isPlayer(id))
    const map = pickMap(tallyVotes(v.votes, new Map(slots)))
    this.broadcast({ t: 'start', slots, kind: v.kind, map })
    // 遊戲中房間維持可被搜尋，斷線的玩家才能用房號連回來（新玩家仍會被拒絕）
    this.begin(slots, v.kind, map)
  }

  // 一局結束後回到大廳
  backToLobby() {
    if (this.closed || this.state.phase !== 'playing') return
    this.state.phase = 'lobby'
    this.state.vote = null
    this.link = null
    if (this.state.host) {
      this.dropped.clear()
      this.broadcast({ t: 'lobby', players: this.state.players })
    }
  }

  leave() {
    this.close(null)
  }

  // 房主：在大廳把玩家踢出房間（陌生人闖進私人房間、亂取名字等）。之後同一個 peer / 識別碼不能再加入這個房間
  kick(id: string) {
    const s = this.state
    if (!s.host || s.phase !== 'lobby' || id === s.me || !this.isPlayer(id)) return
    this.banned.add(id)
    const token = this.tokens.get(id)
    if (token) this.banned.add(token)
    this.reject(id, 'kicked')
  }

  // ───────────── 內部 ─────────────
  private ready() {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new RoomFail('netFail')), TIMEOUT)
      this.pendingFail = (e) => {
        clearTimeout(timer)
        reject(e)
      }
      this.peer.once('open', () => {
        clearTimeout(timer)
        this.pendingFail = null
        resolve()
      })
    })
  }

  // 兩條資料通道都打開才算連上；任一條關閉就算離線
  private attachConn(c: DataConnection) {
    const id = c.peer
    if (c.label !== 'reliable' && c.label !== 'unreliable') return c.close()
    let entry = this.conns.get(id)
    if (!entry) {
      // 房主：連線數已達上限，告知「人數已滿」後斷開，不佔用名額
      if (this.state.host && this.conns.size >= MAX_CONNS) return this.refuse(c)
      if (this.state.host && this.banned.has(id)) return c.close()
      entry = { connected: false, iceTimer: 0, helloTimer: 0, rejected: false, tokens: MSG_BURST, lastRefill: performance.now(), swaps: 0 }
      this.conns.set(id, entry)
      if (this.state.host) {
        const e = entry
        e.helloTimer = window.setTimeout(() => {
          if (!this.isPlayer(id)) this.dropConn(id, e)
        }, HELLO_TIMEOUT)
      }
    }
    const e = entry
    // 同一個 peer 又開了同名的通道（正常情況是網路重連）：關掉舊的，只認最新的一條。
    // 惡意客戶端若不斷重開（每條都會在房主端建立一個 WebRTC 連線），超過次數就整個斷開
    const prev = c.label === 'reliable' ? e.reliable : e.unreliable
    if (prev && prev !== c) {
      if (++e.swaps > MAX_SWAPS) {
        // 這個房間不再接受這個 peer（否則斷開後又能馬上重來一輪）
        if (this.state.host) this.banned.add(id)
        c.close()
        return this.dropConn(id, e)
      }
      if (c.label === 'reliable') e.reliable = c
      else e.unreliable = c
      prev.close()
    } else if (c.label === 'reliable') e.reliable = c
    else e.unreliable = c
    // 這條通道是否仍是這個 peer 目前使用中的那一條（被取代或已移除的通道，事件一律忽略）
    const current = () => this.conns.get(id) === e && (c.label === 'reliable' ? e.reliable : e.unreliable) === c
    c.on('open', () => {
      if (!current() || e.connected || !e.reliable?.open || !e.unreliable?.open) return
      e.connected = true
      // 加入者連上房主後打招呼，由房主決定是否接受
      if (!this.state.host && id === this.hostId) this.sendTo(id, { t: 'hello', v: PROTO, name: this.name, token: this.token })
    })
    c.on('data', (data) => {
      if (typeof data !== 'string' || !current()) return
      // 房主：限制大小與速率（加入者只會收到房主的訊息，快照可能超過這個大小）
      if (this.state.host && (e.rejected || data.length > MAX_MSG_BYTES || !this.takeToken(e))) return
      try {
        this.onMessage(id, JSON.parse(data))
      } catch {
        /* 格式錯誤的訊息直接忽略 */
      }
    })
    c.on('close', () => {
      if (current()) this.dropConn(id, e)
    })
    c.on('error', () => {})
    c.on('iceStateChanged', (state) => {
      if (!current()) return
      clearTimeout(e.iceTimer)
      if (state === 'disconnected') e.iceTimer = window.setTimeout(() => this.dropConn(id, e), ICE_GRACE)
      else if (state === 'failed' || state === 'closed') this.dropConn(id, e)
    })
  }

  private dropConn(id: string, e: Conn) {
    if (this.conns.get(id) !== e) return
    clearTimeout(e.iceTimer)
    clearTimeout(e.helloTimer)
    this.conns.delete(id)
    e.reliable?.close()
    e.unreliable?.close()
    this.onDisconnected(id)
  }

  private failAfter(ms: number) {
    return new Promise<never>((_, reject) => setTimeout(() => reject(new RoomFail('netFail')), ms))
  }

  private closedPromise() {
    return new Promise<never>((_, reject) => {
      const prev = this.onClose
      this.onClose = (why) => {
        this.onClose = prev
        reject(new RoomFail(why ?? 'netFail'))
      }
    })
  }

  private sendTo(peer: string, msg: LobbyMsg | object, reliable = true) {
    // 只看要用的那條通道：對方的 hello 可能比另一條通道的 open 事件先到
    const e = this.conns.get(peer)
    const c = reliable ? e?.reliable : e?.unreliable
    if (!c?.open) return
    try {
      void c.send(JSON.stringify(msg))
    } catch {
      /* 對方剛斷線 */
    }
  }

  // 房主：只廣播給已被接受的玩家；還在握手、或被拒絕的連線收不到大廳與遊戲狀態
  private broadcast(msg: LobbyMsg | object, reliable = true) {
    for (const p of this.state.players) if (p.id !== this.state.me) this.sendTo(p.id, msg, reliable)
  }

  private isPlayer(id: string) {
    return this.state.players.some((p) => p.id === id)
  }

  // 房主：回絕並在對方收到原因後斷線
  private reject(id: string, why: RoomError) {
    const e = this.conns.get(id)
    if (!e || e.rejected) return
    this.sendTo(id, { t: 'reject', why })
    e.rejected = true
    setTimeout(() => this.dropConn(id, e), REJECT_LINGER)
  }

  // 房主：超過連線上限的新連線，不記錄在 conns，打開後送出 reject 就關閉
  private refuse(c: DataConnection) {
    c.on('error', () => {})
    // unreliable 通道晚一點關，避免對方先偵測到斷線、看不到「人數已滿」
    if (c.label !== 'reliable') {
      c.on('open', () => setTimeout(() => c.close(), REJECT_LINGER * 2))
      setTimeout(() => c.open || c.close(), HELLO_TIMEOUT)
      return
    }
    c.on('open', () => {
      try {
        void c.send(JSON.stringify({ t: 'reject', why: 'full' }))
      } catch {
        /* 對方剛斷線 */
      }
      setTimeout(() => c.close(), REJECT_LINGER)
    })
    // 對方一直沒打開通道也不要掛著
    setTimeout(() => c.open || c.close(), HELLO_TIMEOUT)
  }

  // 房主：每條連線的訊息速率限制
  private takeToken(e: Conn) {
    const now = performance.now()
    e.tokens = Math.min(MSG_BURST, e.tokens + ((now - e.lastRefill) / 1000) * MSG_RATE)
    e.lastRefill = now
    if (e.tokens < 1) return false
    e.tokens--
    return true
  }

  private onMessage(from: string, m: LobbyMsg | { t: string }) {
    const s = this.state
    if (s.host) {
      if (m.t === 'hello') {
        const v = (m as { v: number }).v
        if (v !== PROTO) return this.reject(from, 'version')
        const token = String((m as { token?: unknown }).token ?? '').slice(0, 20)
        if (this.banned.has(from) || (token && this.banned.has(token))) return this.reject(from, 'kicked')
        if (s.phase === 'playing') return this.rejoin(from, token, cleanName((m as { name?: unknown }).name))
        const known = this.isPlayer(from)
        // 投票選地形中：角色已經分配好，新玩家等下一局；原本就在房間裡的玩家（重新連線）收到目前的大廳與投票狀態
        if (s.phase === 'voting') {
          if (!known) return this.reject(from, 'started')
          this.sendTo(from, { t: 'lobby', players: s.players })
          this.broadcastVote()
          return
        }
        if (!known && s.players.length >= MAX_PLAYERS) return this.reject(from, 'full')
        // 同一個識別碼已經在房間內（例如同一個瀏覽器開兩個分頁）時不記錄，避免互相頂替
        if (token && ![...this.tokens.values()].includes(token)) this.tokens.set(from, token)
        if (!known) {
          let n = 1
          while (s.players.some((p) => p.n === n)) n++
          s.players.push({ id: from, n, pick: 'random', name: cleanName((m as { name?: unknown }).name) })
        }
        this.broadcast({ t: 'lobby', players: s.players })
        return
      }
      // 還沒被接受為玩家的連線只能送 hello
      if (!this.isPlayer(from)) return
      if (m.t === 'pick') return s.phase === 'lobby' ? this.applyPick(from, (m as { pick: Pick }).pick, (m as { elf?: unknown }).elf) : undefined
      if (m.t === 'mapVote') return this.applyVote(from, (m as { map?: unknown }).map)
      if (m.t === 'name') return this.applyName(from, cleanName((m as { name?: unknown }).name))
    } else if (from === this.hostId) {
      if (m.t === 'lobby') {
        s.players = (m as { players: LobbyPlayer[] }).players
        if (s.phase === 'connecting') s.phase = 'lobby'
        // 房主回來了（遊戲中房主接著會送 start，重新進入這一局）
        this.stopHostWait()
        this.welcomed?.()
        this.welcomed = null
        return
      }
      if (m.t === 'reject') return this.close((m as { why: RoomError }).why)
      if (m.t === 'bye') return this.close('hostLeft')
      if (m.t === 'vote') {
        // 還在結算畫面的玩家也直接進入投票
        const v = m as { slots?: unknown; kind?: unknown; votes?: unknown; ms?: unknown }
        if (!Array.isArray(v.slots) || (s.phase !== 'lobby' && s.phase !== 'voting' && s.phase !== 'playing')) return
        const votes: Record<string, MapId> = {}
        if (v.votes && typeof v.votes === 'object') for (const [id, map] of Object.entries(v.votes)) if (isMapId(map)) votes[id] = map
        const ms = Math.min(VOTE_SECONDS * 1000, Math.max(0, Number(v.ms) || 0))
        s.vote = { slots: v.slots as [string, Slot][], kind: isElfKind(v.kind) ? v.kind : 'harp', votes, endsAt: Date.now() + ms }
        if (s.phase === 'playing') this.link = null
        s.phase = 'voting'
        return
      }
      if (m.t === 'start') {
        // 還在結算畫面的玩家也直接進入下一局
        const { kind, map } = m as { kind?: unknown; map?: unknown }
        if (s.players.some((p) => p.id === s.me)) this.begin((m as { slots: [string, Slot][] }).slots, isElfKind(kind) ? kind : 'harp', isMapId(map) ? map : 'meadow')
        return
      }
    }
    // 其餘是遊戲中的訊息；只接受房主 ⇄ 玩家之間的通訊
    if (s.phase === 'playing' && (s.host ? this.isPlayer(from) : from === this.hostId)) for (const fn of this.gameListeners) fn(from, m)
  }

  private applyPick(id: string, pick: Pick, elf?: unknown) {
    const s = this.state
    const p = s.players.find((x) => x.id === id)
    if (!p) return
    if ((pick === 'elf' || pick === 'goblin' || pick === 'random') && canPick(s.players, id, pick)) {
      const kind = pick === 'elf' ? (isElfKind(elf) ? elf : 'harp') : undefined
      if (p.pick === pick && p.elf === kind) return
      p.pick = pick
      if (kind) p.elf = kind
      else delete p.elf
      this.broadcast({ t: 'lobby', players: s.players })
      return
    }
    // 不合法的選擇：只回給送出的人，讓對方畫面回到正確狀態（不必每次都廣播給所有人）
    if (id === s.me) this.broadcast({ t: 'lobby', players: s.players })
    else this.sendTo(id, { t: 'lobby', players: s.players })
  }

  // 房主：遊戲中有人用房號連回來。只接受這一局中途斷線的玩家，由 Game 決定接手哪個角色
  private rejoin(from: string, token: string, name: string) {
    const s = this.state
    // 重新整理頁面時，房主可能還沒偵測到舊連線斷開：同一個識別碼連回來就先把舊連線當作離線
    const stale = token ? [...this.tokens].find(([id, tk]) => tk === token && id !== from)?.[0] : undefined
    if (stale) this.onDisconnected(stale)
    const link = this.link
    // 房主還沒發現斷線、對方就用新的通道連回來了（例如房主手機剛解鎖）：仍是同一位玩家，重送開局訊息讓對方回到這一局
    if (link && token && this.isPlayer(from) && this.tokens.get(from) === token) {
      this.sendTo(from, { t: 'lobby', players: s.players })
      this.sendTo(from, { t: 'start', slots: [[s.me, link.me], ...link.peers], kind: link.elfKind, map: link.map })
      return
    }
    const d = token ? this.dropped.get(token) : undefined
    if (!d || !link || this.isPlayer(from)) return this.reject(from, 'started')
    const player = { id: from, n: d.n, pick: d.pick, name: name || d.name }
    const slot = this.rejoinHandler?.(from, d.slot, player.name, player.n) ?? null
    if (slot === null) return this.reject(from, 'started')
    this.dropped.delete(token)
    this.tokens.set(from, token)
    s.players.push(player)
    s.players.sort((a, b) => a.n - b.n)
    this.broadcast({ t: 'lobby', players: s.players })
    this.sendTo(from, { t: 'start', slots: [[s.me, link.me], ...link.peers], kind: link.elfKind, map: link.map })
  }

  private applyName(id: string, name: string) {
    const s = this.state
    const p = s.players.find((x) => x.id === id)
    if (!p || p.name === name) return
    p.name = name
    this.broadcast({ t: 'lobby', players: s.players })
  }

  private onDisconnected(peer: string) {
    if (this.closed) return
    const s = this.state
    if (!s.host) {
      // 房主斷線：已經進入房間的話先等房主回來（手機房主鎖螢幕、切 App），逾時才關閉
      if (peer === this.hostId) {
        if (s.phase === 'connecting') this.close('hostLeft')
        else this.waitForHost()
      }
      return
    }
    const i = s.players.findIndex((p) => p.id === peer)
    const token = this.tokens.get(peer)
    this.tokens.delete(peer)
    if (i < 0) return
    const [p] = s.players.splice(i, 1)
    // 遊戲中斷線：記下原本的角色，之後可用同一個識別碼連回來
    const slot = this.link?.peers.get(peer)
    if (s.phase === 'playing' && token && slot !== undefined) this.dropped.set(token, { ...p, slot })
    this.broadcast({ t: 'lobby', players: s.players })
    // 投票中離開：收回這一票；剩下的人都投完了就開局
    const v = s.vote
    if (s.phase === 'voting' && v) {
      delete v.votes[peer]
      this.broadcastVote()
      if (s.players.every((x) => v.votes[x.id])) {
        clearTimeout(this.voteTimer)
        this.voteTimer = window.setTimeout(() => this.finishVote(), 1200)
      }
    }
    for (const fn of this.leaveListeners) fn(peer)
  }

  private begin(slots: [string, Slot][], elfKind: ElfKind, map: MapId) {
    const s = this.state
    const all = new Map(slots)
    const numbers = new Map<Slot, number>()
    const names = new Map<Slot, string>()
    for (const p of s.players) {
      const slot = all.get(p.id)
      if (slot === undefined) continue
      numbers.set(slot, p.n)
      names.set(slot, cleanName(p.name))
    }
    const me = all.get(s.me)
    // 角色分配裡沒有自己（不合法的開局訊息）：留在大廳，不要進入沒有連線介面的 playing
    if (me === undefined) return
    s.phase = 'playing'
    s.vote = null
    all.delete(s.me)
    // 加入者只跟房主通訊，其他加入者由房主的 AI 狀態一併廣播
    const peers = s.host ? all : new Map<string, Slot>()
    this.gameListeners.clear()
    this.leaveListeners.clear()
    this.rejoinHandler = null
    this.dropped.clear()
    const link: NetLink = {
      host: s.host,
      me,
      elfKind,
      map,
      peers,
      numbers,
      names,
      send: (msg, reliable) => (s.host ? this.broadcast(msg, reliable) : this.sendTo(this.hostId, msg, reliable)),
      listen: (fn) => (this.gameListeners.add(fn), () => this.gameListeners.delete(fn)),
      onLeave: (fn) => (this.leaveListeners.add(fn), () => this.leaveListeners.delete(fn)),
      onRejoin: (fn) => ((this.rejoinHandler = fn), () => (this.rejoinHandler = null)),
    }
    this.link = link
    this.onStart?.(link)
  }

  // 加入者：等待房主回來，期間定時重新連線（跟信令伺服器斷線時，由 peer 的 disconnected 處理重連）
  private waitForHost() {
    const s = this.state
    if (s.hostWait) return
    s.hostWait = Date.now() + HOST_GRACE
    this.hostWaitTimer = window.setTimeout(() => this.close('hostLeft'), HOST_GRACE)
    const retry = () => {
      if (this.closed || !s.hostWait) return
      if (!this.peer.disconnected && !this.peer.destroyed) this.connectHost()
      this.hostRetryTimer = window.setTimeout(retry, HOST_RETRY)
    }
    this.hostRetryTimer = window.setTimeout(retry, 1000)
  }

  private stopHostWait() {
    this.state.hostWait = 0
    clearTimeout(this.hostWaitTimer)
    clearTimeout(this.hostRetryTimer)
  }

  // 加入者：重新開兩條通道連房主；上一次還沒連上的嘗試直接丟掉（不觸發離線處理）
  private connectHost() {
    const old = this.conns.get(this.hostId)
    if (old?.connected) return
    if (old) {
      this.conns.delete(this.hostId)
      clearTimeout(old.iceTimer)
      old.reliable?.close()
      old.unreliable?.close()
    }
    this.attachConn(this.peer.connect(this.hostId, { label: 'reliable', reliable: true, serialization: 'raw' }))
    this.attachConn(this.peer.connect(this.hostId, { label: 'unreliable', reliable: false, serialization: 'raw' }))
  }

  private dispose() {
    this.state.phase = 'closed'
    this.stopHostWait()
    clearTimeout(this.voteTimer)
    for (const e of this.conns.values()) {
      clearTimeout(e.iceTimer)
      clearTimeout(e.helloTimer)
    }
    window.removeEventListener('pagehide', this.unload)
    if (this.byeSent) {
      const peer = this.peer
      setTimeout(() => peer.destroy(), 300)
    } else this.peer.destroy()
  }

  private close(why: RoomError | null) {
    if (this.closed) return
    // 房主主動離開：告訴大家不用等房主回來
    if (why === null && this.state.host) {
      this.broadcast({ t: 'bye' })
      this.byeSent = true
    }
    this.gameListeners.clear()
    this.leaveListeners.clear()
    this.rejoinHandler = null
    this.dispose()
    this.onClose?.(why)
  }
}
