'use strict';

const { contextBridge, ipcRenderer, clipboard } = require('electron');

async function invoke(channel, ...args) {
  const res = await ipcRenderer.invoke(channel, ...args);
  if (!res || res.ok !== true) {
    const err = new Error((res && res.msg) || '操作失败');
    if (res && res.data) err.data = res.data;
    throw err;
  }
  return res.data;
}

function subscribe(channel, callback) {
  const listener = (event, payload) => {
    try {
      callback(payload);
    } catch (err) {
      console.error(err);
    }
  };
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('wenchen', {
  app: {
    info: () => invoke('app:info'),
    openExternal: (url) => invoke('app:openExternal', url),
    showItemInFolder: (p) => invoke('app:showItemInFolder', p),
    openSettings: (section) => invoke('app:openSettings', section),
    openFtp: () => invoke('app:openFtp'),
    openSftp: () => invoke('app:openSftp'),
    openAi: () => invoke('app:openAi'),
    openLogin: (provider) => invoke('app:openLogin', provider),
    openMini: () => invoke('app:openMini'),
    openPanel: () => invoke('app:openPanel'),
    resetClient: () => invoke('app:resetClient'),
    showMain: () => invoke('app:showMain'),
    hideMini: () => ipcRenderer.send('mini:hide'),
    quit: () => ipcRenderer.send('app:quit'),
    connectFromMini: (hostId) => invoke('mini:connect', hostId),
    miniTop: () => invoke('mini:getTop'),
    setMiniTop: (pinned) => invoke('mini:setTop', pinned),
    refitMain: () => invoke('app:refitMain'),
    onRefit: (cb) => subscribe('terminal:refit', cb),
    onMiniStatus: (cb) => subscribe('mini:status', cb),
    onConnectRequest: (cb) => subscribe('host:connect', cb),
    pickFile: (options) => invoke('app:pickFile', options),
    minimize: () => ipcRenderer.send('window:minimize'),
    toggleMaximize: () => ipcRenderer.send('window:toggleMaximize'),
    close: () => ipcRenderer.send('window:close'),
    minimizeSelf: () => ipcRenderer.send('window:minimizeSelf'),
    closeSelf: () => ipcRenderer.send('window:closeSelf'),
    onMaximized: (cb) => subscribe('window:maximized', cb),
    onToast: (cb) => subscribe('app:toast', cb),
  },

  vault: {
    status: () => invoke('vault:status'),
    unlock: (password) => invoke('vault:unlock', password),
    setMasterPassword: (password) => invoke('vault:setMasterPassword', password),
    removeMasterPassword: () => invoke('vault:removeMasterPassword'),
    lock: () => invoke('vault:lock'),
    onChanged: (cb) => subscribe('vault:changed', cb),
  },

  hosts: {
    list: () => invoke('hosts:list'),
    save: (payload) => invoke('hosts:save', payload),
    remove: (id) => invoke('hosts:remove', id),
    duplicate: (id) => invoke('hosts:duplicate', id),
    onChanged: (cb) => subscribe('hosts:changed', cb),
  },

  session: {
    set: (payload) => invoke('session:set', payload),
    clear: (sessionId) => invoke('session:clear', sessionId),
    active: () => invoke('session:active'),
    byHost: (hostId) => invoke('session:byHost', hostId),
    tail: (sessionId) => invoke('session:tail', sessionId),
    onActive: (cb) => subscribe('mini:active', cb),
  },

  groups: {
    save: (payload) => invoke('groups:save', payload),
    remove: (id) => invoke('groups:remove', id),
  },

  settings: {
    get: () => invoke('settings:get'),
    set: (patch) => invoke('settings:set', patch),
    onChanged: (cb) => subscribe('settings:changed', cb),
    onGoto: (cb) => subscribe('settings:goto', cb),
  },

  oauth: {
    login: () => invoke('oauth:login'),
    logout: () => invoke('oauth:logout'),
    me: () => invoke('oauth:me'),
    refresh: () => invoke('oauth:refresh'),
    onChanged: (cb) => subscribe('oauth:changed', cb),
  },

  xgorb: {
    login: () => invoke('xgorb:login'),
    logout: () => invoke('xgorb:logout'),
    me: () => invoke('xgorb:me'),
    onChanged: (cb) => subscribe('xgorb:changed', cb),
  },

  cloud: {
    status: () => invoke('cloud:status'),
    unlock: () => invoke('cloud:unlock'),
    lock: () => invoke('cloud:lock'),
    push: (scope) => invoke('cloud:push', scope),
    pull: (mode, scope) => invoke('cloud:pull', mode, scope),
    inspect: () => invoke('cloud:inspect'),
    removeScope: (scope) => invoke('cloud:remove', scope),
    removeItems: (itemMap) => invoke('cloud:removeItems', itemMap),
    quota: () => invoke('cloud:quota'),
    health: () => invoke('cloud:health'),
    signOut: () => invoke('cloud:signOut'),
    onEvent: (cb) => subscribe('cloud:event', cb),
  },

  ssh: {
    connect: (payload) => invoke('ssh:connect', payload),
    attach: (sessionId) => invoke('ssh:attach', sessionId),
    test: (payload) => invoke('ssh:test', payload),
    write: (sessionId, data) => invoke('ssh:write', sessionId, data),
    resize: (sessionId, cols, rows) => invoke('ssh:resize', sessionId, cols, rows),
    disconnect: (sessionId) => invoke('ssh:disconnect', sessionId),
    record: (sessionId, enabled) => invoke('ssh:record', sessionId, enabled),
    forgetHostKey: (key) => invoke('ssh:forgetHostKey', key),
    bulkExec: (hostIds, command) => invoke('ssh:bulkExec', hostIds, command),
    onData: (cb) => subscribe('ssh:data', cb),
    onStatus: (cb) => subscribe('ssh:status', cb),
    onMonitor: (cb) => subscribe('ssh:monitor', cb),
    onTransfer: (cb) => subscribe('ssh:transfer', cb),
    onBulkProgress: (cb) => subscribe('ssh:bulk-progress', cb),
  },

  monitor: {
    start: (sessionId) => invoke('monitor:start', sessionId),
    stop: (sessionId) => invoke('monitor:stop', sessionId),
  },

  records: {
    list: () => invoke('record:list'),
    read: (file) => invoke('record:read', file),
    remove: (file) => invoke('record:delete', file),
    reveal: (file) => invoke('record:reveal', file),
    export: (file) => invoke('record:export', file),
  },

  sftp: {
    home: (sessionId) => invoke('sftp:home', sessionId),
    list: (sessionId, path) => invoke('sftp:list', sessionId, path),
    mkdir: (sessionId, path) => invoke('sftp:mkdir', sessionId, path),
    remove: (sessionId, path) => invoke('sftp:remove', sessionId, path),
    rename: (sessionId, from, to) => invoke('sftp:rename', sessionId, from, to),
    read: (sessionId, path) => invoke('sftp:read', sessionId, path),
    write: (sessionId, path, content) => invoke('sftp:write', sessionId, path, content),
    download: (sessionId, path) => invoke('sftp:download', sessionId, path),
    upload: (sessionId, dir, localPaths) => invoke('sftp:upload', sessionId, dir, localPaths),
    chmod: (sessionId, path, mode) => invoke('sftp:chmod', sessionId, path, mode),
  },

  fs: {
    home: () => invoke('fs:home'),
    listDir: (dir) => invoke('fs:listDir', dir),
    saveText: (name, content) => invoke('fs:saveText', name, content),
  },

  tunnels: {
    create: (sessionId, spec) => invoke('tunnel:create', sessionId, spec),
    list: (sessionId) => invoke('tunnel:list', sessionId),
    close: (sessionId, tunnelId) => invoke('tunnel:close', sessionId, tunnelId),
    rules: (hostId) => invoke('tunnel:rules', hostId),
    ruleSave: (payload) => invoke('tunnel:ruleSave', payload),
    ruleRemove: (id) => invoke('tunnel:ruleRemove', id),
  },

  keys: {
    list: () => invoke('key:list'),
    generate: (payload) => invoke('key:generate', payload),
    import: () => invoke('key:import'),
    remove: (id) => invoke('key:remove', id),
    addToAgent: (id) => invoke('key:addToAgent', id),
  },

  audit: {
    add: (action, detail) => invoke('audit:add', action, detail),
    list: (filters) => invoke('audit:list', filters),
    exportCsv: (filters) => invoke('audit:exportCsv', filters),
  },

  ftp: {
    listServers: () => invoke('ftp:listServers'),
    saveServer: (payload) => invoke('ftp:saveServer', payload),
    removeServer: (id) => invoke('ftp:removeServer', id),
    syncFromCloud: () => invoke('ftp:syncFromCloud'),
    connect: (payload) => invoke('ftp:connect', payload),
    list: (sessionId, dir) => invoke('ftp:list', sessionId, dir),
    cwd: (sessionId, dir) => invoke('ftp:cwd', sessionId, dir),
    mkdir: (sessionId, name) => invoke('ftp:mkdir', sessionId, name),
    remove: (sessionId, name, isDir, recursive) => invoke('ftp:remove', sessionId, name, isDir, recursive),
    rename: (sessionId, from, to) => invoke('ftp:rename', sessionId, from, to),
    upload: (sessionId, dir, localPaths) => invoke('ftp:upload', sessionId, dir, localPaths),
    chmod: (sessionId, path, mode) => invoke('ftp:chmod', sessionId, path, mode),
    diff: (sessionId, path) => invoke('ftp:diff', sessionId, path),
    onTransfer: (cb) => subscribe('ftp:transfer', cb),
    download: (sessionId, path) => invoke('ftp:download', sessionId, path),
    readFile: (sessionId, path) => invoke('ftp:readFile', sessionId, path),
    writeFile: (sessionId, path, content) => invoke('ftp:writeFile', sessionId, path, content),
    close: (sessionId) => invoke('ftp:close', sessionId),
  },

  ai: {
    config: () => invoke('ai:config'),
    saveConfig: (patch) => invoke('ai:saveConfig', patch),
    test: () => invoke('ai:test'),
    models: () => invoke('ai:models'),
    chat: (payload) => invoke('ai:chat', payload),
    taskState: () => invoke('ai:taskState'),
    approve: (id, allow) => invoke('ai:approve', id, allow),
    choose: (id, value) => invoke('ai:choose', id, value),
    reportSession: (payload) => invoke('ai:session', payload),
    top: () => invoke('ai:top'),
    setTop: (pinned) => invoke('ai:setTop', pinned),
    openWithPrompt: (prompt) => invoke('ai:openWithPrompt', prompt),
    loadChat: () => invoke('ai:loadChat'),
    saveChat: (payload) => invoke('ai:saveChat', payload),
    compare: (payload) => invoke('ai:compare', payload),
    pendingPrompt: () => invoke('ai:pendingPrompt'),
    onEvent: (cb) => subscribe('ai:event', cb),
  },

  history: {
    list: () => invoke('history:list'),
    add: (entry) => invoke('history:add', entry),
    clear: () => invoke('history:clear'),
  },

  local: {
    spawn: (shell) => invoke('local:spawn', { shell }),
    write: (sessionId, data) => invoke('local:write', sessionId, data),
    close: (sessionId) => invoke('local:close', sessionId),
  },

  snippets: {
    list: () => invoke('snippets:list'),
    save: (item) => invoke('snippets:save', item),
    remove: (id) => invoke('snippets:remove', id),
  },

  data: {
    importSshConfig: () => invoke('data:importSshConfig'),
    exportVault: (password) => invoke('data:export', password),
    importVault: (password) => invoke('data:import', password),
    audit: (limit) => invoke('data:audit', limit),
  },

  update: {
    check: () => invoke('update:check'),
    dismiss: (version) => invoke('update:dismiss', version),
    download: (asset) => invoke('update:download', { asset }),
    downloadPatch: (asset, version) => invoke('update:downloadPatch', { asset, version }),
    install: (filePath) => invoke('update:install', { path: filePath }),
    onProgress: (cb) => subscribe('update:progress', cb),
    onResult: (cb) => subscribe('update:result', cb),
    onPatchFailed: (cb) => subscribe('update:patchFailed', cb),
    onApplying: (cb) => subscribe('update:applying', cb),
    onPatched: (cb) => subscribe('update:patched', cb),
  },

  panel: {
    list: () => invoke('panel:list'),
    save: (payload) => invoke('panel:save', payload),
    remove: (id) => invoke('panel:remove', id),
    test: (payload) => invoke('panel:test', payload),
    connect: (id) => invoke('panel:connect', id),
    call: (id, action, params) => invoke('panel:call', { id, action, params }),
    disconnect: (id) => invoke('panel:disconnect', id),
  },

  fonts: {
    list: () => invoke('fonts:list'),
  },

  log: {
    error: (message) => invoke('logs:error', message),
  },

  clipboard: {
    readText: () => clipboard.readText(),
    writeText: (text) => clipboard.writeText(String(text ?? '')),
  },
});
