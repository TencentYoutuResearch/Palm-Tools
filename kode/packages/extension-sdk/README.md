# @kode/extension-sdk

Client for the Kode extension API (`kode.api/v1`, served by the Kode backend
at `/api/ext/v1`). Kode passes `KODE_EXT_API` and `KODE_EXT_TOKEN` to an
extension backend whose manifest requests API capabilities.

```js
import { KodeExtension } from '@kode/extension-sdk'
const kode = new KodeExtension()
const { event_cursor } = await kode.hello()
const { session } = await kode.createSession({ backendKey: 'claude', cwd, initialInput: 'hi', labels: ['team:call'] })
for await (const event of kode.events({ after: event_cursor, kinds: ['session.turn_completed'] })) {
  if (event.session_id === session.id) console.log(event.payload.final_message?.text)
}
```

| Capability | Allows |
|---|---|
| `sessions.create` | start sessions (owned by this extension) |
| `sessions.input` / `sessions.interrupt` | write to / stop owned sessions |
| `sessions.read` | list and read sessions it does not own; `owner: 'any'` |
| `events.subscribe` | the event stream |
| `ui.notify` | `badge(panel, count)` and `notify({ title, body, panel })` without a page open |
| `events.publish` | `publish(name, payload)`: an event `<extension-id>/<name>` the user's bots can watch (关注) |
| `tools.provide` | answer `contributes.agentTools` with `serveTools(handlers)`; the tools appear in the MCP of sessions this extension starts (optionally only those with given labels) |
| `bots.read` | list bots and start sessions using an id returned by `listBots()` |

Events: `session.created`, `session.input_result`, `session.turn_started`,
`session.turn_completed` (with `final_message`), `session.awaiting`,
`session.awaiting_cleared`, `session.exited`. `events()` resumes from the last
cursor after a disconnect.

`session.turn_completed` carries an `outcome`: `idle` for a turn that ended
with its `final_message`; `exited` when the session left first; `interrupted`
when an application restart cut the turn off. An interrupted turn has no
`final_message`, and its `reason` is `restart` (Kode continues the session
after the restart when that setting is on) or `resume_failed` (that
continuation did not run; `error` says why).
