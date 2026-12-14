window.__ModuleLoader__.load({
  id: 'dsh-synapse-context',
  factory: () => {
    const module = { exports: {} }
    const HOST_CLASS = 'dsh-synapse-context-host'
    const OVERLAY_CLASS = 'dsh-synapse-context-overlay'
    const TAB_CLASS = 'dsh-synapse-context-tab'
    const TAB_LABEL = '上下文地图'
    // The creation workbench registers a main panel of its own; 创作地图 is only
    // the switch to it, so the pill keeps behaving like one radio group.
    const WORKBENCH_LABEL = '创作地图'
    const WORKBENCH_PANEL = 'wtt-creation-workbench'
    const NOTICE_CLASS = 'dsh-synapse-context-notice'

    // Same pill geometry as the conversation/map control: this button is meant
    // to read as one more tab, not as a second product's badge.
    const CSS = `
.${TAB_CLASS}{height:28px;border:0;border-radius:999px;background:transparent;padding:0 11px;color:#6b7280;font:600 12px Inter,system-ui,sans-serif;cursor:pointer;white-space:nowrap;-webkit-app-region:no-drag}
.${TAB_CLASS}:hover{background:#f3f4f6;color:#111827}
.${TAB_CLASS}:focus-visible{outline:2px solid #111827;outline-offset:2px}
.${TAB_CLASS}.active{background:#111827;color:#fff}
.${OVERLAY_CLASS}{position:fixed;z-index:110;inset:var(--dsh-frame-chrome-top,var(--dsh-frame-top-clearance,0px)) 0 0 0;background:#f5f7fa}
.${OVERLAY_CLASS}[hidden]{display:none}
.${OVERLAY_CLASS} iframe{display:block;width:100%;height:100%;border:0}
html[data-fullscreen] .${OVERLAY_CLASS}{top:0}
.${NOTICE_CLASS}{position:fixed;z-index:210;left:50%;transform:translateX(-50%);top:calc(var(--dsh-frame-chrome-top,var(--dsh-frame-top-clearance,0px)) + 44px);border:1px solid #e5e7eb;border-radius:8px;background:#fff;padding:8px 12px;color:#111827;font:500 12px Inter,system-ui,sans-serif;box-shadow:0 4px 14px rgba(17,24,39,.12)}
.${NOTICE_CLASS}[hidden]{display:none}
/* 创作地图 lives in the pill, not the sidebar: the workbench's own panellist row
   is hidden so the same view has exactly one door. */
button[aria-label="WTT 创作工作台"]{display:none!important}
`

    /** Every conversation the browser can see, with the workspace it belongs to. */
    const catalogOf = ctx => {
      const sessions = ctx.sessions.list.getSnapshot()
      const workspaces = ctx.workspaces.list.getSnapshot()
      const owner = new Map()
      for (const workspace of workspaces.items ?? []) {
        for (const id of workspace.sessionIds ?? []) owner.set(id, workspace.title)
      }
      return sessions.ids.map(id => {
        const session = sessions.byId[id]
        if (session === undefined) return null
        return {
          sessionId: id,
          title: session.displayTitle ?? id,
          cwd: session.cwd ?? null,
          workspaceTitle: owner.get(id) ?? '未分组',
        }
      }).filter(Boolean)
    }

    module.exports.inject = ['sessions', 'workspaces']
    module.exports.apply = ctx => {
      // Idempotent mount: a hot reload leaves the old pill behind otherwise.
      for (const stale of document.querySelectorAll(`.${HOST_CLASS}`)) stale.remove()
      for (const stale of document.querySelectorAll(`.${TAB_CLASS}`)) stale.remove()

      const style = document.createElement('style')
      style.textContent = CSS
      document.head.append(style)

      const tab = document.createElement('button')
      tab.type = 'button'
      tab.className = TAB_CLASS
      tab.textContent = TAB_LABEL
      tab.title = '把会话聚合成卡片，合成一份交接单'
      tab.setAttribute('aria-pressed', 'false')

      // 创作地图 is not a page of its own: the workbench already registers a DSH
      // main panel, and this button is the tab that selects it. Nothing goes into
      // the sidebar for it.
      const workbenchTab = document.createElement('button')
      workbenchTab.type = 'button'
      workbenchTab.className = TAB_CLASS
      workbenchTab.textContent = WORKBENCH_LABEL
      workbenchTab.title = '创作工作台：整理资料、引用卡片，生成文本 / PPT / 图片 / 视频'
      workbenchTab.setAttribute('aria-pressed', 'false')

      const notice = document.createElement('div')
      notice.className = NOTICE_CLASS
      notice.hidden = true
      let noticeTimer = 0
      const say = text => {
        notice.textContent = text
        notice.hidden = false
        window.clearTimeout(noticeTimer)
        noticeTimer = window.setTimeout(() => { notice.hidden = true }, 4000)
      }

      const overlay = document.createElement('section')
      overlay.className = OVERLAY_CLASS
      overlay.hidden = true
      const frame = document.createElement('iframe')
      frame.title = TAB_LABEL
      frame.src = 'synapse-context/'
      overlay.append(frame)

      const host = document.createElement('div')
      host.className = HOST_CLASS
      host.style.display = 'contents'
      host.append(overlay, notice)
      document.body.append(host)

      const send = (type, payload = {}) => {
        frame.contentWindow?.postMessage({ source: 'dsh-synapse-context', type, ...payload }, window.location.origin)
      }
      const publishCatalog = () => send('synapse-context:catalog', { sessions: catalogOf(ctx) })

      // The pill is a radio group: exactly one view may look selected. The other
      // plugin owns 对话/会话地图, so this page has to clear their mark itself —
      // otherwise the previous tab stays highlighted next to this one.
      let previousView = 'dialog'
      const viewButtons = () => document.querySelectorAll('.dsh-synapse-switch button[data-view]')
      const markView = view => {
        for (const button of viewButtons()) {
          const on = button.getAttribute('data-view') === view
          button.classList.toggle('active', on)
          button.setAttribute('aria-pressed', on ? 'true' : 'false')
        }
      }
      const activeView = () => {
        for (const button of viewButtons()) if (button.classList.contains('active')) return button.getAttribute('data-view')
        return 'dialog'
      }

      // ctx.layout is provided by the layout plugin at runtime; another plugin's
      // service is read through ctx.get so this one still loads without it.
      const layout = () => { try { return ctx.get('layout') ?? null } catch { return null } }
      const activePanel = () => {
        try { return layout()?.panelInfo?.getSnapshot?.()?.activePanelId ?? null } catch { return null }
      }
      const selectPanel = id => {
        try { layout()?.selectPanel?.(id); return true } catch { return false }
      }

      const markWorkbench = on => {
        workbenchTab.classList.toggle('active', on)
        workbenchTab.setAttribute('aria-pressed', on ? 'true' : 'false')
      }
      const hideTheirs = () => {
        document.querySelectorAll('.dsh-synapse-overlay').forEach(node => { node.hidden = true })
      }

      // Only the switch into the workbench touches the pill's other buttons:
      // clearing on the way out would race dsh-synapse's own selection of 对话.
      let workbenchOn = false
      const syncWorkbench = () => {
        const on = activePanel() === WORKBENCH_PANEL
        markWorkbench(on)
        if (on && !workbenchOn) {
          overlay.hidden = true
          tab.classList.remove('active')
          tab.setAttribute('aria-pressed', 'false')
          hideTheirs()
          markView(null)
        }
        workbenchOn = on
      }

      const close = () => {
        overlay.hidden = true
        tab.classList.remove('active')
        tab.setAttribute('aria-pressed', 'false')
        // Hand the selection back to whichever view was up before opening.
        markView(previousView)
        const theirs = document.querySelector('.dsh-synapse-overlay')
        if (theirs !== null) theirs.hidden = previousView !== 'map'
      }
      const open = () => {
        previousView = activeView()
        // Coming from the workbench: put the conversation back underneath first,
        // so closing this overlay does not reveal the workbench behind it.
        if (activePanel() === WORKBENCH_PANEL) {
          selectPanel(null)
          previousView = 'dialog'
        }
        // The other plugin's overlay would sit under ours; hide it so the user
        // sees one page instead of two stacked ones.
        hideTheirs()
        markView(null)
        markWorkbench(false)
        overlay.hidden = false
        tab.classList.add('active')
        tab.setAttribute('aria-pressed', 'true')
        publishCatalog()
        // The iframe is pre-warmed while hidden, so it may hold a state read
        // before this open: ask it to re-read the map every time it is shown.
        send('synapse-context:refresh')
      }

      const openWorkbench = () => {
        if (!overlay.hidden) {
          overlay.hidden = true
          tab.classList.remove('active')
          tab.setAttribute('aria-pressed', 'false')
        }
        markView(null)
        hideTheirs()
        if (!selectPanel(WORKBENCH_PANEL)) {
          markWorkbench(false)
          // Diagnostic: name the main panels this page actually has. A page that
          // still runs an older client graph lists none of the workbench's keys.
          let keys = ''
          try {
            const slots = ctx.get('slots')
            const registered = slots?.entries?.('main') ?? []
            keys = registered.map(entry => entry?.options?.key).filter(Boolean).join(' / ')
          } catch { keys = '' }
          say(`创作工作台没有加载：DSH 里没有注册 wtt-creation-workbench 面板${keys === '' ? '' : `（本页现有面板：${keys}）`}`)
          return
        }
        // The panel may already be the active one (no store change), so mark it
        // here as well; the subscription covers the other direction.
        markWorkbench(true)
        workbenchOn = true
      }

      // Sit right after dsh-synapse's tabs when its pill is mounted; when the
      // plugin is not installed, fall back to a pill of our own. The other pill
      // mounts asynchronously, so a fallback pill is temporary: once the real one
      // appears the button moves into it and the fallback is removed.
      let standalone = null
      const place = () => {
        const pill = document.querySelector('.dsh-synapse-switch')
        if (pill !== null) {
          // Order matters: 上下文地图 then 创作地图, right after dsh-synapse's own
          // tabs. append() on an already-parented node moves it, so this stays
          // idempotent across re-places.
          if (tab.parentElement !== pill) pill.append(tab)
          pill.append(workbenchTab)
          if (standalone !== null) { standalone.remove(); standalone = null }
          return true
        }
        if (standalone === null) {
          standalone = document.createElement('div')
          standalone.className = 'dsh-synapse-context-pill'
          standalone.style.cssText = 'position:fixed;z-index:200;top:calc(var(--dsh-frame-chrome-top,var(--dsh-frame-top-clearance,0px)) + 12px);right:16px;display:flex;border:1px solid #d1d5db;border-radius:999px;background:rgba(255,255,255,.96);padding:3px;box-shadow:0 2px 8px rgba(17,24,39,.1)'
          standalone.append(tab, workbenchTab)
          host.append(standalone)
        }
        return false
      }
      place()
      const placeInterval = window.setInterval(() => {
        if (place()) window.clearInterval(placeInterval)
      }, 250)

      const onMessage = event => {
        if (event.origin !== window.location.origin) return
        if (event.data?.source !== 'dsh-synapse-context') return
        if (event.data.type === 'synapse-context:request-catalog') return publishCatalog()
        if (event.data.type === 'synapse-context:close') return close()
      }
      const onKeyDown = event => { if (event.key === 'Escape' && !overlay.hidden) close() }
      const handBack = event => {
        const target = event.target instanceof Element ? event.target : null
        if (target === null) return
        if (target.closest('.dsh-synapse-switch button[data-view]') !== null) {
          // 对话 / 会话地图 win over the workbench panel: leave it so the pill
          // never shows two selected tabs.
          if (activePanel() === WORKBENCH_PANEL) {
            selectPanel(null)
            markWorkbench(false)
            workbenchOn = false
          }
          close()
        }
      }

      tab.addEventListener('click', open)
      workbenchTab.addEventListener('click', openWorkbench)
      frame.addEventListener('load', publishCatalog)
      window.addEventListener('message', onMessage)
      window.addEventListener('keydown', onKeyDown)
      document.addEventListener('click', handBack, true)
      const panelInfo = layout()?.panelInfo ?? null
      const unsubscribe = typeof panelInfo?.subscribe === 'function' ? panelInfo.subscribe(() => syncWorkbench()) : null
      syncWorkbench()

      // Diagnostics: reproduce the panel's render once, so its error lands in the
      // hooked console. Skipped when the workbench panel is already the active one.
      // Diagnostics: reproduce the panel's render once, so its error lands in the
      // hooked console and the title. Skipped when the workbench panel is active.
      ctx.effect(() => () => {
        window.clearInterval(placeInterval)
        window.clearTimeout(noticeTimer)
        tab.removeEventListener('click', open)
        workbenchTab.removeEventListener('click', openWorkbench)
        frame.removeEventListener('load', publishCatalog)
        window.removeEventListener('message', onMessage)
        window.removeEventListener('keydown', onKeyDown)
        document.removeEventListener('click', handBack, true)
        unsubscribe?.()
        standalone?.remove()
        workbenchTab.remove()
        host.remove()
        style.remove()
      }, 'synapse-context: overlay')
    }
    return module.exports
  },
})
