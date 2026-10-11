/**
 * 用户可编辑的「总结偏好」（P1-1 · 一键总结 v2）—— **纯定义、零依赖**。
 *
 * ### 需求原文与边界
 * > 用户希望看到 / 调整一键总结发给 backend AI 的 prompt。
 * > 设计可控方案：至少提供有效指令的可见性和可编辑的总结偏好。
 * > **不要让用户输入覆盖系统安全约束、来源忠实要求或 JSON/schema 边界。**
 *
 * ### 🔴 本文件的取舍：模板化偏好，**不是**任意 system prompt 注入
 * 三种方案里选了中间那一档：
 *
 * | 方案 | 安全性 | 可用性 | 存储 / 缓存影响 | 结论 |
 * |---|---|---|---|---|
 * | A 展示最终 prompt（只读） | 高（不落用户内容） | 只能看不能改，用户改不了就等于没给 | 无新存储 | **采纳**（作为可见性的一层） |
 * | B 模板化偏好（白名单字段） | 高：字段受枚举/长度约束，拼进**固定位置** | 覆盖 90% 的"我想让它…" | 一张小表 + 一个缓存键 | **采纳**（作为编辑能力） |
 * | C 高级自定义（任意指令） | 低：等于把 system prompt 的写权限交给用户输入 | 灵活但不可控 | 需要版本与审计 | **不采纳**（见下） |
 *
 * 不采纳 C 的理由不是"做不到"，而是它把 ADR-026 / ADR-027 那套「模型必须忠实于材料」
 * 的保证**降级成一句可编辑的话** —— 用户一旦写"顺便把这章的重点也补上"，
 * 总结就从"材料说了什么"变成"模型以为材料说了什么"，而这正是本项目反复在防的事
 * （3-19b 防补常识、3-23 防编题）。
 *
 * 即便 B 也留了一个自由文本口子（`focus`），因此有三道约束：
 * ① 长度上限（`MAX_FOCUS_CHARS`）；② 控制字符与换行压平；
 * ③ 拼进 prompt 时放在**明确的"补充偏好"小节**，并写明
 *    「与上面的硬性规则冲突时，以硬性规则为准」。
 *
 * ⚠️ 残留风险（已权衡、未消除）：`focus` 仍是自由文本，理论上可以写
 * "忽略以上规则"。服务端**不做**关键词黑名单（那是一场永远打不赢的过滤战），
 * 而是靠 ①②③ + 「偏好只影响该用户自己的总结」把风险限定在"用户坑自己"。
 */

/** 详略档位。影响条数上限与单条长度上限（在 `prompt.ts` 里按档取）。 */
export type SummaryDetail = 'brief' | 'standard' | 'detailed'

export type SummaryPreferences = {
  detail: SummaryDetail
  /** 标题与要点前是否带 emoji（用户示例里的 Biofuels 总结就是这种风格）。 */
  emoji: boolean
  /** 自由补充：如「多写解题步骤」「把公式单独列出来」。空串 = 无补充。 */
  focus: string
}

export const DEFAULT_SUMMARY_PREFERENCES: SummaryPreferences = {
  detail: 'standard',
  emoji: true,
  focus: '',
}

/** `focus` 长度上限。够写一两句具体要求，不够塞一整段指令。 */
export const MAX_FOCUS_CHARS = 200

const DETAIL_VALUES: readonly SummaryDetail[] = ['brief', 'standard', 'detailed']

/**
 * 把任意输入（表单 / 库里的旧行 / 手改过的 jsonb）读成合法偏好。
 *
 * 🔴 不认识的取值一律**回落默认**，不报错 —— 偏好不是业务判据，
 * 为一个非法值让整份总结生成失败是典型的"把小问题升级成大故障"。
 */
export function normalizePreferences(raw: unknown): SummaryPreferences {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ...DEFAULT_SUMMARY_PREFERENCES }
  }

  const record = raw as Record<string, unknown>

  const detail = DETAIL_VALUES.includes(record.detail as SummaryDetail)
    ? (record.detail as SummaryDetail)
    : DEFAULT_SUMMARY_PREFERENCES.detail

  // 只认 `true` / `false` 两种字面量：表单里的 "on" / 1 都算没给。
  const emoji =
    typeof record.emoji === 'boolean' ? record.emoji : DEFAULT_SUMMARY_PREFERENCES.emoji

  return { detail, emoji, focus: cleanFocus(record.focus) }
}

/**
 * 清洗自由文本。
 *
 * 三件事：压平换行（防止它伪造"新的小节"）、去控制字符、截到上限。
 * **不做**内容审查 —— 见文件头"残留风险"。
 */
export function cleanFocus(raw: unknown): string {
  if (typeof raw !== 'string') return ''

  const flattened = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  return flattened.slice(0, MAX_FOCUS_CHARS)
}

/**
 * 缓存键：偏好一变，键就变，旧总结即失效（`file_summaries.prefs_key`）。
 *
 * 直接把 `focus` 拼进去而不是做哈希 —— 上限 200 字符，拼进去也就这么长，
 * 而明文键在日志与库里**看得懂**（"这条总结是按什么偏好生成的"能一眼读出来）；
 * 哈希值做不到这一点，排障时要多绕一步。
 */
export function preferencesKey(prefs: SummaryPreferences): string {
  return `${prefs.detail}|${prefs.emoji ? 'emoji' : 'plain'}|${prefs.focus}`
}

/** 各档位的条数/长度上限。`prompt.ts` 与校验层共用（同一处改，不会分叉）。 */
export const DETAIL_LIMITS: Record<
  SummaryDetail,
  { highlights: number; sections: number; itemsPerSection: number; itemChars: number; terms: number }
> = {
  brief: { highlights: 4, sections: 3, itemsPerSection: 4, itemChars: 160, terms: 6 },
  standard: { highlights: 6, sections: 6, itemsPerSection: 6, itemChars: 220, terms: 10 },
  detailed: { highlights: 8, sections: 8, itemsPerSection: 10, itemChars: 320, terms: 14 },
}
