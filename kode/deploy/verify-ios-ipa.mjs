#!/usr/bin/env node
// Verify an iOS export where it leaves the build. `xcodebuild -exportArchive`
// reports success for an IPA whose embedded Watch app or extension carries no
// provisioning profile and an empty entitlements dictionary; the device then
// refuses to install it. `CODE_SIGN_ENTITLEMENTS` is not read during a
// `--no-codesign` archive, so only the exported bundle can prove the result.
//
// Deliberately dependency-free, like verify-macos-bundle.mjs.
//
//   node deploy/verify-ios-ipa.mjs <kode_mobile.ipa> --export-options <ExportOptions.plist> [--packaging-log <Packaging.log>] [--udid <UDID>]
//   node deploy/verify-ios-ipa.mjs --export-options <ExportOptions.plist> --project <project.pbxproj>
//
// The first form inspects the exported IPA and needs the macOS signing tools.
// The second needs no Xcode: it checks that a committed ExportOptions plist maps
// every target that ends up inside the IPA and that each declared entitlements
// file exists, so a new target cannot ship unmapped.
import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Product types whose product is an app or an appex inside the IPA. Test bundles are left out. */
const EMBEDDED_PRODUCT_TYPES = new Set([
  'com.apple.product-type.application',
  'com.apple.product-type.application.watchapp2',
  'com.apple.product-type.application.watchapp2-container',
  'com.apple.product-type.app-extension',
  'com.apple.product-type.watchkit2-extension',
])

const USAGE = 'Usage: node deploy/verify-ios-ipa.mjs <ipa> --export-options <ExportOptions.plist> [--packaging-log <Packaging.log>] [--udid <UDID>]\n'
  + '       node deploy/verify-ios-ipa.mjs --export-options <ExportOptions.plist> --project <project.pbxproj>'

// stderr is captured rather than echoed: codesign prints the executable path there.
const run = (command, args) => execFileSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })

/** Read the XML plists that Xcode and `security cms` write. */
export function readPlist(xml) {
  const tokens = String(xml).replace(/<\?xml[^>]*>|<!DOCTYPE[^>]*>/g, '').match(/<\/?[a-z]+(?:\s[^>]*)?\/?>|[^<]+/g)
    ?.filter(token => token.startsWith('<') || token.trim())
  if (!tokens) throw new Error('Empty plist')
  let at = 0
  const decode = text => text.replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
  const parse = () => {
    const tag = tokens[at++]
    const closing = name => {
      const text = tokens[at]?.startsWith('</') ? '' : tokens[at++]
      if (tokens[at++] !== `</${name}>`) throw new Error(`Malformed <${name}> in plist`)
      return text
    }
    if (tag === '<dict>') {
      const dict = {}
      while (tokens[at] !== '</dict>') dict[parse()] = parse()
      return at++, dict
    }
    if (tag === '<array>') {
      const list = []
      while (tokens[at] !== '</array>') list.push(parse())
      return at++, list
    }
    if (tag === '<key>') return decode(closing('key'))
    if (tag === '<string>' || tag === '<date>') return decode(closing(tag.slice(1, -1)))
    if (tag === '<data>') return Buffer.from(closing('data').replace(/\s+/g, ''), 'base64')
    if (tag === '<integer>' || tag === '<real>') return Number(closing(tag.slice(1, -1)))
    if (tag === '<true/>' || tag === '<true />') return true
    if (tag === '<false/>' || tag === '<false />') return false
    if (tag?.startsWith('<plist')) return parse()
    throw new Error(`Unsupported plist element ${tag}`)
  }
  return parse()
}

