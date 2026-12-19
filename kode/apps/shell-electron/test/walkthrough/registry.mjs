import { coldStart, viewRestack, sidebarIsolation, usageIsland, modalOcclusion, desktopTui } from './desktop.mjs'
import { sharedMemoryPanel } from './memory.mjs'
import { remoteDeviceResilience, remoteConversationSubagentsPill } from './remote.mjs'
import { botWorkspacePicker, filePreviewPermissions } from './partner.mjs'

export const checkpoints = Object.freeze({
  'cold-start': coldStart,
  'view-restack': viewRestack,
  'sidebar-isolation': sidebarIsolation,
  'usage-island': usageIsland,
  'modal-occlusion': modalOcclusion,
  'shared-memory-panel': sharedMemoryPanel,
  'remote-device-resilience': remoteDeviceResilience,
  'remote-conversation-subagents-pill': remoteConversationSubagentsPill,
  'bot-workspace-picker': botWorkspacePicker,
  'file-preview-permissions': filePreviewPermissions,
  'desktop-tui': desktopTui,
})
