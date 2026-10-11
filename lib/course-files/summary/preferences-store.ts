/**
 * 用户级「总结偏好」的读写（P1-1 · 一键总结 v2）。
 *
 * ### 与 `file_summaries` 的关系：偏好是**缓存键的一部分**
 * 偏好变了，同一个文件的旧总结就不能再复用 —— 否则用户改完设置刷新页面，
 * 看到的还是旧格式的东西（"改了没生效"，且**看不出是被缓存挡了**）。
 * 所以 `saveSummary()` 把 `preferencesKey()` 一起落库，读取侧比对。
 *
 * ### 🔴 调用方必须传会话 client（不是 service role）
 * 归属全靠 RLS（`summary_preferences.user_id = auth.uid()`）。
 * 用 service role 就是"能改别人的总结偏好"。
 *
 * ### 读失败 → 回落默认，**不让总结功能挂掉**
 * 迁移没跑（42P01）会走到这里。与"读取总结缓存失败要 fail loud"是**相反的取舍**，
 * 理由很直接：缓存读不出来会静默重复烧钱，而偏好读不出来的后果只是"用了默认档"，
 * 用户照样拿到一份总结。为一张偏好表把总结功能整体拉黑，是把小问题升级成大故障。
 */

import { DEFAULT_SUMMARY_PREFERENCES, normalizePreferences } from './preferences'
import type { SummaryPreferences } from './preferences'

import type { createClient } from '@/lib/supabase/server'

type ServerSupabase = Awaited<ReturnType<typeof createClient>>

type Row = {
  detail: string | null
  emoji: boolean | null
  focus: string | null
}

/** 读当前用户的偏好。读不到（没设置过 / 迁移没跑）一律回落默认档。 */
export async function loadSummaryPreferences(
  supabase: ServerSupabase,
): Promise<{ prefs: SummaryPreferences; error: string | null }> {
  const { data, error } = await supabase
    .from('summary_preferences')
    .select('detail, emoji, focus')
    .maybeSingle()

  if (error) {
    // 42P01 = 迁移没跑。降级但不静默：日志要响，否则没人知道这张表没建。
    console.error('[summary-prefs] 读取偏好失败，本次使用默认档:', error.message)
    return { prefs: { ...DEFAULT_SUMMARY_PREFERENCES }, error: error.message }
  }

  const row = data as Row | null
  if (!row) return { prefs: { ...DEFAULT_SUMMARY_PREFERENCES }, error: null }

  return {
    prefs: normalizePreferences({ detail: row.detail, emoji: row.emoji, focus: row.focus }),
    error: null,
  }
}

/** 写（upsert 一行）。`user_id` 由 RLS 的 `auth.uid()` 决定，不由调用方传。 */
export async function saveSummaryPreferences(
  supabase: ServerSupabase,
  userId: string,
  prefs: SummaryPreferences,
): Promise<{ error: string | null }> {
  const { error } = await supabase.from('summary_preferences').upsert(
    {
      user_id: userId,
      detail: prefs.detail,
      emoji: prefs.emoji,
      focus: prefs.focus,
    },
    { onConflict: 'user_id' },
  )

  if (error) return { error: error.message }
  return { error: null }
}
