---
name: kode-generate-avatar
description: Generate, split, validate, and install a 36-frame Kode avatar from one 3x3 character sheet, and create a matching static or looping conversation background in DSH. Use when a user asks to create, customize, repair, or install a Kode tab avatar, animated CLI pet, avatar sprite sheet, running/idle/awaiting/error animation set, or a matching DSH background.
---

# Generate Kode Avatar

Create one square 3x3 source sheet, split it with the bundled Python script, inspect all nine states, and publish exactly
36 PNG frames. Keep one coherent character design across the entire sheet. Do not replace this workflow with four
independent sheets. For a background-only request, go directly to [DSH conversation background](#dsh-conversation-background).

## Workflow

1. Collect the character, style, optional character reference, `avatar-id`, and gallery directory.
2. Resolve this skill's directory from the supplied `SKILL.md` path and verify
   `<skill-dir>/scripts/split_avatar_sheets.py`.
3. Choose `quad` for reference-free generation or `bottom-strip` for an existing all.png-style layout reference.
4. Show the complete generation prompt, generate one source sheet, and inspect it before splitting.
5. Split into a gallery-local preview, inspect all nine states, then publish the accepted output.
6. Verify the exact directory structure, frame count, and image dimensions.

## Language and first question

The launch prompt includes Kode's effective locale: `en` or `zh-CN`. Use that locale consistently for every
user-facing question, displayed image-generation prompt, progress update, validation message, and final report.
Do not mix languages. Keep paths, command names, state-directory names, and fixed numeric constraints unchanged.

Your first response must ask for the character identity before doing any generation:

- `zh-CN`: `请提供要生成的 avatar 人物名称，或上传/引用一张人物形象参考图。也可以补充发型、服装、配色和性格等身份描述。`
- `en`: `Please provide the avatar character's name, or upload/reference a character image. You may also describe the hairstyle, outfit, palette, and personality.`

If the user provides neither a name nor an image/identity description, ask again and do not call image generation.
After identity is clear, ask for the art style and `avatar-id` (and layout-reference preference when relevant).

## Inputs and paths

Collect:

- `avatar-id`: lowercase letters, numbers, and hyphens only.
- Character name or description, character-specific palette, and requested art style.
- Optional character reference. This controls identity only and is not required.
- Optional layout reference. Prefer `<gallery>/all.png` when it exists.
- The gallery directory supplied by Kode. Never guess it.

Use these paths:

```text
working directory: <gallery>/images/generated/<avatar-id>
source sheet:      <working-dir>/sheet.png
preview output:    <working-dir>/preview
final output:      <gallery>/<avatar-id>
splitter:          <skill-dir>/scripts/split_avatar_sheets.py
```

Never write generated or intermediate avatar files outside the supplied gallery.

Before generation, verify the splitter dependency:

```bash
python3 -c "from PIL import Image"
```

If Pillow is unavailable, report it and ask before installing anything.

## Choose the source layout

Use `quad` by default when no usable layout reference exists. This is the reliable reference-free format:

```text
one square source image
└── 3x3 equal state panels
    └── each state panel contains a 2x2 grid of four equal animation frames
```

Use `bottom-strip` only when a supplied layout reference clearly has one large scene plus four mini frames along the
bottom of every panel. Inspect the reference before choosing it.

## Generate the source sheet

Show the complete prompt to the user before the image-generation call. Use one image-generation call for the avatar sheet with the reference
image when available and these fixed parameters when supported:

```text
size=1024x1024, n=1, quality=high, background=opaque, input_fidelity=high, revise=false
```

For reference-free `quad` generation, use the localized prompt matching the launch locale. The wording may be
localized, but the 3x3/2x2 geometry, state order, safe area, and rejection criteria are fixed.

`zh-CN` prompt:

```text
为 {人物名称} 创建一张不透明的正方形 Kode avatar 动态精灵图，画风为 {画风}。

画布必须是精确的 3x3 九宫格，每个状态面板内部再是精确的 2x2 四帧动画，共 36 个小帧。任何位置都不要
绘制大型主视觉插图。使用细、直且一致的分隔线；不要添加标题、说明、标签、logo 或水印。

九个状态面板按从左到右、从上到下排列：1 敲代码，2 吃薯片，3 喝可乐，4 看漫画，5 调试，6 编译成功，
7 编译失败，8 摸鱼/玩手机，9 等待/思考。

每个状态面板内的四帧展示该动作的细微连续动画。36 帧必须保持相同的人物身份、发型、脸型、眼睛、服装、
配色、Q 版比例、线宽、镜头距离、背景和光照。人物和重要道具都要位于每个小帧内部 80% 的安全区域内。
只使用 {人物名称} 自身的配色；不要写实风、卡片插画或裸露内容。
```

`en` prompt:

```text
Create one opaque square Kode avatar sprite sheet for {character name}, in {art style}.

The canvas is an exact 3x3 grid of nine equal state panels. Every state panel is itself an exact 2x2 grid of four
equal animation frames, for exactly 36 mini frames total. Do not draw a large hero illustration anywhere. Use thin,
straight, consistent dividers. Do not add titles, captions, labels, logos, or watermarks.

The nine state panels, left-to-right and top-to-bottom, are: 1 typing code, 2 eating chips, 3 drinking cola,
4 reading manga, 5 debugging, 6 compile success, 7 compile error, 8 slacking/phone break, 9 waiting/thinking.

Within each state panel, the four subframes show a subtle continuous animation of that exact action. Keep the same
character identity, hairstyle, face, eyes, outfit, palette, chibi proportions, line weight, camera distance,
background, and lighting across all 36 frames. Keep the full character and all important props inside the inner 80%
safe area of every subframe. Use only {character name}'s own palette. No realism, no card illustration, no nudity.
```

For `bottom-strip`, use the same state order and character constraints, but explicitly require the supplied reference's
one-large-scene-plus-four-bottom-frames geometry. Use the corresponding localized wording. Treat the layout image as a
layout reference and any character image as an identity reference.

Reject and regenerate a source sheet if it has the wrong number of panels or subframes, character drift, inconsistent
camera scale, clipped characters, labels, or an unusable grid. Save the accepted result as `<working-dir>/sheet.png`.

## Split and install

For reference-free `quad`, create the preview with:

```bash
python3 <skill-dir>/scripts/split_avatar_sheets.py \
  --source <working-dir>/sheet.png \
  --layout quad \
  --contact-sheet <working-dir>/preview-contact-sheet.png \
  --output-dir <working-dir>/preview
```

For all.png-style `bottom-strip`, use:

```bash
python3 <skill-dir>/scripts/split_avatar_sheets.py \
  --source <working-dir>/sheet.png \
  --layout bottom-strip \
  --contact-sheet <working-dir>/preview-contact-sheet.png \
  --output-dir <working-dir>/preview
```

The state mapping is fixed:

```text
source panel        Kode output
1 敲代码中          running/01
2 吃薯片            running/02
3 喝可乐            running/03
4 看漫画            running/04
5 调试中            running/05
6 编译成功          running/06
7 编译失败          error
8 摸鱼中            idle
9 思考中            awaiting
```

`bottom-strip` defaults to the original 418-unit reference coordinates:

```text
x=20,113,206,299  y=280  width=91  height=94
```

Generated sheets may shift strips by row. After inspecting a preview, pass explicit overrides instead of editing the
script:

```bash
python3 <skill-dir>/scripts/split_avatar_sheets.py \
  --source <working-dir>/sheet.png \
  --layout bottom-strip \
  --frame-x 20,116,212,308 \
  --frame-y 320,300,280 \
  --contact-sheet <working-dir>/preview-adjusted-contact-sheet.png \
  --output-dir <working-dir>/preview-adjusted
```

`--frame-y` accepts one value for all rows or three comma-separated values for rows 1, 2, and 3.

Inspect the contact sheet first, then spot-check the original 91x94 files from all nine preview states. When accepted,
rerun the same command with
`--output-dir <gallery>/<avatar-id>`. Do not use `--force` unless the user explicitly approves replacing an existing
avatar. Replacement preserves the previous directory as a timestamped `.backup-...` sibling.

## Verify

Check:

```text
<gallery>/<avatar-id>/
  running/01..06/frame-01.png..frame-04.png
  error/frame-01.png..frame-04.png
  idle/frame-01.png..frame-04.png
  awaiting/frame-01.png..frame-04.png
```

Confirm:

- exactly 36 frame-*.png files under the animation state directories; the separate background image is excluded from this count;
- four frames in every state directory;
- every frame is 91x94 by default;
- the QA contact sheet shows all nine states and four frames in the expected order;
- no frame contains a neighboring cell, hero-scene fragment, clipped face, or unexpected label;
- the four frames form a coherent animation and each state matches its mapped meaning.

Report the final absolute path, layout mode, source-sheet path, any backup path, and the exact splitter command in the
selected locale. Tell the user, in that same locale, to close and reopen the avatar picker so Kode refreshes the gallery.

## DSH conversation background

Generate separate matching landscape backgrounds in the avatar directory. Confirm the scene, palette mood, and whether
the user wants a still or a dynamic loop when their request leaves any of these open. For background-only requests, use
the supplied existing avatar frame and directory, and preserve all 36 existing avatar frames.

- **Conversation background (`background.png`, `background.jpg`, or `background.webp`)**:
  - Render native 16:9 high-definition artwork (`1920×1080` or `2560×1440`), at most `16 MB`. Save one still using the
    actual format's extension; it also serves as the crisp static poster when a dynamic loop is present.
  - **Left-side character composition and three-layer depth** (`左侧构图与三层景深`: foreground / midground / distant
    background): place the character subject on the left with horizontal center at `X=13%–20%`, overall horizontal span
    `X=7%–24%`, vertical span `Y=43%–88%`, head/eye baseline at `Y=46%–52%`, and gaze directed toward the right
    (`视线朝向右侧`). Do not place the character on the right side (where DSH profile/info cards occlude it), and do not
    shrink the character into a tiny corner figure.
  - Keep the center-right region calm, low-contrast, soft, and open in the distant layer to carry overlaid conversation
    text cleanly. Include no text, watermarks, or UI, and stay faithful to the character's own persona, palette, art
    style, and original/canon atmosphere (`贴合角色自身人设与原作氛围`).
- **Sidebar / profile nameplate banner (`banner.png`, `banner.webp`, or `banner.jpg`)**:
  - Save in the same avatar directory at wide landscape (`1200×360`, 10:3 ratio), at most `8 MB`.
  - Keep the left side dark/soft and low-contrast so the partner's avatar and name stay crisp and legible, while
    unfolding matching theme lighting, scene textures, or character motifs toward the right side (no text or UI).
- **Dynamic conversation background (`background.mp4`)**:
  - Prefer a video generation model such as `omni-1.2-flash` driven by a purely positive locked-off tripod prompt
    (`纯正向三脚架描述`), keeping a crisp static poster (`background.png` / `.jpg` / `.webp`) alongside `background.mp4`
    (at most `100 MB`).
  - **Clarity and encoding pipeline**: upscale to 4K when supported, then downsample with `lanczos` supersampling into
    `1920×1080`, `24fps` (`24 fps`), `6–10` seconds, H.264 (`libx264`), `yuv420p`, silent (`-an`), and `+faststart`
    (`-movflags +faststart`) for a seamless loop:

    ```bash
    ffmpeg -i raw_4k_loop.mp4 -vf "scale=1920:1080:flags=lanczos,fps=24" \
      -an -c:v libx264 -crf 18 -pix_fmt yuv420p -movflags +faststart background.mp4
    ```

  - **Motion pitfalls to avoid**: avoid negative words or wind words (`no ...`, `wind`, `breeze`, etc.) that trigger
    floating debris or fluff (`避免否定词/风词诱发飘絮`); keep the sky and clouds stationary by default so forced loop
    closure never causes cloud flashing (`默认保持天空与云层静止以免强制闭环时云层闪现`); concentrate subtle motion on
    lighting/glow, water ripples, tree/foliage shadows, starlight, and eye blinking (`灯光、水纹、树影、星点与眨眼`).

When video generation is unavailable, create a native 16:9 HD still (`1920×1080` or `2560×1440`) following the same
left-side composition and animate a subtle periodic motion at full `1920×1080` with `lanczos` scaling as a fallback.
Run in the avatar directory and substitute the actual poster filename:

```bash
ffmpeg -i background.png -vf "scale=1920:1080:force_original_aspect_ratio=increase:flags=lanczos,crop=1920:1080,zoompan=z='1.016+0.012*(1-cos(2*PI*on/144))':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d=144:s=1920x1080:fps=24" \
  -frames:v 144 -an -c:v libx264 -pix_fmt yuv420p -movflags +faststart background.mp4
```

### Background QA checklist

Before publishing, complete all three checks:

1. **Media spec check (`ffprobe`)**: verify `background.png` (`1920×1080` or `2560×1440`, `<= 16 MB`), `banner.png`
   (`1200×360`, `<= 8 MB`), and `background.mp4` (`1920×1080`, `24fps`, `6–10 s`, `h264` / `yuv420p`, silent / no audio
   stream, `+faststart`, `<= 100 MB`).
2. **`6×` first/last-frame difference map and flash-free loop closure (`6× 差分图` / `闭环无闪现`)**: generate and
   inspect a `6×`-amplified first-vs-last frame pixel difference map and play across the loop seam to confirm there is
   no sky/cloud flash, jump cut, or floating-debris pop at the loop boundary.
3. **Layout and text legibility QA (`文字可读 QA`)**: confirm the character occupies the left target zone (`X=7%–24%`,
   center `X=13%–20%`, `Y=43%–88%`, head/eye `Y=46%–52%`, facing right, clear of right-side profile cards), conversation
   text overlaid on the calm center-right area is effortlessly readable, and the left side of `banner.png` keeps the
   partner avatar and name crisp. If no available tool can produce the loop, report what was generated and which tool is
   missing.

Report the paths in the launch locale. Ask the user to refresh 「头像与背景」, choose the avatar, and select
「动态」 to play the loop or 「静态」 to use the poster. Use the matching English labels for an English request.
