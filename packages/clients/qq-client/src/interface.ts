import type { EventEmitter, EventHandler, MsgEmojiLikeEvent } from './events.js'
export type { MsgEmojiLikeEvent, MsgEmojiLikeItem } from './events.js'
import type {
  Chat,
  InputStatusEvent,
  MessageReceipt,
  RecallEvent,
  Sender,
  UnifiedMessage,
} from './message.js'
import type { ForwardMessage } from './types/index.js'


export interface ConnectionLostEvent {
  timestamp: number
  reason: string
  attempts?: number
  delayMs?: number
  code?: number
}

export interface ConnectionRestoredEvent {
  timestamp: number
  attempts?: number
}

export interface FriendRequestEvent {
  flag: string
  userId: string
  comment: string
  timestamp: number
  /**
   * 申请人昵称（NapCat 的 friend_request 大多不带，拿到才有）。
   * `userName` 是 QQEventBridge 读的那一列，两者同值。
   */
  nickname?: string
  userName?: string
}

/** `group.increase` / `group.decrease` 归一化后补的 OneBot 原始字段。 */
export interface GroupMemberEventMeta {
  /** `increase`: approve|invite；`decrease`: leave|kick|kick_me */
  subType?: string
  /** 操作者 QQ（踢人 / 审批进群） */
  operatorId?: string
}

/**
 * 戳一戳的原始动作信息（NapCat `notice.notify.poke`）。
 *
 * QQ 允许自定义动作（「拍了拍」「抱了抱」「摸了摸头」…），文案在 `raw_info` 的 nor 串里
 * （部分实现给 `poke_name` / `action`）。拿不到就留空，下游按默认的「戳了戳」渲染。
 */
export interface PokeEventMeta {
  /** OneBot 的 `sub_type`（`poke` / `poke_v2` …），个别实现直接给动作名 */
  subType?: string
  /** 动作原文，例如「拍了拍」 */
  action?: string
}

/** QQ 群名变更（NapCat `notice.notify.group_name`）。 */
export interface GroupNameChangeEvent {
  groupId: string
  name: string
  oldName?: string
  operatorId?: string
  timestamp?: number
}

/** QQ 群头像变更（NapCat 尚未上报，保留给上游兼容）。 */
export interface GroupAvatarChangeEvent {
  groupId: string
  operatorId?: string
  timestamp?: number
}

export interface GroupRequestEvent {
  flag: string
  groupId: string
  userId: string
  subType: 'add' | 'invite'
  comment: string
  timestamp: number
  /** 申请人昵称（NapCat 多半不带，拿到才有）；`userName` 供 QQEventBridge 读 */
  nickname?: string
  userName?: string
  /** 群名（NapCat 多半不带，拿到才有） */
  groupName?: string
}

export interface IQQClient extends EventEmitter {

  readonly uin: number

  readonly nickname: string

  readonly clientType: 'napcat' | 'qqofficial'

  isOnline: () => Promise<boolean>

  /**
   * 同步的连接状态（零 RPC）。
   *
   * `isOnline()` 打的是 `get_status`，WS 断开时它只会等到超时（默认 30s）；
   * 发送路径要用「现在能不能发」做前置判断，只能读本地 state。
   * 断开期间 NapCat 的调用会同步抛 `ConnectionClosedError(-1, '连接未建立…')`，
   * 转发链路据此把消息排进重连队列，而不是给用户一条失败回执。
   */
  isConnected?: () => boolean


  sendMessage: (chatId: string, message: UnifiedMessage) => Promise<MessageReceipt>

  sendGroupForwardMsg: (groupId: string, messages: any[]) => Promise<MessageReceipt>

  recallMessage: (messageId: string) => Promise<void>

  getMessage: (messageId: string) => Promise<UnifiedMessage | null>

  /**
   * NapCat `get_forward_msg`（参数只有 `{ id: ResID }`）。
   *
   * QQ 的合并转发只给一个 ResID，正文必须现取。第三个参数可以收紧预算：
   * 默认 8s，超时返回 `[]`，调用方据此把正文降级成 `[转发消息]`。
   * 同一 ResID 在短 TTL 内复用结果，并发调用共享同一个请求。
   */
  getForwardMsg: (
    messageId: string,
    fileName?: string,
    options?: { timeoutMs?: number },
  ) => Promise<ForwardMessage[]>

