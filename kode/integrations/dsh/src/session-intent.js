// The client build embeds this self-contained parser in its classic script.
export function parseSessionIntentTitle(rawTitle, explicitIntent) {
  const groups = [
    "feat feature add impl refactor perf enhance 需求 功能",
    "bug fix hotfix debug crash issue 缺陷 修复",
    "mr pr review cr merge 评审",
    "ops deploy release ci cd infra ota chore build 运维 部署 发布",
    "spec design ui ux prd rfc arch 设计 方案",
    "audit research analyze analysis investigate docs check 调研 审计 分析"
]
  const tag = value => groups.find(group => group.split(' ').includes(String(value).trim().toLowerCase()))?.split(' ')[0]
  const raw = String(rawTitle ?? '').trim()
  const match = /^(?:\[([^\]]+)\]|([^:：—–-]+)[:：—–-])([\s\S]+)$/u.exec(raw)
  const parsed = match?.[3].trim() && tag(match[1] ?? match[2])
  return { intent: tag(explicitIntent) || parsed || null, cleanTitle: parsed ? match[3].trim() : raw }
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
function columns(cluster) {
  if (/^[\p{Mark}\p{Cf}\p{Cc}]+$/u.test(cluster)) return 0
  return /[\p{Emoji_Presentation}\p{Regional_Indicator}\uFE0F\u20E3\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{1b000}-\u{1b2ff}\u{20000}-\u{3fffd}]/u.test(cluster) ? 2 : 1
}
export function displayWidth(text) {
  let width = 0
  for (const { segment } of graphemes.segment(text)) width += columns(segment)
  return width
}
export function normalizeSessionTitle(raw, explicitIntent) {
  const line = typeof raw === 'string' && raw.split(/[\r\n\u2028\u2029]/u).map(s => s.replace(/[\s\p{Cc}]+/gu, ' ').trim()).find(Boolean)
  if (!line) return ''
  const { intent, cleanTitle } = parseSessionIntentTitle(line, explicitIntent)
  const prefix = intent ? (intent === 'mr' ? 'MR' : intent[0].toUpperCase() + intent.slice(1)) + '-' : ''
  let width = 0, boundary = 0, end = 0
  for (const { segment, index } of graphemes.segment(cleanTitle)) {
    const before = width
    width += columns(segment)
    if (width > 48) return prefix + cleanTitle.slice(0, boundary || end).trimEnd() + '…'
    if (width <= 47) {
      if (before >= 32 && ' ,.;:!?，。；：！？、/—–-'.includes(segment)) boundary = index
      end = index + segment.length
    }
  }
  return prefix + cleanTitle
}
