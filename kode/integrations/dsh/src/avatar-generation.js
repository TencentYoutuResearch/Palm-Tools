/** dsh-only launch request; Kode desktop's own prompt and artwork remain unchanged. */
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { access, mkdir } from 'node:fs/promises'

export async function avatarGenerationPrompt(appearance, { avatarId, backgroundOnly = false, botName = '', botPersona = '' } = {}) {
  const skill = fileURLToPath(new URL('../assets/skills/kode-generate-avatar/SKILL.md', import.meta.url))
  const splitter = join(skill, '../scripts/split_avatar_sheets.py')
  await access(skill); await access(splitter)
  await appearance.checkWritableGallery()
  const gallery = join(appearance.root, 'gallery')
  await mkdir(gallery, { recursive: true })
  const botContext = botName
    ? `这是为伙伴「${botName}」定制的形象${botPersona ? `（角色设定：${botPersona.slice(0, 240)}）` : ''}。`
    : ''
  const scene = [
    '先确认背景场景和配色风格，以及使用静态图还是动态背景。保持与头像一致的画风，同时生成配套背景：',
    '（1）会话背景 background.png（或 jpg/webp，原生 16:9 高清出图，建议 1920×1080 或 2560×1440，不超过 16 MB；左侧构图与三层景深：人物主体靠左放置，水平中心约 X=13%–20%、整体占 X=7%–24%、垂直 Y=43%–88%、头眼基准线约 Y=46%–52%，视线朝向右侧，不要放在右侧以免被资料卡遮挡，也不要缩太小塞进角落；中右区域保持低反差、柔和开阔的远景留白以承载对话文字，不含文字或 UI；务必贴合角色自身人设与原作氛围）；',
    '（2）侧边栏/名片横幅背景 banner.png（或 jpg/webp，建议 1200×360 宽幅，不超过 8 MB，左侧保持深色/柔和低对比度确保伙伴头像与名字清晰可读，右侧铺展与人物和画风呼应的主题光效、场景纹理或装饰元素，不含文字或 UI）；',
    '（3）如需动态会话背景，按技能额外生成动态会话背景 background.mp4（不超过 100 MB）：优先使用视频模型如 omni-1.2-flash 配合纯正向三脚架描述生成，推荐经 4K 放大后用 lanczos 超采样压制为 1920×1080、24fps、6–10 秒、libx264、yuv420p、静音、+faststart 的可无缝循环 background.mp4，避免否定词/风词诱发飘絮，默认保持天空与云层静止以免强制闭环时云层闪现，将动态集中在灯光、水纹、树影、星点与眨眼，完成 6× 差分图、闭环无闪现与文字可读 QA，并保留清晰静态封面。',
  ].join('')
  if (backgroundOnly) {
    const reference = await appearance.imagePath(avatarId ?? '', 'idle')
    if (!reference) throw new Error('请先选择一个可用的自定义头像。')
    return { prompt: `${botContext}请读取并遵循 dsh 内置头像技能 \`${skill}\`，仅为已有头像 ${JSON.stringify(avatarId)} 补生成配套的会话背景和侧边栏横幅背景（background only）。保留所有已有动画帧；人物参考图为 ${JSON.stringify(reference)}，头像目录为 ${JSON.stringify(join(appearance.root, avatarId))}。${scene}所有提问和说明使用简体中文。` }
  }
  return { prompt: `${botContext}请调用 Kode 内置技能 \`$kode-generate-avatar\` 为我生成自定义动态头像，以及配套的 dsh 会话背景和侧边栏横幅背景。先完整读取 ${JSON.stringify(skill)} 并严格执行，分割脚本为 ${JSON.stringify(splitter)}；最终头像必须写入 ${JSON.stringify(gallery)} 下。第一步先询问我想生成的人物名称或人物形象/参考图；人物确认后，再询问画风、背景氛围和 avatar-id。使用技能规定的 3×3 状态面板、每面板 2×2 帧版式，生成并拆分 running/01..06、error、idle、awaiting 共 36 帧并逐态目视检查。为同一头像目录生成独立会话背景（background.png）与侧边栏横幅背景（banner.png）。${scene}背景不得放入动画帧中。所有提问、进度和报告使用简体中文。生成完成后告知我刷新 dsh 头像弹窗或伙伴编辑页并选择新头像与背景风格；如生成了动态视频，可在「头像与背景」中选择「动态」。` }
}