  /**
   * NapCat `get_file`。
   * 第二个参数可以收紧预算：默认走 Naplink 的 `api.timeout`(30s) + `retries`(3)，
   * 一旦 NapCat 的 `downloadRichMedia` 卡死就会被放大成 ~2 分钟。
   */
  getFile?: (fileId: string, options?: { timeoutMs?: number, retries?: number }) => Promise<any>

  callApi?: (method: string, params?: any) => Promise<any>

  /**
   * 带预算的 OneBot 调用（`get_file` / `get_record` 这类会卡死的媒体接口）。
   * 失败时抛出 NapCat 的原始错误，调用方据此写「真实原因」进日志。
   */
  callApiWithOptions?: (
    method: string,
    params?: any,
    options?: { timeoutMs?: number, retries?: number },
  ) => Promise<any>


  getStrangerInfo?: (userId: string, noCache?: boolean) => Promise<any>
  getVersionInfo?: () => Promise<any>

  hydrateMedia?: (message: any[]) => Promise<void>
  getImage?: (file: string) => Promise<any>
  /**
   * NapCat `get_record`：`file` 是段里的文件码（= `FileNapCatOneBotUUID` 的 key），
   * 带 `outFormat`（mp3/amr/wav…）时 NapCat 会解码 + 转码并回 `base64`。
   * 第三个参数可把预算收紧（默认 30s × 3 重试会被 NapCat 的 downloadRichMedia 放大成 2 分钟）。
   */
  getRecord?: (
    file: string,
    outFormat?: string,
    options?: { timeoutMs?: number, retries?: number },
  ) => Promise<any>

  sendPrivateMessage?: (userId: string, message: any) => Promise<any>
  sendGroupMessage?: (groupId: string, message: any) => Promise<any>
  setEssenceMessage?: (messageId: string) => Promise<any>
  deleteEssenceMessage?: (messageId: string) => Promise<any>
  getEssenceMessageList?: (groupId: string) => Promise<any>
  markMessageAsRead?: (messageId: string) => Promise<any>
  getGroupAtAllRemain?: (groupId: string) => Promise<number>
  getGroupSystemMsg?: () => Promise<any>
  sendFriendPoke?: (userId: string) => Promise<any>
  sendPoke?: (targetId: string, groupId?: string) => Promise<any>
  markGroupMsgAsRead?: (groupId: string) => Promise<any>
  markPrivateMsgAsRead?: (userId: string) => Promise<any>
  markAllMsgAsRead?: () => Promise<any>
  getGroupMsgHistory?: (params: { group_id: string, message_seq: number | string, count: number, reverse_order?: boolean }) => Promise<any>
  getFriendMsgHistory?: (params: { user_id: string, message_seq: number | string, count: number, reverse_order?: boolean }) => Promise<any>
  getRecentContact?: (count: number) => Promise<any>

  setGroupLeave?: (groupId: string, isDismiss?: boolean) => Promise<any>
  setGroupAnonymousBan?: (groupId: string, anonymousFlag: string, duration?: number) => Promise<any>

  uploadGroupFile?: (groupId: string, file: string | Uint8Array | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>, name: string) => Promise<any>
  uploadPrivateFile?: (userId: string, file: string | Uint8Array | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>, name: string) => Promise<any>
  setGroupPortrait?: (groupId: string, file: string | Uint8Array | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>) => Promise<any>
  getGroupFileSystemInfo?: (groupId: string) => Promise<any>
  getGroupRootFiles?: (groupId: string) => Promise<any>
  getGroupFilesByFolder?: (groupId: string, folderId: string) => Promise<any>
  getGroupFileUrl?: (groupId: string, fileId: string, busid?: number) => Promise<any>
  deleteGroupFile?: (groupId: string, fileId: string, busid?: number) => Promise<any>
  createGroupFileFolder?: (groupId: string, name: string, parentId?: string) => Promise<any>
  deleteGroupFolder?: (groupId: string, folderId: string) => Promise<any>
  downloadFile?: (url: string, threadCount?: number, headers?: Record<string, string>) => Promise<any>

  uploadFileStream?: (
    file: string | Uint8Array | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
    options?: {
      chunkSize?: number
      streamId?: string
      expectedSha256?: string
      fileRetention?: number
      filename?: string
      reset?: boolean
      verifyOnly?: boolean
    },
  ) => Promise<any>
  getUploadStreamStatus?: (streamId: string) => Promise<any>
  downloadFileStreamToFile?: (fileId: string, options?: { chunkSize?: number, filename?: string }) => Promise<{ path: string, info?: any }>
  downloadFileImageStreamToFile?: (fileId: string, options?: { chunkSize?: number, filename?: string }) => Promise<{ path: string, info?: any }>
  downloadFileRecordStreamToFile?: (fileId: string, outFormat?: string, options?: { chunkSize?: number, filename?: string }) => Promise<{ path: string, info?: any }>
  cleanStreamTempFile?: () => Promise<any>

