// Exercised by the lightweight PR checks on every platform: nothing here needs Xcode.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { embeddedTargets, projectObjects, readPlist, verifyExportOptions, verifyIpa } from './verify-ios-ipa.mjs'

const script = fileURLToPath(new URL('./verify-ios-ipa.mjs', import.meta.url))
const ios = fileURLToPath(new URL('../apps/mobile/ios/', import.meta.url))
const TEAM = 'TEAM000000', PROFILE = 'adhoc_profile', DEVICE = '00000000-0000000000000000'
const PHONE = 'com.example.kode', WATCH = 'com.example.kode.watchkitapp'

const toXml = value => {
  if (Buffer.isBuffer(value)) return `<data>${value.toString('base64')}</data>`
  if (typeof value === 'number') return `<integer>${value}</integer>`
  if (Array.isArray(value)) return `<array>${value.map(toXml).join('')}</array>`
  if (value && typeof value === 'object') return `<dict>${Object.entries(value).map(([key, row]) => `<key>${key}</key>${toXml(row)}`).join('')}</dict>`
  return typeof value === 'boolean' ? (value ? '<true/>' : '<false/>') : `<string>${value}</string>`
}
const plist = value => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${toXml(value)}
</plist>`

const signature = (bundleId, team = TEAM) => ({
  'application-identifier': `${team}.${bundleId}`, 'com.apple.developer.team-identifier': team, 'get-task-allow': false,
})
const profile = ({ name = PROFILE, appId = `${TEAM}.com.example.*`, team = [TEAM], devices = [DEVICE], everyDevice = false } = {}) => ({
  Name: name,
  TeamIdentifier: team,
  ProvisionedDevices: devices,
  // A profile carries its certificates as data, which is why it cannot be read as JSON.
  DeveloperCertificates: [Buffer.from([0x30, 0x82, 0x01, 0x02])],
  Entitlements: { 'application-identifier': appId, 'com.apple.developer.team-identifier': team[0] },
  ...(everyDevice ? { ProvisionsAllDevices: true } : {}),
})

const PHONE_APP = 'Runner.app', WATCH_APP = 'Runner.app/Watch/KodeWatch.app'
const healthy = {
  [PHONE_APP]: { id: PHONE, entitlements: signature(PHONE), profile: profile() },
  [WATCH_APP]: { id: WATCH, entitlements: signature(WATCH), profile: profile() },
}
const exportOptions = { signingStyle: 'manual', teamID: TEAM, provisioningProfiles: { [PHONE]: PROFILE, [WATCH]: PROFILE } }
const unsigned = { ...healthy, [WATCH_APP]: { ...healthy[WATCH_APP], unsigned: true } }

/** An unzipped IPA whose bundles answer the signing tools from the fixture rows. */
async function payload(t, rows) {
  const root = await mkdtemp(join(tmpdir(), 'kode-ios-ipa-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const row = path => {
    // The Watch app lies inside the phone app, so the longest matching bundle wins.
    const name = Object.keys(rows).filter(key => path.endsWith(`/${key}`) || path.includes(`/${key}/`)).sort((a, b) => b.length - a.length)[0]
    if (!name) throw new Error(`Unexpected path in the fixture: ${path}`)
    return rows[name]
  }
  for (const [name, { profile: embedded }] of Object.entries(rows)) {
    await mkdir(join(root, 'Payload', name), { recursive: true })
    await writeFile(join(root, 'Payload', name, 'Info.plist'), 'binary property list')
    if (embedded) await writeFile(join(root, 'Payload', name, 'embedded.mobileprovision'), 'opaque CMS envelope')
  }
  const command = (name, args) => {
    const target = args.at(-1)
    if (name === 'plutil') return JSON.stringify({ CFBundleIdentifier: row(target).id })
    if (name === 'codesign' && args.includes('--verify')) {
      if (row(target).unsigned) throw Object.assign(new Error('Command failed: codesign'), { status: 1, stderr: 'Payload/Runner.app/Watch/KodeWatch.app: code object is not signed at all\n' })
      return ''
    }
    // macOS 26 answers the `:-` form and prints nothing for `--xml`.
    if (name === 'codesign') return args.includes(':-') && row(target).entitlements ? plist(row(target).entitlements) : ''
    if (name === 'security') return plist(row(target).profile)
    throw new Error(`Unexpected command: ${name} ${args.join(' ')}`)
  }
  return { root, command }
}

const bundleIds = bundles => bundles.map(bundle => bundle.bundleId)

/** A Packaging.log whose "Skipping profile" lines name the given bundle ids. */
async function packagingLog(t, skipped) {
  const directory = await mkdtemp(join(tmpdir(), 'kode-packaging-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const line = bundleId => `2026-12-23 13:51:29 +0000 [MT] Skipping profile for item: <IDEDistributionItem: 0xb76bc4780; bundleID='${bundleId}', path='<DVTFilePath:0xb76b7d980:'/tmp/Runner.xcarchive/Products/Applications/Runner.app/Frameworks/Flutter.framework'>>;>`
  await writeFile(join(directory, 'Packaging.log'), ['Packaging IPA', ...skipped.map(line)].join('\n'))
  return join(directory, 'Packaging.log')
}

