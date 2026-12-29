import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { avatarGenerationPrompt } from '../src/avatar-generation.js'

const skillPath = new URL('../assets/skills/kode-generate-avatar/SKILL.md', import.meta.url)

function assertStandardSceneGuidance(prompt, label) {
  assert.ok(!prompt.includes('\n'), `${label}: launch prompt stays single-line`)

  // Static conversation background: native 16:9 HD, size cap, left-side layout, 3-layer depth & persona fidelity
  for (const pattern of [
    /background\.png/,
    /jpg\/webp/,
    /原生 16:9 高清出图/,
    /1920×1080/,
    /2560×1440/,
    /不超过 16 MB/,
    /左侧构图与三层景深/,
    /人物主体靠左放置/,
    /X=13%–20%/,
    /X=7%–24%/,
    /Y=43%–88%/,
    /Y=46%–52%/,
    /视线朝向右侧/,
    /不要放在右侧以免被资料卡遮挡/,
    /不要缩太小塞进角落/,
    /中右区域保持低反差、柔和开阔的远景留白以承载对话文字/,
    /不含文字或 UI/,
    /贴合角色自身人设与原作氛围/,
  ]) {
    assert.match(prompt, pattern, `${label}: missing background benchmark ${pattern}`)
  }

  // Sidebar / nameplate banner specs
  for (const pattern of [
    /banner\.png/,
    /1200×360/,
    /不超过 8 MB/,
    /左侧保持深色\/柔和低对比度确保伙伴头像与名字清晰可读/,
    /右侧铺展与人物和画风呼应的主题光效、场景纹理或装饰元素/,
  ]) {
    assert.match(prompt, pattern, `${label}: missing banner benchmark ${pattern}`)
  }

  // Dynamic background video specs, motion pitfalls, and QA requirements
  for (const pattern of [
    /background\.mp4/,
    /不超过 100 MB/,
    /omni-1\.2-flash/,
    /纯正向三脚架描述/,
    /4K/,
    /lanczos/,
    /24fps/,
    /6–10 秒/,
    /libx264/,
    /yuv420p/,
    /静音/,
    /\+faststart/,
    /可无缝循环/,
    /避免否定词\/风词诱发飘絮/,
    /默认保持天空与云层静止以免强制闭环时云层闪现/,
    /灯光、水纹、树影、星点与眨眼/,
    /6× 差分图/,
    /闭环无闪现/,
    /文字可读 QA/,
    /保留清晰静态封面/,
  ]) {
    assert.match(prompt, pattern, `${label}: missing dynamic video benchmark ${pattern}`)
  }

  // Legacy destructive constraints must not regress
  assert.doesNotMatch(prompt, /中央留出安静/, `${label}: must not tell generator to leave center blank instead of left-character layout`)
  assert.doesNotMatch(prompt, /1280[×x]720/, `${label}: must not recommend blurry 720p background video`)
}

function makeFakeAppearance(root, { writable = true, references = {} } = {}) {
  return {
    root,
    async checkWritableGallery() {
      if (!writable) throw new Error('当前头像目录只读')
    },
    async imagePath(avatarId, state) {
      return references[`${avatarId}:${state}`]
    },
  }
}

test('avatarGenerationPrompt embeds left-composition, HD/supersampling and loop-pitfall standards in full and background-only modes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-avatar-gen-prompt-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const idleRef = join(root, 'gallery/nagisa/idle/frame-01.png')
  await mkdir(join(root, 'gallery/nagisa/idle'), { recursive: true })
  await writeFile(idleRef, 'png')

  const appearance = makeFakeAppearance(root, {
    references: { 'gallery/nagisa:idle': idleRef },
  })

  const full = await avatarGenerationPrompt(appearance, {
    botName: '小渚-Mate',
    botPersona: '温柔可靠的演剧部伙伴，熟悉左侧构图与动态壁纸质检。' + '甲'.repeat(260),
  })
  assert.match(full.prompt, /\$kode-generate-avatar/)
  assert.match(full.prompt, /running\/01\.\.06、error、idle、awaiting 共 36 帧/)
  assert.match(full.prompt, /这是为伙伴「小渚-Mate」定制的形象（角色设定：/)
  assert.ok(!full.prompt.includes('甲'.repeat(250)), 'botPersona context is bounded to 240 chars')
  assert.ok(full.prompt.includes(join(root, 'gallery')))
  assertStandardSceneGuidance(full.prompt, 'full mode')

  const bgOnly = await avatarGenerationPrompt(appearance, {
    avatarId: 'gallery/nagisa',
    backgroundOnly: true,
  })
  assert.match(bgOnly.prompt, /background only/)
  assert.match(bgOnly.prompt, /保留所有已有动画帧/)
  assert.ok(bgOnly.prompt.includes(idleRef))
  assertStandardSceneGuidance(bgOnly.prompt, 'background-only mode')

  await assert.rejects(
    avatarGenerationPrompt(appearance, { avatarId: 'gallery/missing', backgroundOnly: true }),
    /请先选择一个可用的自定义头像/,
  )
  await assert.rejects(
    avatarGenerationPrompt(makeFakeAppearance(root, { writable: false })),
    /只读/,
  )
})

test('bundled DSH kode-generate-avatar SKILL.md stays single-source-of-truth aligned with prompt benchmarks and QA rules', async () => {
  const skill = await readFile(skillPath, 'utf8')

  for (const pattern of [
    /1920×1080/,
    /2560×1440/,
    /16 MB/,
    /左侧构图与三层景深/,
    /X=13%–20%/,
    /X=7%–24%/,
    /Y=43%–88%/,
    /Y=46%–52%/,
    /视线朝向右侧/,
    /贴合角色自身人设与原作氛围/,
    /banner\.png/,
    /1200×360/,
    /8 MB/,
    /background\.mp4/,
    /100 MB/,
    /omni-1\.2-flash/,
    /纯正向三脚架描述/,
    /4K/,
    /lanczos/,
    /24fps/,
    /6–10/,
    /libx264/,
    /yuv420p/,
    /\+faststart/,
    /避免否定词\/风词诱发飘絮/,
    /默认保持天空与云层静止以免强制闭环时云层闪现/,
    /灯光、水纹、树影、星点与眨眼/,
    /6× 差分图/,
    /闭环无闪现/,
    /文字可读 QA/,
    /s=1920x1080:fps=24/,
  ]) {
    assert.match(skill, pattern, `SKILL.md missing required benchmark ${pattern}`)
  }

  assert.doesNotMatch(skill, /Keep the center quiet enough for conversation text/, 'SKILL.md must not retain legacy center-blank background rule')
  assert.doesNotMatch(skill, /1280[×x]720/, 'SKILL.md must not retain legacy 1280x720 video resolution')
})
