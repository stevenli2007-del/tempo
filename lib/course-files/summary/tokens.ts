/**
 * token **估算**（P1-1 · 一键总结 v2）。
 *
 * ### 🔴 为什么单独一个文件、且名字叫「估算」
 * Prompt 1 的要求原话是「注意 token 预算，不要用字符数假装 token 数」。
 * 上一版（`MAX_SOURCE_CHARS = 24_000`）正是把**字符数**当预算用 ——
 * 而中英混排的材料里，一个字符与一个 token 的比值能差到 4 倍，
 * 于是同一个"24,000"对中文讲义是保守、对英文讲义是浪费。
 *
 * 但这里**也拿不到真 token 数**：项目不引 vendor tokenizer（CodingRules 1.3），
 * 也不能为了数 token 先发一次请求。所以这一层只能估 ——
 * 名字写成 `estimateTokens()` 而不是 `countTokens()`，就是为了让每一个调用方
 * 都看见"这是估算"。
 *
 * ### 高估是**安全侧**
 * 估高了 = 少喂一点 = 多分一块（只是多花钱）；估低了 = 真超上下文 = 调用直接失败
 * （或更糟：被 provider 静默截断，模型以为材料就这么短）。
 * 所以系数一律取保守值：CJK 按 1 token/字、其余按 4 字符/token 向上取整。
 *
 * ### 零依赖
 * 与 `prompt.ts` 同一条纪律：回归脚本要能在 Node 下直接 import 它。
 */

/**
 * 算作「1 token/字」的区间。
 *
 * 只覆盖课程材料里真会出现的：CJK 汉字、假名、谚文、全角标点。
 * 不追求完整 —— 漏判的后果是把它当 4 字符/token（估低），
 * 所以对 CJK 附近的区间宁可放宽。
 */
function isWideChar(code: number): boolean {
  return (
    (code >= 0x3000 && code <= 0x303f) || // CJK 标点（。、「」）
    (code >= 0x3040 && code <= 0x30ff) || // 假名
    (code >= 0x3400 && code <= 0x4dbf) || // 扩展 A
    (code >= 0x4e00 && code <= 0x9fff) || // 常用汉字
    (code >= 0xac00 && code <= 0xd7af) || // 谚文
    (code >= 0xf900 && code <= 0xfaff) || // 兼容汉字
    (code >= 0xff01 && code <= 0xff60) // 全角 ASCII 与标点
  )
}

/**
 * 估算一段文本要占多少 token（**不是**精确值，见文件头）。
 *
 * 空串返回 0（不是 1）—— 分块器要靠它把空块过滤掉。
 */
export function estimateTokens(text: string): number {
  if (text === '') return 0

  let wide = 0
  let narrow = 0

  for (let i = 0; i < text.length; i += 1) {
    if (isWideChar(text.charCodeAt(i))) wide += 1
    else narrow += 1
  }

  return wide + Math.ceil(narrow / 4)
}

/**
 * 取 `text` 的一个前缀，使其估算 token 数**不超过** `budget`。
 *
 * 二分查找而不是"按字符数硬切"：硬切用字符数当 token 数，正是本文件要消灭的做法
 * （英文材料会一次切进去 4 倍预算）。
 *
 * 返回值至少为 1（预算再小也切一刀，否则分块器会死循环）。
 */
export function cutAtTokenBudget(text: string, budget: number): number {
  if (text === '' || budget <= 0) return 0

  let lo = 1
  let hi = text.length

  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (estimateTokens(text.slice(0, mid)) <= budget) lo = mid + 1
    else hi = mid
  }

  // `lo - 1` = 满足预算的最大下标数（可能为 0 = 连一个字符都超预算）。
  return Math.max(1, lo - 1)
}