test('the plist reader handles the elements Xcode and security write', () => {
  const read = readPlist(plist(profile({ everyDevice: true })))
  assert.equal(read.Name, PROFILE)
  assert.deepEqual(read.TeamIdentifier, [TEAM])
  assert.deepEqual(read.ProvisionedDevices, [DEVICE])
  assert.equal(read.ProvisionsAllDevices, true)
  assert.equal(read.Entitlements['application-identifier'], `${TEAM}.com.example.*`)
  assert.deepEqual(read.DeveloperCertificates[0], Buffer.from([0x30, 0x82, 0x01, 0x02]))
  assert.deepEqual(readPlist(plist({ note: 'a & b & c', count: 3, empty: '' })), { note: 'a & b & c', count: 3, empty: '' })
  assert.throws(() => readPlist('<plist><dict><key>x</key><string>1</key></dict></plist>'), /Malformed <string>/)
  assert.throws(() => readPlist('<plist><dict><key>x</key><set><string>a</string></set></dict></plist>'), /Unsupported plist element <set>/)
})

test('a fully signed export with the Watch app mapped passes', async t => {
  const { root, command } = await payload(t, healthy)
  assert.deepEqual(bundleIds(await verifyIpa(root, { exportOptions, command })), [PHONE, WATCH])
  // Frameworks have no profile of their own; skipping them is not a defect.
  const clean = await packagingLog(t, ['io.flutter.flutter_app', 'org.cocoapods.CwlCatchException'])
  assert.deepEqual(bundleIds(await verifyIpa(root, { exportOptions, command, udid: DEVICE, packagingLog: clean })), [PHONE, WATCH])
})

test('a Watch app exported without a provisioning profile is rejected', async t => {
  const empty = await payload(t, { ...healthy, [WATCH_APP]: { id: WATCH, entitlements: {} } })
  await assert.rejects(verifyIpa(empty.root, { exportOptions, command: empty.command }),
    new RegExp(`KodeWatch\\.app: the signature carries no application-identifier entitlement for ${WATCH} and no team entitlement; it was exported without a provisioning profile`))
  const foreign = await payload(t, { ...healthy, [WATCH_APP]: { id: WATCH, entitlements: signature('com.example.other') } })
  await assert.rejects(verifyIpa(foreign.root, { exportOptions, command: foreign.command }), /KodeWatch\.app: the signature carries no application-identifier entitlement for/)
})

test('a missing, empty, uncovered or foreign provisioning profile is rejected', async t => {
  const missing = await payload(t, { ...healthy, [WATCH_APP]: { id: WATCH, entitlements: signature(WATCH) } })
  await assert.rejects(verifyIpa(missing.root, { exportOptions, command: missing.command }), /KodeWatch\.app: missing or empty embedded\.mobileprovision/)
  const file = join(missing.root, 'Payload', WATCH_APP, 'embedded.mobileprovision')
  await writeFile(file, '')
  await assert.rejects(verifyIpa(missing.root, { exportOptions, command: missing.command }), /KodeWatch\.app: missing or empty embedded\.mobileprovision/)

  const uncovered = await payload(t, { ...healthy, [WATCH_APP]: { id: WATCH, entitlements: signature(WATCH), profile: profile({ appId: `${TEAM}.com.example.other.*` }) } })
  await assert.rejects(verifyIpa(uncovered.root, { exportOptions, command: uncovered.command }), new RegExp(`KodeWatch\\.app: embedded\\.mobileprovision does not cover ${WATCH}`))

  const other = 'TEAM999999'
  const mixed = await payload(t, { ...healthy, [WATCH_APP]: { id: WATCH, entitlements: signature(WATCH, other), profile: profile() } })
  await assert.rejects(verifyIpa(mixed.root, { exportOptions, command: mixed.command }), /KodeWatch\.app: the signature and its provisioning profile come from different teams/)
})