/** Parse the OpenStep text of an Xcode project into its objects, keyed by id. */
export function projectObjects(source) {
  let at = 0
  const skip = () => {
    while (true) {
      while (/\s/.test(source[at] ?? '')) at++
      if (source.startsWith('//', at)) { at = source.indexOf('\n', at) + 1; continue }
      if (!source.startsWith('/*', at)) return
      at = source.indexOf('*/', at) + 2
    }
  }
  const token = () => {
    skip()
    if (source[at] !== '"') {
      // A slash that does not open a comment belongs to the token, as in `Flutter/AppFrameworkInfo.plist`.
      const word = /^(?:[^/*\s;={}(),]|\/(?!\*))+/.exec(source.slice(at))?.[0]
      if (!word) throw new Error(`Malformed Xcode project near offset ${at}`)
      return at += word.length, word
    }
    let text = ''
    for (at++; source[at] !== '"'; at++) text += source[at] === '\\' ? source[++at] : source[at]
    return at++, text
  }
  const value = () => {
    skip()
    if (source[at] !== '{' && source[at] !== '(') return token()
    const list = source[at++] === '('
    const close = list ? ')' : '}'
    const rows = list ? [] : {}
    for (skip(); source[at] !== close; skip()) {
      if (list) {
        rows.push(value())
        skip()
        if (source[at] === ',') at++
        continue
      }
      const key = token()
      skip()
      at++ // '='
      rows[key] = value()
      skip()
      at++ // ';'
    }
    return at++, rows
  }
  const objects = {}
  for (const [id, row] of Object.entries(value().objects ?? {})) if (row?.isa) objects[id] = row
  return objects
}

const setting = value => typeof value === 'string' && value.trim() ? value.trim() : undefined

/** The targets whose product ends up inside the IPA, with one row per build configuration. */
export function embeddedTargets(source) {
  const objects = projectObjects(source)
  return Object.values(objects).filter(row => row.isa === 'PBXNativeTarget' && EMBEDDED_PRODUCT_TYPES.has(setting(row.productType)))
    .map(target => ({
      name: setting(target.name),
      productType: setting(target.productType),
      configurations: objects[target.buildConfigurationList].buildConfigurations.map(id => {
        const configuration = objects[id], row = {
          name: setting(configuration.name),
          bundleId: setting(configuration.buildSettings.PRODUCT_BUNDLE_IDENTIFIER),
        }
        const entitlements = setting(configuration.buildSettings.CODE_SIGN_ENTITLEMENTS)
        return entitlements ? { ...row, entitlements } : row
      }),
    }))
}

/** `TEAM.prefix.*` from a profile, or the exact `TEAM.bundle.id` of a signature, against a bundle id. */
const covers = (identifier, bundleId) => {
  if (typeof identifier !== 'string' || !identifier.includes('.')) return false
  const [team, ...rest] = identifier.split('.')
  const [head, tail, extra] = rest.join('.').split('*')
  if (extra !== undefined || !/^[A-Z0-9]+$/.test(team)) return false
  return tail === undefined ? bundleId === head
    : bundleId.startsWith(head) && bundleId.endsWith(tail) && bundleId.length >= head.length + tail.length
}

/**
 * Check a committed ExportOptions plist against the project it exports.
 * `projectDir` is the source root, the directory that holds the `.xcodeproj`
 * package; entitlements paths in the project are relative to it.
 */
export async function verifyExportOptions(options, source, { projectDir } = {}) {
  const targets = embeddedTargets(source)
  if (!targets.length) throw new Error('No application or extension target found in the Xcode project')
  for (const target of targets) {
    const bundleIds = new Set(target.configurations.map(row => row.bundleId))
    if (bundleIds.size !== 1 || bundleIds.has(undefined)) {
      throw new Error(`Target ${target.name}: PRODUCT_BUNDLE_IDENTIFIER must be set in every build configuration`)
    }
    const [bundleId] = bundleIds
    if (options.signingStyle === 'manual' && !setting(options.provisioningProfiles?.[bundleId])) {
      throw new Error(`ExportOptions provisioningProfiles has no entry for ${target.name} (${bundleId}); the export would sign it without a profile`)
    }
    if (!projectDir) continue
    for (const { name, entitlements } of target.configurations.filter(row => row.entitlements)) {
      if (!(await stat(join(projectDir, entitlements)).catch(() => null))?.size) {
        throw new Error(`Target ${target.name} (${name}): CODE_SIGN_ENTITLEMENTS points to a missing or empty file: ${entitlements}`)
      }
    }
  }
  return targets.map(target => target.configurations[0].bundleId)
}

async function embeddedBundles(app) {
  const found = []
  for (const entry of await readdir(app, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory() && /\.(?:app|appex)$/.test(entry.name)) found.push(join(entry.parentPath, entry.name))
  }
  return [app, ...found.sort()]
}

/** The last line of a failed tool's stderr, or the message of an error the script raised itself. */
const failure = error => error.status ? String(error.stderr ?? error.message).trim().split('\n').at(-1) : error.message

/** The entitlements of a signed bundle. `:-` writes them to stdout today; `--xml` is the documented form. */
const entitlementsOf = (command, bundle) => {
  for (const args of [['--display', '--entitlements', ':-', bundle], ['--display', '--entitlements', '--xml', bundle]]) {
    const xml = command('codesign', args)
    if (/<(?:plist|dict)[\s>]/.test(xml)) return readPlist(xml)
  }
  throw new Error('codesign did not return the entitlements of this bundle')
}

/**
 * Check one exported IPA, already unzipped so that `payload` holds `Payload/`.
 * `exportOptions` is the parsed plist the export was run with.
 */
export async function verifyIpa(payload, { exportOptions: options = {}, packagingLog, udid, command = run } = {}) {
  const apps = (await readdir(join(payload, 'Payload'), { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name.endsWith('.app'))
  if (apps.length !== 1) throw new Error(`Expected one app in Payload, found ${apps.length}`)
  const bundles = []
  for (const bundle of await embeddedBundles(join(payload, 'Payload', apps[0].name))) {
    const label = relative(payload, bundle)
    const bundleId = JSON.parse(command('plutil', ['-convert', 'json', '-o', '-', join(bundle, 'Info.plist')])).CFBundleIdentifier
    if (typeof bundleId !== 'string' || !bundleId) throw new Error(`${label}: Info.plist has no CFBundleIdentifier`)
    bundles.push({ label, bundleId })
    let entitlements
    try {
      command('codesign', ['--verify', '--strict', bundle])
      entitlements = entitlementsOf(command, bundle)
    } catch (error) {
      throw new Error(`${label}: its signature cannot be verified (${failure(error)})`)
    }
    const appId = entitlements['application-identifier'], team = entitlements['com.apple.developer.team-identifier']
    if (!covers(appId, bundleId) || !team) {
      throw new Error(`${label}: the signature carries no application-identifier entitlement for ${bundleId} and no team entitlement; it was exported without a provisioning profile`)
    }
    const file = join(bundle, 'embedded.mobileprovision')
    if (!(await stat(file).catch(() => null))?.size) throw new Error(`${label}: missing or empty embedded.mobileprovision`)
    const profile = readPlist(command('security', ['cms', '-D', '-i', file]))
    const name = setting(profile.Name), profileTeam = profile.TeamIdentifier?.[0]
    if (!name || !covers(profile.Entitlements?.['application-identifier'], bundleId)) {
      throw new Error(`${label}: embedded.mobileprovision does not cover ${bundleId}`)
    }
    if (team !== profileTeam || team !== appId.split('.')[0]) {
      throw new Error(`${label}: the signature and its provisioning profile come from different teams`)
    }
    const mapped = setting(options.provisioningProfiles?.[bundleId])
    if (options.signingStyle === 'manual' && mapped !== name) {
      throw new Error(`${label}: ExportOptions provisioningProfiles must map ${bundleId} to "${name}"; found ${mapped === undefined ? 'no entry' : `"${mapped}"`}`)
    }
    if (setting(options.teamID) && options.teamID !== profileTeam) {
      throw new Error(`${label}: provisioning profile "${name}" belongs to team ${profileTeam}, ExportOptions says ${options.teamID}`)
    }
    if (udid && profile.ProvisionsAllDevices !== true && !profile.ProvisionedDevices?.includes(udid)) {
      throw new Error(`${label}: provisioning profile "${name}" does not include device ${udid}`)
    }
  }
  if (packagingLog) {
    const skipped = [...(await readFile(packagingLog, 'utf8')).matchAll(/Skipping profile for item: [^\n]*?bundleID='([^']+)'/g)].map(match => match[1])
    for (const { bundleId } of bundles) {
      if (skipped.includes(bundleId)) throw new Error(`The export log skipped the provisioning profile for ${bundleId}`)
    }
  }
  return bundles
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const value = name => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1] }
  const [target] = args.filter((arg, at) => !arg.startsWith('--') && !args[at - 1]?.startsWith('--'))
  const exportOptions = value('--export-options'), project = value('--project'), packagingLog = value('--packaging-log'), udid = value('--udid')
  if (!exportOptions || (!target && !project) || (target && project)) {
    console.error(USAGE)
    process.exitCode = 2
  } else {
    try {
      const options = readPlist(await readFile(exportOptions, 'utf8'))
      if (project) {
        const bundleIds = await verifyExportOptions(options, await readFile(project, 'utf8'), { projectDir: dirname(dirname(project)) })
        console.log(`Verified ${exportOptions}: it maps ${bundleIds.join(', ')}`)
      } else {
        const payload = await mkdtemp(join(tmpdir(), 'kode-ios-ipa-'))
        try {
          execFileSync('unzip', ['-q', '-o', target, '-d', payload])
          const bundles = await verifyIpa(payload, { exportOptions: options, packagingLog, udid })
          console.log(`Verified iOS export ${target}: ${bundles.map(bundle => bundle.bundleId).join(', ')}`)
        } finally {
          await rm(payload, { recursive: true, force: true })
        }
      }
    } catch (error) {
      console.error(String(error.stderr ?? '').trim().split('\n').at(-1) || error.message)
      process.exitCode = 1
    }
  }
}
