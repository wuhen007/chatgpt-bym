import { config } from '../config/config.js'
import { messageElements } from './message.js'

/**
 * 触发闸门：决定“这条群消息要不要让伪人接话”。
 *
 * 顺序很重要——先排除成本低的（开关、黑白名单、长度），
 * 再做需要读内容的判断，最后才是概率。概率必须放在最后，
 * 否则 Math.random() 会白白消耗在注定被过滤的消息上（也让命中日志失真）。
 */

export const SKIP = {
  DISABLED: '插件未开启',
  NOT_GROUP: '非群聊消息',
  GROUP_FILTERED: '群不在允许范围',
  EMPTY: '消息为空',
  TOO_SHORT: '消息过短',
  TOO_LONG: '消息过长',
  COMMAND: '指令消息',
  MUTED: '命中屏蔽词',
  AT_OTHERS: '在 @ 别人',
  SELF: '机器人自己发的',
  BOT_SENDER: '机器人账号发送的',
  NO_LUCK: '未命中概率',
}

/** 群白/黑名单 */
export function isGroupAllowed (groupId) {
  const { groupMode, groups } = config.trigger
  const list = (groups || []).map(String)
  if (groupMode === 'all') return true
  if (list.length === 0) return groupMode !== 'whitelist' // 白名单为空时默认全禁，避免误开
  const id = String(groupId)
  return groupMode === 'blacklist' ? !list.includes(id) : list.includes(id)
}

/**
 * 前置过滤，返回跳过原因；通过则返回 null。
 * @param {object} e 云崽事件
 * @param {string} text 已转好的纯文本
 * @param {{addressed?: boolean}} [options] 已经算过「是否 @ 了机器人」时传进来，省一次扫描
 */
export function precheck (e, text, options = {}) {
  if (!config.enabled) return SKIP.DISABLED
  if (!e?.isGroup) return SKIP.NOT_GROUP
  if (!isGroupAllowed(e.group_id)) return SKIP.GROUP_FILTERED

  const trigger = config.trigger
  const content = String(text || '').trim()
  if (!content) return SKIP.EMPTY
  if (content.length < Math.max(1, Number(trigger.minLength) || 1)) return SKIP.TOO_SHORT
  if (content.length > Math.max(1, Number(trigger.maxLength) || 200)) return SKIP.TOO_LONG

  const prefixes = trigger.ignoreCommandPrefixes || []
  if (prefixes.some(prefix => prefix && content.startsWith(prefix))) return SKIP.COMMAND

  const mute = trigger.muteKeywords || []
  if (mute.some(word => word && content.includes(word))) return SKIP.MUTED

  const selfId = String(e?.self_id || e?.bot?.uin || '')
  const senderId = String(e?.user_id || e?.sender?.user_id || e?.author?.id || e?.author?.member_openid || '')
  if (selfId && senderId === selfId) return SKIP.SELF

  // 机器人账号发的消息一律不接话，哪怕它 @ 了机器人自己 ——
  // 两个机器人互相回应会无限对聊下去，而且每一轮都可能命中关键词。
  if (isBotSender(e)) return SKIP.BOT_SENDER

  // 用原始消息段判断而不是正则扫文本：@ 后面跟的东西不一定是昵称，
  // 正则会被“邮箱是 a@b.com”这类内容误伤。
  //
  // 被点名时不受 ignoreAtOthers 限制：一句话同时 @ 了我和别人，
  // 说明确实在叫我，让给「@ 别人就不插话」挡掉就成了装死。
  if (trigger.ignoreAtOthers) {
    const addressed = options.addressed ?? isAddressed(e)
    if (!addressed && hasAtOthers(e)) return SKIP.AT_OTHERS
  }

  return null
}

/**
 * 发送者是不是机器人账号。
 *
 * QQ 官方机器人的群消息事件里 `author.bot` 是标准字段（GroupUser），
 * 桥接可能把 author 摊到 sender 或 raw_event.author 上，几处都认。
 *
 * OB11 / TRSS 的消息段里没有机器人标记，协议层拿不到，只能靠
 * `trigger.botIds` 手动列出群里其他机器人的账号（QQ 号或 OpenID）。
 * 自己的号不用写，precheck 的 SELF 分支已经挡掉。
 */
export function isBotSender (e) {
  for (const who of [e?.sender, e?.author, e?.raw_event?.author, e?.raw_event?.sender, e?.raw_event?.d?.author]) {
    if (who?.bot === true) return true
  }
  // 少数适配器会直接给布尔，不在 sender 对象里
  if (e?.isBot === true || e?.is_bot === true || e?.sender?.is_bot === true) return true

  const senderId = String(e?.user_id || e?.sender?.user_id || e?.author?.id || e?.author?.member_openid || '')
  if (!senderId) return false
  const bots = (config.trigger.botIds || []).map(String)
  return bots.includes(senderId)
}