test('ExportOptions must map every embedded bundle to the profile it carries', async t => {
  const { root, command } = await payload(t, healthy)
  const phoneOnly = { ...exportOptions, provisioningProfiles: { [PHONE]: PROFILE } }
  await assert.rejects(verifyIpa(root, { exportOptions: phoneOnly, command }),
    new RegExp(`KodeWatch\\.app: ExportOptions provisioningProfiles must map ${WATCH} to "${PROFILE}"; found no entry`))
  const renamed = { ...exportOptions, provisioningProfiles: { ...exportOptions.provisioningProfiles, [WATCH]: 'another_profile' } }
  await assert.rejects(verifyIpa(root, { exportOptions: renamed, command }), /KodeWatch\.app: ExportOptions provisioningProfiles must map .*; found "another_profile"/)
  await assert.rejects(verifyIpa(root, { exportOptions: { ...exportOptions, teamID: 'TEAM999999' }, command }),
    new RegExp(`Runner\\.app: provisioning profile "${PROFILE}" belongs to team ${TEAM}, ExportOptions says TEAM999999`))
  // Automatic signing lets Xcode choose the profiles, so no mapping is required.
  assert.deepEqual(bundleIds(await verifyIpa(root, { exportOptions: { signingStyle: 'automatic' }, command })), [PHONE, WATCH])
})

test('a device-bound profile must list the device unless it covers every device', async t => {
  const { root, command } = await payload(t, healthy)
  await assert.rejects(verifyIpa(root, { exportOptions, command, udid: '11111111-1111111111111111' }),
    new RegExp(`Runner\\.app: provisioning profile "${PROFILE}" does not include device 11111111-1111111111111111`))
  const everyDevice = profile({ devices: [], everyDevice: true })
  const enterprise = await payload(t, {
    ...healthy,
    [PHONE_APP]: { ...healthy[PHONE_APP], profile: everyDevice },
    [WATCH_APP]: { ...healthy[WATCH_APP], profile: everyDevice },
  })
  assert.deepEqual(bundleIds(await verifyIpa(enterprise.root, { exportOptions, command: enterprise.command, udid: '11111111-1111111111111111' })), [PHONE, WATCH])
})

test('the export log must not skip the profile of an embedded bundle', async t => {
  const { root, command } = await payload(t, healthy)
  await assert.rejects(verifyIpa(root, { exportOptions, command, packagingLog: await packagingLog(t, ['org.cocoapods.CwlCatchException', WATCH]) }),
    new RegExp(`The export log skipped the provisioning profile for ${WATCH}`))
})

test('an unsigned bundle and an unreadable export are rejected', async t => {
  const broken = await payload(t, unsigned)
  await assert.rejects(verifyIpa(broken.root, { exportOptions, command: broken.command }),
    /KodeWatch\.app: its signature cannot be verified \(Payload\/Runner\.app\/Watch\/KodeWatch\.app: code object is not signed at all\)/)
  const empty = await mkdtemp(join(tmpdir(), 'kode-ios-ipa-'))
  t.after(() => rm(empty, { recursive: true, force: true }))
  await mkdir(join(empty, 'Payload'))
  await assert.rejects(verifyIpa(empty, { command: () => '' }), /Expected one app in Payload, found 0/)
})

const project = `
// !$*UTF8*$!
{
	objectVersion = 77;
	objects = {
		A1 /* KodeWatch */ = {
			isa = PBXNativeTarget;
			buildConfigurationList = L1 /* Build configuration list for PBXNativeTarget "KodeWatch" */;
			name = KodeWatch;
			productType = "com.apple.product-type.application";
			probe = { path = Flutter/AppFrameworkInfo.plist; "quoted key" = "a,b(c);d"; list = ( C1 /* Debug */, C2, ); };
		};
		A2 /* RunnerTests */ = { isa = PBXNativeTarget; buildConfigurationList = L2; name = RunnerTests; productType = "com.apple.product-type.bundle.unit-test"; };
		L1 = { isa = XCConfigurationList; buildConfigurations = ( C1 /* Debug */, C2 /* Release */, ); };
		L2 = { isa = XCConfigurationList; buildConfigurations = ( C3, ); };
		C1 = { isa = XCBuildConfiguration; name = Debug; buildSettings = { PRODUCT_BUNDLE_IDENTIFIER = "com.example.kode.watchkitapp"; CODE_SIGN_ENTITLEMENTS = Watch/KodeWatch.entitlements; }; };
		C2 = { isa = XCBuildConfiguration; name = Release; buildSettings = { PRODUCT_BUNDLE_IDENTIFIER = com.example.kode.watchkitapp; }; };
		C3 = { isa = XCBuildConfiguration; name = Debug; buildSettings = { PRODUCT_BUNDLE_IDENTIFIER = com.example.kode.tests; }; };
	};
	rootObject = X;
}
`

