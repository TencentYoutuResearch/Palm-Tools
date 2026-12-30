  const createDelegationRolesProposalKit = /* @delegationRolesProposalKit */ null
  let cachedDelegationRolesProposalCard
  function DelegationRolesProposalCard(props) {
    if (!cachedDelegationRolesProposalCard) {
      const kit = createDelegationRolesProposalKit()
      cachedDelegationRolesProposalCard = kit.buildDelegationRolesCardComponent({
        React,
        h,
        kodeT,
        Button,
        Failure,
        IconLoadingOutlineRegular,
        fetchHost,
        parseHostJson,
        directory,
        get AgentAvatar() { return typeof AgentAvatar !== 'undefined' ? AgentAvatar : null },
        get BotAvatar() { return typeof BotAvatar !== 'undefined' ? BotAvatar : null },
        get useBotsData() { return typeof useBotsData === 'function' ? useBotsData : null },
        get refreshBots() { return typeof refreshBots === 'function' ? refreshBots : null },
        get publishBots() { return typeof publishBots === 'function' ? publishBots : null },
        get openSettings() { return typeof openSettings === 'function' ? openSettings : null },
        get openBotSettings() { return typeof openBotSettings === 'function' ? openBotSettings : null },
        get kodeEmbedded() { return typeof kodeEmbedded === 'function' ? kodeEmbedded : null },
        get slots() { return avatarContext?.slots ?? null },
        get useAvatarRules() { return typeof useAvatarRules === 'function' ? useAvatarRules : null },
        get useAvatarLibrary() { return typeof useAvatarLibrary === 'function' ? useAvatarLibrary : null },
        get delegationRoleAvatarProfile() { return typeof delegationRoleAvatarProfile === 'function' ? delegationRoleAvatarProfile : null },
        get isBotRecordUnavailable() { return typeof isBotRecordUnavailable === 'function' ? isBotRecordUnavailable : null },
      }).DelegationRolesProposalCard
    }
    return cachedDelegationRolesProposalCard(props)
  }
