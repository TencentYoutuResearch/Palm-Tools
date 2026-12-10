export class KodeApiError extends Error {
  status: number
}

export type SessionLifecycle = 'starting' | 'idle' | 'busy' | 'awaiting' | 'failed' | 'exited'

export type MessageStatus =
  | 'queued'
  | 'received'
  | 'delivering'
  | 'accepted'
  | 'uncertain'
  | 'rejected'
  | 'expired'

export type DeliveryPhase = 'prepared' | 'queued' | 'consumed'

export type CancellationState = 'requested' | 'queued_removed' | 'cancel_unconfirmed'

/** `stream.heartbeat`: liveness plus the producer's current seq watermark. */
export interface StreamHeartbeat {
  seq: number
  ts: number
}

/** `stream.missed`: snapshot/REST resync after lag or retention pruning. */
export interface StreamMissed {
  missed_count: number
  /** Exclusive floor; discard queued events with seq <= snapshot_seq. */
  snapshot_seq: number
  reason: string
  active_sessions?: number[]
  snapshot?: unknown
}

/** Canonical `kode.json/v1` handshake from `GET /api/ext/v1/hello`. */
export interface ProtocolHello {
  /** Canonical protocol name (`kode.json/v1`). */
  protocol: string
  protocol_version: number
  /** Present on current hosts; optional for older hosts. */
  protocol_generation?: number
  /** ProtocolHello's identity fields are optional in the Rust struct. */
  node_id?: string
  server_kind?: string
  server_version?: string
  features: string[]
  capabilities: string[]
  event_cursor: number
  /** Legacy/business fields retained alongside the canonical handshake. */
  api_version: number
  extension_id: string
  runtimes: { gui: boolean }
  [key: string]: unknown
}

export interface CursorState {
  node_id: string
  session_id: string
  news: number
  seen: number
  noted: number
  unread: number
  unnoted: number
  retention_floor: number
}

export interface ExtensionEvent {
  seq: number
  session_id: number
  kind:
    | 'session.created'
    | 'session.input_result'
    | 'session.turn_started'
    | 'session.turn_completed'
    | 'session.awaiting'
    | 'session.awaiting_cleared'
    | 'session.exited'
    | 'stream.heartbeat'
    | 'stream.missed'
    | (string & {})
  payload: Record<string, unknown>
  ts: number
}

export interface SessionOwnership {
  owner: string
  labels: string[]
  meta: unknown
  parent: number | null
}

export interface Session {
  id: number
  title?: string
  backend_key?: string
  status?: string
  cwd?: string
  ext: SessionOwnership | null
  [key: string]: unknown
}

export interface Bot {
  id: string
  name: string
  avatar: string | null
  backend_key: string
  model: string | null
  permission_ceiling: 'plan' | 'default' | 'acceptEdits' | 'bypassPermissions'
  memory_scope: string
  default: boolean
}

export interface CreateSessionOptions {
  /** Run as a bot (`'default'` = the user's assistant). Needs `bots.read`. */
  bot?: string
  backendKey?: string
  cwd?: string
  model?: string
  permissionMode?: 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions'
  initialInput?: string
  labels?: string[]
  meta?: unknown
  parent?: number
  idempotencyKey?: string
}

export class KodeExtension {
  constructor(options?: { api?: string; token?: string; fetch?: typeof fetch })
  hello(): Promise<ProtocolHello>
  schema(): Promise<Record<string, unknown>>
  listSessions(options?: { owner?: 'self' | 'any'; label?: string }): Promise<Session[]>
  getSession(id: number): Promise<Session>
  serveTools(handlers: Record<string, (args: Record<string, unknown>, session: { id: number; labels: string[]; meta: unknown; parent: number | null }) => unknown>, options?: { signal?: AbortSignal }): Promise<void>
  listBots(): Promise<{ bots: Bot[]; default_bot: string | null }>
  badge(panel: string, count: number): Promise<{ ok: true }>
  notify(notification: { title: string; body?: string; severity?: 'info' | 'success' | 'warning' | 'error'; panel?: string }): Promise<{ ok: true }>
  publish(name: string, payload?: Record<string, unknown>): Promise<{ topic: string }>
  createSession(options: CreateSessionOptions): Promise<{ session: Session; initial_input: 'pending' | null }>
  sendInput(id: number, text: string, options?: { idempotencyKey?: string }): Promise<{ accepted: true }>
  interrupt(id: number, options?: { idempotencyKey?: string }): Promise<{ accepted: true }>
  updateMeta(id: number, update: { labels?: string[]; meta?: unknown }): Promise<SessionOwnership>
  events(options?: {
    kinds?: string[]
    owner?: 'self' | 'any'
    session?: number
    after?: number
    signal?: AbortSignal
    onHeartbeat?: (hb: StreamHeartbeat) => void
    onMissed?: (missed: StreamMissed) => void
    includeControl?: boolean
  }): AsyncGenerator<ExtensionEvent>
}

export function parseSse(body: AsyncIterable<Uint8Array>): AsyncGenerator<{ id?: string; event?: string; data: string }>