  getOnlineClients?: (noCache?: boolean) => Promise<any>
  getRobotUinRange?: () => Promise<any>
  canSendImage?: () => Promise<any>
  canSendRecord?: () => Promise<any>
  getCookies?: (domain: string) => Promise<any>
  getCsrfToken?: () => Promise<any>
  getCredentials?: (domain: string) => Promise<any>
  setInputStatus?: (userId: string, eventType: number) => Promise<any>
  ocrImage?: (image: string, dot?: boolean) => Promise<any>
  translateEn2zh?: (words: string[]) => Promise<any>
  checkUrlSafely?: (url: string) => Promise<any>
  handleQuickOperation?: (context: any, operation: any) => Promise<any>
  getModelShow?: (model: string) => Promise<any>
  setModelShow?: (model: string, modelShow: string) => Promise<any>
  getPacketStatus?: () => Promise<any>

  getRkeyEx?: () => Promise<any>
  getRkeyServer?: () => Promise<any>
  getRkey?: () => Promise<any>
  setFriendRemark?: (userId: string, remark: string) => Promise<any>
  deleteFriend?: (userId: string) => Promise<any>
  getUnidirectionalFriendList?: () => Promise<any>
  setGroupRemark?: (groupId: string, remark: string) => Promise<any>
  getGroupInfoEx?: (groupId: string) => Promise<any>
  getGroupDetailInfo?: (groupId: string) => Promise<any>
  getGroupIgnoredNotifies?: () => Promise<any>
  getGroupShutList?: (groupId: string) => Promise<any>
  sendPrivateForwardMessage?: (params: any) => Promise<MessageReceipt>
  forwardFriendSingleMsg?: (userId: string, messageId: string) => Promise<any>
  forwardGroupSingleMsg?: (groupId: string, messageId: string) => Promise<any>
  sendForwardMsg?: (params: any) => Promise<any>
  sendGroupNotice?: (params: any) => Promise<any>
  getGroupNotice?: (groupId: string) => Promise<any>
  delGroupNotice?: (groupId: string, noticeId: string) => Promise<any>
  setOnlineStatus?: (status: number | string, extStatus: number | string, batteryStatus: number | string) => Promise<any>
  setDiyOnlineStatus?: (faceId: number | string, wording?: string, faceType?: number | string) => Promise<any>
  sendArkShare?: (params: any) => Promise<any>
  sendGroupArkShare?: (groupId: string) => Promise<any>
  getMiniAppArk?: (payload: any) => Promise<any>
  getAiCharacters?: (groupId: string, chatType?: number | string) => Promise<any>
  getAiRecord?: (groupId: string, character: string, text: string) => Promise<any>
  sendGroupAiRecord?: (groupId: string, character: string, text: string) => Promise<any>
  setGroupSign?: (groupId: string) => Promise<any>
  sendGroupSign?: (groupId: string) => Promise<any>
  getClientkey?: () => Promise<any>
  clickInlineKeyboardButton?: (params: any) => Promise<any>


  getFriendList: () => Promise<Sender[]>

  getGroupList: () => Promise<Chat[]>

  getGroupMemberList: (groupId: string) => Promise<Sender[]>

  getFriendInfo: (uin: string) => Promise<Sender | null>

  getGroupInfo: (groupId: string) => Promise<Chat | null>

  getGroupMemberInfo: (groupId: string, userId: string) => Promise<any>

  getUserInfo: (userId: string) => Promise<any>


  banUser?: (groupId: string, userId: string, duration: number) => Promise<void>

  unbanUser?: (groupId: string, userId: string) => Promise<void>

  kickUser?: (groupId: string, userId: string, rejectAddRequest?: boolean) => Promise<void>

  setGroupWholeBan?: (groupId: string, enable: boolean) => Promise<void>

  setGroupAdmin?: (groupId: string, userId: string, enable: boolean) => Promise<void>

  setGroupName?: (groupId: string, groupName: string) => Promise<void>

