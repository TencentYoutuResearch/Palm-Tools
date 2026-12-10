/** DSH reads the bridge's unified host registry. The old `ssh-hosts` document
 * is read once, handed to the migration endpoint, then never touched again. */
const encode = value => encodeURIComponent(value)

export function hostFromRecord(record) {
  const web = record.services?.dsh_web
  if (!record.ssh?.host || !web?.remote_port || !web?.token) return undefined
  return {
    id: record.node_id,
    name: record.display_name || record.node_id,
    host: record.ssh.host,
    port: record.ssh.port || 22,
    ...(record.ssh.config_file ? { config_file: record.ssh.config_file } : {}),
    remote_port: web.remote_port,
    token: web.token,
    managed: true,
    node_id: record.node_id,
    aliases: record.aliases ?? [],
  }
}

export class UnifiedHosts {
  constructor(client) {
    this.client = client
    this.migrated = false
  }
  async read() {
    if (!this.migrated) {
      // One-shot migration: legacy ssh-hosts document -> unified records.
      try {
        const doc = await this.client.call('/api/v1/messaging/workbench/documents/ssh-hosts')
        await this.client.call('/api/v1/hosts/migrate', { source: 'dsh_ssh_hosts', entries: Array.isArray(doc?.value) ? doc.value : [] })
      } catch {}
      this.migrated = true
    }
    const listing = await this.client.call('/api/v1/hosts')
    return (listing?.hosts ?? []).map(hostFromRecord).filter(Boolean)
  }
  /** Manual "paste an access URL" hosts still work; dsh web token stays in services.dsh_web. */
  async upsert(host) {
    const record = await this.client.call('/api/v1/hosts', {
      ...(host.node_id ? { node_id: host.node_id } : {}),
      display_name: host.name,
      ssh: { host: host.host, port: host.port, ...(host.config_file ? { config_file: host.config_file } : {}) },
    })
    const node = record.node_id
    await this.client.request('PATCH', `/api/v1/hosts/${encode(node)}`, {
      services: { dsh_web: { remote_port: host.remote_port, token: host.token } },
    })
    return node
  }
  async remove(node) {
    await this.client.request('DELETE', `/api/v1/hosts/${encode(node)}`)
  }
}