test('the project reader reports the targets that end up inside the IPA, per build configuration', () => {
  assert.deepEqual(embeddedTargets(project), [{
    name: 'KodeWatch', productType: 'com.apple.product-type.application',
    configurations: [
      { name: 'Debug', bundleId: WATCH, entitlements: 'Watch/KodeWatch.entitlements' },
      { name: 'Release', bundleId: WATCH },
    ],
  }])
  assert.deepEqual(projectObjects(project).A1.probe, { path: 'Flutter/AppFrameworkInfo.plist', 'quoted key': 'a,b(c);d', list: ['C1', 'C2'] })
})

test('a committed ExportOptions plist must map every embedded target and name existing entitlements files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-ios-export-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const mapped = { signingStyle: 'manual', provisioningProfiles: { [PHONE]: PROFILE, [WATCH]: PROFILE } }
  await assert.rejects(verifyExportOptions({ ...mapped, provisioningProfiles: { [PHONE]: PROFILE } }, project, { projectDir: root }),
    new RegExp(`ExportOptions provisioningProfiles has no entry for KodeWatch \\(${WATCH}\\); the export would sign it without a profile`))
  await assert.rejects(verifyExportOptions(mapped, project, { projectDir: root }),
    /Target KodeWatch \(Debug\): CODE_SIGN_ENTITLEMENTS points to a missing or empty file: Watch\/KodeWatch\.entitlements/)
  await mkdir(join(root, 'Watch'))
  await writeFile(join(root, 'Watch/KodeWatch.entitlements'), '<plist/>')
  assert.deepEqual(await verifyExportOptions(mapped, project, { projectDir: root }), [WATCH])
  const unnamed = project.replace('PRODUCT_BUNDLE_IDENTIFIER = com.example.kode.watchkitapp; };', '};')
  await assert.rejects(verifyExportOptions(mapped, unnamed, { projectDir: root }), /Target KodeWatch: PRODUCT_BUNDLE_IDENTIFIER must be set in every build configuration/)
})

test('the committed export options cover the committed project', async () => {
  const source = await readFile(join(ios, 'Runner.xcodeproj/project.pbxproj'), 'utf8')
  assert.deepEqual(embeddedTargets(source).map(target => target.name), ['Runner', 'KodeWatch'])
  const options = readPlist(await readFile(join(ios, 'ExportOptions-adhoc.plist'), 'utf8'))
  assert.deepEqual(await verifyExportOptions(options, source, { projectDir: ios }), ['com.tencent.kodeMobile', 'com.tencent.kodeMobile.watchkitapp'])
})

test('the command line reports the outcome in its exit code', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'kode-ios-export-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const partial = join(directory, 'ExportOptions-partial.plist')
  await writeFile(partial, plist({ signingStyle: 'manual', provisioningProfiles: { 'com.tencent.kodeMobile': PROFILE } }))
  const run = args => execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', stdio: 'pipe' })
  const projectFile = join(ios, 'Runner.xcodeproj/project.pbxproj')
  assert.throws(() => run([]), error => error.status === 2 && /Usage: node deploy\/verify-ios-ipa\.mjs/.test(error.stderr))
  assert.match(run(['--export-options', join(ios, 'ExportOptions-adhoc.plist'), '--project', projectFile]),
    new RegExp(`it maps com\\.tencent\\.kodeMobile, com\\.tencent\\.kodeMobile\\.watchkitapp`))
  assert.throws(() => run(['--export-options', partial, '--project', projectFile]), error => error.status === 1
    && /ExportOptions provisioningProfiles has no entry for KodeWatch \(com\.tencent\.kodeMobile\.watchkitapp\)/.test(error.stderr))
})
