/**
 * 重命名同步:tab 改名后要通知后端(`set_title`),后端才会广播 `meta { title }`,
 * 云同步/手机端据此更新会话名。弹窗重命名和侧边栏行内重命名必须共用这一条路径,
 * 否则只改了前端 store,手机端永远看不到新名字。
 */

/// 与 ipc.ts 的 EndpointId 同构;这里不 import ipc(依赖 Tauri),保证可在 node 下测试。
type EndpointLike = { kind: 'local' } | { kind: 'remote'; id: string } | null | undefined

export async function applyTabRename(
  id: number,
  endpointId: EndpointLike,
  title: string,
  deps: {
    renameTab: (id: number, title: string) => void
    setTitle: (id: number, title: string, endpointId: EndpointLike) => Promise<void>
  },
): Promise<boolean> {
  deps.renameTab(id, title)
  try {
    await deps.setTitle(id, title, endpointId)
    return true
  } catch (e) {
    console.error('set_title failed:', e)
    return false
  }
}
