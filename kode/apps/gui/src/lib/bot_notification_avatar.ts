import { backendIconProfile } from './backend_icons.ts'

function iconAsset(type?: string | null) {
  return backendIconProfile(type?.replace(/^builtin-/, '') ?? '').asset
}

function agentIcon(type?: string | null): string {
  const asset = iconAsset(type)
  if (asset) return `/backend-icons/${asset}.png`
  return 'data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" rx="28" fill="#315b9e"/><path d="m32 44 22 20-22 20m34 0h30" fill="none" stroke="white" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  )
}

async function rasterize(source: string): Promise<string> {
  const image = new Image()
  image.src = source
  await image.decode()
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 128
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Canvas unavailable')
  const scale = 128 / Math.max(image.naturalWidth, image.naturalHeight)
  const width = image.naturalWidth * scale
  const height = image.naturalHeight * scale
  context.roundRect(0, 0, 128, 128, 24)
  context.clip()
  context.drawImage(image, (128 - width) / 2, (128 - height) / 2, width, height)
  return canvas.toDataURL('image/png')
}

export async function notificationAvatar(
  avatar: string | null | undefined,
  agentType: string | null | undefined,
  galleryFrame: (id: string) => Promise<string | undefined>,
  readSvg?: (path: string) => Promise<string | null>,
): Promise<string | null> {
  const value = avatar?.trim()
  const icon = value?.match(/^(?:agent|icon|preset):(.+)$/)?.[1]
  const frame = value && !icon && !value.startsWith('data:') ? await galleryFrame(value) : undefined
  const artwork = frame ?? (icon ? agentIcon(iconAsset(icon) ? icon : agentType) : value)
  for (let source of [artwork, agentIcon(agentType)]) {
    if (!source) continue
    const diskRaster = /^\/(?!\/)(?!backend-icons\/).+\.(png|jpe?g|webp)$/i.test(source) ? source : null
    if (diskRaster && source !== frame) return source
    if (source.startsWith('<svg')) source = 'data:image/svg+xml,' + encodeURIComponent(source)
    if (source.startsWith('/') && /\.svg$/i.test(source) && readSvg) {
      source = await readSvg(source).catch(() => null) ?? source
    }
    const relativeImage = /^(?!\/\/|[^/?#]*:).+\.(svg|png|jpe?g|webp)(?:[?#].*)?$/i.test(source)
    const relativeGalleryFrame = source === frame && !/^(?:\/\/|[^/?#]*:)/.test(source)
    if (!source.startsWith('data:image/') && !relativeImage && !relativeGalleryFrame) continue
    try { return await rasterize(source) }
    catch { if (diskRaster) return diskRaster }
  }
  return null
}
