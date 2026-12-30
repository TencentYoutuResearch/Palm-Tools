<script lang="ts">
  import { ipc } from './ipc'
  let { images, deviceId }: { images?: { id: string; device_id?: string }[]; deviceId?: string } = $props()
  let dialog: HTMLDialogElement
  let selected = $state<{ id: string; url: string }>()
  let visible = $state(false)
  function observe(node: HTMLElement) {
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) {
        visible = true
        observer.disconnect()
      }
    }, { rootMargin: '160px' })
    observer.observe(node)
    return { destroy: () => observer.disconnect() }
  }
  const loaded = new Map<string, Promise<string>>()
  function load(image: { id: string; device_id?: string }) {
    const source = image.device_id || deviceId
    const key = JSON.stringify([source, image.id])
    let pending = loaded.get(key)
    if (!pending) {
      pending = ipc.fetchRemoteDeviceImage(source, image.id).then(result => `data:${result.mime};base64,${result.data_base64}`)
      loaded.set(key, pending)
    }
    return pending
  }
</script>

<div class="images" use:observe>
  {#if visible}
  {#each Array.isArray(images) ? images : [] as image (JSON.stringify([image.device_id, image.id]))}
    {#await load(image)}
      <span>正在加载图片…</span>
    {:then url}
      <button type="button" aria-label="查看原图" onclick={() => { selected = { id: image.id, url }; dialog.showModal() }}>
        <img src={url} alt="会话图片" loading="lazy" />
      </button>
    {:catch}
      <span>图片无法加载</span>
    {/await}
  {/each}
  {/if}
</div>

<dialog bind:this={dialog} aria-label="图片预览" onclick={(event) => { if (event.target === dialog) dialog.close() }}>
  {#if selected}
    <button type="button" onclick={() => dialog.close()}>关闭</button>
    <a href={selected.url} download={selected.id}>下载原图</a>
    <img src={selected.url} alt="会话图片" />
  {/if}
</dialog>

<style>
  .images { min-height: 80px; display: flex; flex-wrap: wrap; gap: 8px; }
  .images img { width: 112px; height: 80px; object-fit: contain; }
  dialog { width: 100vw; height: 100vh; max-width: none; max-height: none; margin: 0; background: var(--bg-base); color: var(--fg-primary); text-align: center; }
  dialog a { color: inherit; margin-inline: 12px; }
  dialog img { display: block; max-width: 95vw; max-height: 86vh; margin: auto; object-fit: contain; }
</style>