  setGroupSpecialTitle?: (groupId: string, userId: string, title: string, duration?: number) => Promise<void>

  handleFriendRequest?: (flag: string, approve: boolean, remark?: string) => Promise<void>

  handleGroupRequest?: (flag: string, subType: 'add' | 'invite', approve: boolean, reason?: string) => Promise<void>

  sendLike?: (userId: string, times?: number) => Promise<void>

  getGroupHonorInfo?: (groupId: string, type?: 'talkative' | 'performer' | 'legend' | 'strong_newbie' | 'emotion' | 'all') => Promise<any>

  // Interactive features
  setGroupBan?: (groupId: string, userId: string, duration?: number) => Promise<boolean>
  sendGroupPoke?: (groupId: string, userId: string) => Promise<boolean>
  setGroupCard?: (groupId: string, userId: string, card: string) => Promise<boolean>
  setMsgEmojiLike?: (messageId: string | number, emojiId: string | number, set?: boolean) => Promise<any>


  on: ((event: 'message', listener: (message: UnifiedMessage) => void) => this)
  & ((event: 'recall', listener: (event: RecallEvent) => void) => this)
  & ((event: 'friend.increase', listener: (friend: Sender) => void) => this)
  & ((event: 'friend.decrease', listener: (uin: string) => void) => this)
  & ((event: 'group.increase', listener: (groupId: string, member: Sender, meta?: GroupMemberEventMeta) => void) => this)
  & ((event: 'group.decrease', listener: (groupId: string, uin: string, meta?: GroupMemberEventMeta) => void) => this)
  & ((event: 'group.name', listener: (event: GroupNameChangeEvent) => void) => this)
  & ((event: 'group.avatar', listener: (event: GroupAvatarChangeEvent) => void) => this)
  & ((event: 'input.status', listener: (event: InputStatusEvent) => void) => this)
  & ((event: 'poke', listener: (chatId: string, operatorId: string, targetId: string, meta?: PokeEventMeta) => void) => this)
  & ((event: 'error', listener: (error: Error) => void) => this)
  & ((event: 'offline', listener: () => void) => this)
  & ((event: 'online', listener: () => void) => this)
  & ((event: 'connection:lost', listener: (data: ConnectionLostEvent) => void) => this)
  & ((event: 'connection:restored', listener: (data: ConnectionRestoredEvent) => void) => this)
  & ((event: 'self-info', listener: (data: { uin: number, nickname: string }) => void) => this)
  & ((event: 'request.friend', listener: (data: FriendRequestEvent) => void) => this)
  & ((event: 'request.group', listener: (data: GroupRequestEvent) => void) => this)
  & ((event: 'emoji_like', listener: (event: MsgEmojiLikeEvent) => void) => this)

  off: ((event: 'emoji_like', listener: (event: MsgEmojiLikeEvent) => void) => this)
  & ((event: string, listener: EventHandler) => this)

  once: ((event: 'emoji_like', listener: (event: MsgEmojiLikeEvent) => void) => this)
  & ((event: string, listener: EventHandler) => this)


  login: () => Promise<void>
  logout: () => Promise<void>
  destroy: () => Promise<void>
}

export interface BaseQQClientCreateParams {
  type: string
}

export type QQClientCreateParams = NapCatCreateParams | QQOfficialCreateParams | BaseQQClientCreateParams

export interface QQOfficialCreateParams {
  type: 'qqofficial'
  appId: string
  appSecret: string
  /** 是否开启频道私聊（私信）事件 */
  enableGuildDirectMessage?: boolean
  /** 是否开启 QQ 单聊（C2C）事件（intent GROUP_AND_C2C_EVENT，特殊事件需平台审核） */
  enableC2C?: boolean
  /** 是否使用沙箱环境 */
  sandbox?: boolean
  /** true = 默认重连策略, false = 禁用, 对象 = 自定义策略 */
  reconnect?: boolean | ReconnectConfig
}

export interface ReconnectConfig {
  maxAttempts?: number
  interval?: number
}

export interface NapCatCreateParams {
  type: 'napcat'
  wsUrl: string
  token?: string
  /** true = 默认重连策略, false = 禁用, 对象 = 自定义策略 */
  reconnect?: boolean | ReconnectConfig
  reconnectInterval?: number
}

export interface IQQClientFactory {
  create: (params: QQClientCreateParams) => Promise<IQQClient>
  register: (type: string, creator: (params: QQClientCreateParams) => Promise<IQQClient>) => void
}
