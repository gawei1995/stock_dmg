// eslint-disable-next-line @typescript-eslint/no-require-imports -- Electron preload is intentionally CommonJS.
const { contextBridge, ipcRenderer } = require("electron");

const listen = (channel, callback) => {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

// Keep the native TradingView surface mounted behind the selected panel.
// A return from review must restore the panel even across async navigation.
let panel = "cockpit";
let workspace = "cockpit";
function displayWorkspace() {
  return ipcRenderer.invoke("workspace:set-mode", { mode: workspace === "review" ? "review" : panel });
}
contextBridge.exposeInMainWorld("cockpit", {
  getInitialState: () => ipcRenderer.invoke("cockpit:get-initial-state"),
  health: {
    snapshot: () => ipcRenderer.invoke("health:snapshot"),
    setOpen: (open) => ipcRenderer.invoke("health:set-open", { open }),
  },
  connectLongbridge: (request) => ipcRenderer.invoke("longbridge:connect", request),
  refreshPortfolio: () => ipcRenderer.invoke("longbridge:refresh"),
  brokers: {
    snapshot: () => ipcRenderer.invoke("brokers:snapshot"),
    refresh: (scope) => ipcRenderer.invoke("brokers:refresh", { scope }),
    configureIbkr: (config) => ipcRenderer.invoke("ibkr:configure", config),
    discoverIbkr: () => ipcRenderer.invoke("ibkr:discover"),
    loginIbkr: (config) => ipcRenderer.invoke("ibkr:login", config),
  },
  forgetLongbridge: () => ipcRenderer.invoke("longbridge:forget"),
  openExternal: (url) => ipcRenderer.invoke("external:open", url),
  getAgentCapabilities: () => ipcRenderer.invoke("agent:capabilities"),
  recheckAgentReadOnlyGuard: () => ipcRenderer.invoke("agent:guard:recheck"),
  setAgentNetworkPreferences: (request) => ipcRenderer.invoke("agent:network:preferences", request),
  getAgentHistory: (request) => ipcRenderer.invoke("agent:history:list", request),
  agentSessions: {
    list: () => ipcRenderer.invoke("agent:sessions:list"),
    create: (request) => ipcRenderer.invoke("agent:sessions:create", request),
    switch: (threadId) => ipcRenderer.invoke("agent:sessions:switch", { threadId }),
    open: (threadId) => ipcRenderer.invoke("agent:sessions:open", { threadId }),
  },
  runAgent: (request) => ipcRenderer.invoke("agent:run", request),
  recoverAgentResult: (request) => ipcRenderer.invoke("agent:result:recover", request),
  cancelAgent: (request) => ipcRenderer.invoke("agent:cancel", request),
  savePlan: (run) => ipcRenderer.invoke("agent:save-plan", run),
  workspace: {
    setMode: (mode) => {
      workspace = mode === "review" ? "review" : "cockpit";
      return displayWorkspace();
    },
  },
  overview: {
    setPanel: (open) => {
      panel = open ? "overview" : "cockpit";
      return displayWorkspace();
    },
    read: () => ipcRenderer.invoke("overview:read"),
    refresh: (provider) => ipcRenderer.invoke("overview:refresh", provider),
    importCsv: (text) => ipcRenderer.invoke("overview:import", text),
    onReset: (callback) => listen("cockpit:overview-reset", callback),
  },
  research: {
    snapshot: () => ipcRenderer.invoke("research:snapshot"),
    create: (request) => ipcRenderer.invoke("research:create", request),
    revise: (request) => ipcRenderer.invoke("research:revise", request),
    addEvidence: (request) => ipcRenderer.invoke("research:evidence:add", request),
    addObservation: (request) => ipcRenderer.invoke("research:observation:add", request),
    setStatus: (request) => ipcRenderer.invoke("research:status", request),
    linkReview: (request) => ipcRenderer.invoke("research:review:link", request),
    acceptProposal: (request) => ipcRenderer.invoke("research:proposal:accept", request),
  },
  reviewArchiveLedger: (request) => ipcRenderer.invoke("review:ledger:archive", request),
  technicalRadar: {
    snapshot: () => ipcRenderer.invoke("technical:radar:snapshot"),
    run: () => ipcRenderer.invoke("technical:radar:run"),
    addWatchlist: (symbol) => ipcRenderer.invoke("technical:watchlist:add", { symbol }),
    removeWatchlist: (symbol) => ipcRenderer.invoke("technical:watchlist:remove", { symbol }),
    confirmLinkage: (request) => ipcRenderer.invoke("technical:linkage:confirm", request),
    removeLinkage: (symbol) => ipcRenderer.invoke("technical:linkage:remove", { symbol }),
  },
  review: {
    snapshot: (request) => ipcRenderer.invoke("review:snapshot", request),
    intakeSnapshot: (request) => ipcRenderer.invoke("review:intake:snapshot", request),
    lookupEventCandidates: (request) => ipcRenderer.invoke("review:intake:events", request),
    preloadRecentEventCandidates: (request) => ipcRenderer.invoke("review:intake:recent-events", request),
    previewCaseMigration: (request) => ipcRenderer.invoke("review:case:migration-preview", request),
    migrateCase: (request) => ipcRenderer.invoke("review:case:migrate", request),
    createCycle: (request) => ipcRenderer.invoke("review:cycle:create", request),
    createOrderFirstCycle: (request) => ipcRenderer.invoke("review:cycle:create-order-first", request),
    updateCycle: (request) => ipcRenderer.invoke("review:cycle:update", request),
    saveCycleRetrospectiveNote: (request) => ipcRenderer.invoke("review:cycle:retrospective-note", request),
    sealCycle: (request) => ipcRenderer.invoke("review:cycle:seal", request),
    linkCycleRecords: (request) => ipcRenderer.invoke("review:cycle:link-broker", request),
    addCycleCheckpoint: (request) => ipcRenderer.invoke("review:cycle:checkpoint", request),
    capturePortfolioSnapshot: (request) => ipcRenderer.invoke("review:portfolio-snapshot:capture", request),
    setSnapshotBackgroundPreferences: (request) => ipcRenderer.invoke("review:snapshot-background:update", request),
    exportTrustedBackup: () => ipcRenderer.invoke("review:backup:export"),
    restoreTrustedBackup: () => ipcRenderer.invoke("review:backup:restore"),
    syncTradeHistory: (request) => ipcRenderer.invoke("review:trade-history:sync", request),
    syncIntake: (request) => ipcRenderer.invoke("review:intake:sync", request),
    completeTest: (request) => ipcRenderer.invoke("review:test:complete", request),
    recordVerifiedProtocolSample: (request) => ipcRenderer.invoke("review:test:record-verified-sample", request),
    evaluateProtocol: (request) => ipcRenderer.invoke("review:test:evaluate-protocol", request),
    transitionRule: (request) => ipcRenderer.invoke("review:rule:transition", request),
    addRuleReview: (request) => ipcRenderer.invoke("review:rule:review", request),
    createValidationVersion: (request) => ipcRenderer.invoke("review:validation:create-version", request),
    archiveValidation: (request) => ipcRenderer.invoke("review:validation:archive", request),
    acceptLearningProposal: (request) => ipcRenderer.invoke("review:learning:accept", request),
  },
  tv: {
    setBounds: (bounds) => ipcRenderer.send("tv:set-bounds", bounds),
    loadSymbol: (tvSymbol) => ipcRenderer.invoke("tv:load-symbol", tvSymbol),
    reload: () => ipcRenderer.invoke("tv:reload"),
    home: () => ipcRenderer.invoke("tv:home"),
  },
  onStatus: (callback) => listen("cockpit:status", callback),
  onPortfolio: (callback) => listen("cockpit:portfolio", callback),
  onBrokers: (callback) => listen("cockpit:brokers", callback),
  onAgentCapabilities: (callback) => listen("cockpit:agent-capabilities", callback),
  onAgentStream: (callback) => listen("cockpit:agent-stream", callback),
  onAgentResult: (callback) => listen("cockpit:agent-result", callback),
  onTechnicalRadar: (callback) => listen("cockpit:technical-radar", callback),
  onReviewSnapshotUpdated: (callback) => listen("cockpit:review-snapshot-updated", callback),
  onTvState: (callback) => listen("cockpit:tv-state", callback),
  onRequestTvBounds: (callback) => listen("cockpit:request-tv-bounds", callback),
});