/**
 * 这条消息是不是在跟机器人说话（@ 了它，或者回复了它的消息）。
 *
 * 只认消息段，不用正则扫文本 —— 文本里的 "@" 可能是邮箱。
 * 四种来源都要认：
 * - `e.atBot`：部分分支直接给的布尔（TRSS 有）
 * - `e.mentions`：QQ 官方全量模式的标准字段，`is_you` 标明是不是 @ 的当前机器人
 * - 摊平格式：TRSS/icqq 把 `data` 摊平了，读 `elem.qq`
 * - 原始 OneBot：读 `elem.data.qq`
 */
export function isAddressed (e) {
  // 官方 @ 事件的正文可能已被桥接去掉 @，优先认原始事件类型。
  if (e?.qqbot_official === true) {
    if (e.qqbot_event === 'GROUP_AT_MESSAGE_CREATE') return true
    // 旧桥接未开启全量时只会收到 @ 事件；全量开启后不能依赖 atBot。
    if (!e.qqbot_event && e.qqbot_full_volume === false && e.atBot === true) return true
  }
  if (officialMentions(e).some(item => item?.is_you === true)) return true
  // QQ 官方机器人旧桥接会把所有群消息都标成 atBot；不能单独信任此标记。
  // 其它适配器仍兼容它们提供的布尔标记。
  if (e?.atBot === true && e?.qqbot_official !== true) return true
  const selfId = String(e?.self_id || e?.bot?.uin || '')
  if (!selfId) return false
  return messageElements(e).some(elem => {
    if (elem?.type !== 'at') return false
    return String(elem.qq ?? elem.data?.qq ?? '') === selfId
  })
}

/** 官方全量模式：mentions 里的 is_you / is_others 是比正文更可靠的 @ 来源 */
function officialMentions (e) {
  const list = e?.mentions || e?.raw_event?.mentions
  return Array.isArray(list) ? list : []
}

function hasAtOthers (e) {
  // 只在 is_you 明确为 false 时采信：缺字段时退回消息段判断，避免把 @ 自己误判成 @ 别人
  if (officialMentions(e).some(item => item?.is_you === false)) return true
  const selfId = String(e?.self_id || e?.bot?.uin || '')
  return messageElements(e).some(elem => {
    if (elem?.type !== 'at') return false
    // 摊平格式（TRSS/icqq）、原始 OneBot 的 data 包裹、CQ 码字符串都认
    const qq = String(elem.qq ?? elem.data?.qq ?? '')
    return qq !== '' && qq !== selfId
  })
}

/**
 * 判断是否被关键词强制命中。
 * 关键词不做大小写敏感匹配：群里打字很少有人规规矩矩。
 */
export function matchKeyword (text) {
  const words = config.trigger.hitKeywords || []
  const content = String(text || '').toLowerCase()
  return words.some(word => word && content.includes(String(word).toLowerCase()))
}

/**
 * 完整判定。概率在这里只掷一次骰子，
 * 调用方拿到 forced 后仍需过冷却（除非显式配置允许绕过）。
 *
 * 三档优先级：被点名 > 命中关键词 > 概率。
 * 「被点名」单独标出来（`addressed`）是因为它的冷却策略和关键词不同：
 * 名字都叫了还不理，比「偶尔插错话」难解释得多。
 *
 * @returns {{pass: boolean, forced: boolean, addressed: boolean, reason: string|null, dice: number}}
 */
export function evaluate (e, text) {
  // 只扫一次消息段：precheck 和下面的「被点名」判断共用这个结果
  const addressed = isAddressed(e)
  const skipped = precheck(e, text, { addressed })
  if (skipped) return { pass: false, forced: false, addressed: false, reason: skipped, dice: 0 }

  // 被 @ 时必回。关掉这个开关的话，@ 会退回「走关键词/概率」的正常路径，
  // 而不是直接不回答 —— 否则一关就等于「叫它也不应」。
  if (addressed && config.trigger.replyWhenAddressed !== false) {
    return { pass: true, forced: true, addressed: true, reason: null, dice: 0 }
  }

  const forced = matchKeyword(text)
  if (forced) return { pass: true, forced: true, addressed: false, reason: null, dice: 0 }

  const probability = Math.min(1, Math.max(0, Number(config.trigger.probability) || 0))
  const dice = Math.random()
  if (dice >= probability) {
    return { pass: false, forced: false, addressed: false, reason: SKIP.NO_LUCK, dice }
  }
  return { pass: true, forced: false, addressed: false, reason: null, dice }
}
