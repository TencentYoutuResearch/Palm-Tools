<script lang="ts">
  import Icon from './Icon.svelte'
  import { currentLocale, t } from './i18n'
  import type { UiMode } from './startup_mode'

  // Report the choice to the setup flow. This panel never starts a runtime.
  let { onChoose, busy = false, error = '', dshIssue = '' }: {
    onChoose: (mode: UiMode) => void
    busy?: boolean
    error?: string
    dshIssue?: string
  } = $props()

  const modes = [
    { id: 'view', name: 'dsh', icon: 'message-square' },
    { id: 'tui', name: 'tui', icon: 'terminal' },
  ] as const
  const tr = (key: string) => {
    void $currentLocale
    return t(key)
  }
  const buttons: HTMLButtonElement[] = []
  function navigate(event: KeyboardEvent, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const delta = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key]
    if (!delta) return
    event.preventDefault()
    buttons[index + delta]?.focus()
  }
</script>

<section class="setup" aria-labelledby="setup-title">
  <div class="drag" data-tauri-drag-region aria-hidden="true"></div>
  <div class="scroll">
    <div class="panel">
      <header>
        <span class="kode-mark" aria-hidden="true"></span>
        <h1 id="setup-title">{tr('firstRun.title')}</h1>
        <p>{tr('firstRun.hint')}</p>
      </header>

      <div class="choices" aria-busy={busy}>
        {#each modes as mode, index (mode.id)}
          <button
            type="button"
            bind:this={buttons[index]}
            disabled={busy || (mode.id === 'view' && !!dshIssue)}
            aria-labelledby={`title-${mode.id}`}
            aria-describedby={`detail-${mode.id}${mode.id === 'view' ? ' setup-install' : ''}`}
            onkeydown={(event) => navigate(event, index)}
            onclick={() => onChoose(mode.id)}
          >
            <!-- The same task in each mode. Previews are illustrations, not live sessions. -->
            <span class="preview" aria-hidden="true">
              {#if mode.id === 'tui'}
                <span class="terminal">
                  <span><b>›</b> {tr('firstRun.preview.request')}</span>
                  <span class="command">$ pnpm test</span>
                  <span><b>✓</b> {tr('firstRun.preview.result')}</span>
                  <span class="prompt"><b>›</b> <span class="cursor"></span></span>
                </span>
              {:else}
                <span class="chat">
                  <span class="request">{tr('firstRun.preview.request')}</span>
                  <span class="tool"><img src="/agent-avatars/kode.png" alt="" width="22" height="22" />
                    <Icon name="terminal" size={13} /> pnpm test
                    <Icon name="check" size={13} />
                  </span>
                  <span>{tr('firstRun.preview.result')}</span>
                  <span class="composer">
                    <Icon name="plus" size={13} />
                    <span class="send"><Icon name="arrow-up" size={12} /></span>
                  </span>
                </span>
              {/if}
            </span>
            <span class="title" id={`title-${mode.id}`}>
              <Icon name={mode.icon} size={17} />
              {tr(`firstRun.${mode.name}.title`)}
              {#if mode.id === 'view'}<span class="recommended">{tr('firstRun.recommended')}</span>{/if}
              <span class="next"><Icon name="arrow-right" size={16} /></span>
            </span>
            <span class="detail" id={`detail-${mode.id}`}>{tr(`firstRun.${mode.name}.description`)}</span>
          </button>
        {/each}
      </div>

      <p class="note" id="setup-install" role="status"><Icon name="info" size={14} />{dshIssue || tr('firstRun.install')}</p>
      {#if busy}
        <p role="status">{tr('firstRun.saving')}</p>
      {:else if error}
        <p class="error" role="alert">{error}</p>
      {/if}
    </div>
  </div>
</section>

<style>
  .setup {
    display: grid;
    grid-template-rows: 44px minmax(0, 1fr);
    width: 100%;
    height: 100%;
    color: var(--fg-primary);
    background: var(--bg-base);
    font: var(--fs-md)/1.55 var(--font-ui);
  }
  .drag { -webkit-app-region: drag; }
  .scroll {
    display: flex;
    overflow: auto;
    padding: var(--sp-4) var(--sp-5) 60px;
  }
  .panel { width: min(100%, 656px); margin: auto; text-align: center; }
  header { display: grid; justify-items: center; gap: var(--sp-2); }
  h1 { margin: var(--sp-3) 0 0; font-size: var(--fs-xl); font-weight: var(--fw-semi); }
  p { margin: 0; color: var(--fg-secondary); overflow-wrap: anywhere; }
  .choices {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--sp-4);
    margin-block: var(--sp-5) var(--sp-4);
  }
  button {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: var(--sp-2);
    padding: var(--sp-4);
    color: inherit;
    background: var(--bg-elevated);
    border: 1px solid var(--bd-default);
    border-radius: var(--rad-lg);
    font: inherit;
    text-align: left;
    cursor: pointer;
    transition: border-color var(--t-fast), background var(--t-fast);
  }
  button:enabled:is(:hover, :focus-visible) { border-color: var(--acc); }
  button:focus-visible { outline: 2px solid var(--bd-focus); outline-offset: 3px; }
  button:enabled:active { background: color-mix(in srgb, var(--acc) 8%, var(--bg-elevated)); }
  button:disabled { opacity: .55; cursor: not-allowed; }
  .choices[aria-busy='true'] button { cursor: wait; }
  .title {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    font-size: var(--fs-lg);
    font-weight: var(--fw-semi);
  }
  .next { display: flex; margin-left: auto; color: var(--fg-secondary); }
  button:enabled:is(:hover, :focus-visible) .next { color: var(--acc); }
  .detail { color: var(--fg-secondary); }
  .preview {
    display: grid;
    align-items: center;
    min-height: 140px;
    margin-bottom: var(--sp-2);
    padding-inline: var(--sp-4);
    font-size: var(--fs-sm);
    color: var(--fg-primary);
    background: var(--bg-input);
    border: 1px solid var(--bd-muted);
    border-radius: var(--rad-md);
  }
  .terminal, .chat { display: grid; gap: var(--sp-1); }
  .terminal, .tool { font-family: var(--font-mono); }
  .terminal b { color: var(--acc); }
  .command { margin-left: var(--sp-4); color: var(--fg-secondary); }
  .prompt { margin-top: var(--sp-2); padding-top: var(--sp-1); border-top: 1px solid var(--bd-default); }
  .cursor { display: inline-block; vertical-align: middle; width: 7px; height: 13px; background: var(--acc); }
  .request {
    justify-self: end;
    padding: var(--sp-1) var(--sp-3);
    background: var(--acc-soft);
    border-radius: var(--rad-lg) var(--rad-lg) var(--rad-sm) var(--rad-lg);
  }
  .tool, .composer { display: flex; align-items: center; gap: var(--sp-2); color: var(--fg-secondary); }
  .composer {
    justify-content: space-between;
    height: 28px;
    margin-top: var(--sp-2);
    padding-inline: var(--sp-2);
    border: 1px solid var(--bd-default);
    border-radius: var(--rad-md);
    background: var(--bg-elevated);
  }
  .send { display: grid; place-items: center; width: 18px; height: 18px; border-radius: 50%; background: var(--acc-soft); color: var(--acc); }
  .note { display: flex; justify-content: center; gap: var(--sp-2); font-size: var(--fs-sm); }
  .note :global(svg) { margin-top: 2px; }
  .error { color: var(--st-err); user-select: text; }
  .error, [role="status"] { margin-top: var(--sp-3); }
  @media (max-width: 580px) {
    .choices { grid-template-columns: 1fr; gap: var(--sp-3); }
  }
  @media (max-width: 580px), (max-height: 520px) {
    .preview { display: none; }
    .scroll { padding: var(--sp-3) var(--sp-4) var(--sp-5); }
  }
  @media (prefers-reduced-motion: reduce) {
    button { transition: none; }
  }
  @media (forced-colors: active) {
    button { border-color: ButtonText; }
    button:focus-visible { outline-color: Highlight; }
  }
  .kode-mark { width: 54px; height: 54px; }
  .choices button:first-child:enabled { border-color: color-mix(in srgb,var(--acc) 65%, transparent); background: color-mix(in srgb,var(--acc) 7%,var(--bg-card)); }
  .recommended { padding: 2px 7px; border-radius: 99px; color: white; background: var(--action); font-size: 10px; }
  .tool img { border-radius: 50%; }
  @media (max-width: 600px) { .choices { grid-template-columns: 1fr; } }
</style>
