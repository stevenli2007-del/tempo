'use server'

import { redirect } from 'next/navigation'

import { readInternalPath } from '@/lib/internal-path'
import { normalizePreferences } from '@/lib/course-files/summary/preferences'
import { saveSummaryPreferences } from '@/lib/course-files/summary/preferences-store'
import { createClient } from '@/lib/supabase/server'

/**
 * 保存「总结偏好」（P1-1）然后回到原页面。
 *
 * ### 为什么用 Server Action 而不是新开一个 API 路由
 * 这是一次**表单提交 + 回到原页面**，没有前端要轮询的状态、也没有别的服务要调它。
 * 走 API 路由就得再写一个客户端组件去 fetch + 处理 loading/错误，
 * 而整个资料区目前是**零客户端 JS** 的 —— 不为一个下拉框把它破掉。
 *
 * ### 🔴 三处收口
 * 1. `normalizePreferences()`：字段只有白名单里的三种取值，非法值回落默认 ——
 *    用户能改的是"详略 / emoji / 一句侧重"，**不是** system prompt。
 * 2. 会话 client + RLS：写的是 `auth.uid()` 那一行，改不到别人的偏好。
 * 3. `readInternalPath()`：回跳地址来自表单（客户端可控），不过守卫就是开放重定向。
 */
export async function updateSummaryPreferences(formData: FormData): Promise<void> {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  if (!user) {
    redirect('/login')
  }

  const prefs = normalizePreferences({
    detail: String(formData.get('detail') ?? ''),
    // 复选框没勾选时 FormData 里**没有**这个键（不是 'false'）。
    emoji: formData.get('emoji') !== null,
    focus: String(formData.get('focus') ?? ''),
  })

  const { error } = await saveSummaryPreferences(supabase, user.id, prefs)
  if (error) {
    // 写不进去就该让人看见：静默失败会被读成"改了没生效"（CodingRules 7）。
    // 回跳时带上标记，页面据此画一行提示。
    const back = readInternalPath(formData.get('redirectTo')) ?? '/courses'
    redirect(`${back}?prefError=1`)
  }

  redirect(readInternalPath(formData.get('redirectTo')) ?? '/courses')
}
