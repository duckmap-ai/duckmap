/**
 * DSH client half of the DuckMap MCP bundle.
 *
 * Watches the current DSH session's appended durable `tool/result` events for result
 * JSON annotated with `openedByHost: true` by the host bridge (`workspace-bridge.js`),
 * then opens the URL in DSH's built-in right-sidebar browser via
 * `ctx.sidebarRight.openTab('browser', { params: { url } })`.
 *
 * Never calls `window.open` and never launches a system browser. Results without
 * `openedByHost: true` (the default, when `openInBrowser` is omitted or false) cause
 * no action.
 */
window.__ModuleLoader__.load({
  id: '@local/duckmap-mcp-bundle',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports

    const RETRY_INTERVAL_MS = 120
    const ATTACH_RETRY_INTERVAL_MS = 150
    const ATTACH_MAX_ATTEMPTS = 20
    const PENDING_TTL_MS = 10000
    const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]']

    function serviceOf(ctx, serviceName) {
      if (!ctx) return undefined
      try {
        if (typeof ctx.get === 'function') {
          const viaGet = ctx.get(serviceName)
          if (viaGet !== undefined && viaGet !== null) return viaGet
        }
      } catch {
        // Service lookup failed; fall back to property access
      }
      try {
        return ctx[serviceName]
      } catch {
        return undefined
      }
    }

    function readSnapshot(observable) {
      try {
        if (!observable || typeof observable.getSnapshot !== 'function') return undefined
        return observable.getSnapshot()
      } catch {
        return undefined
      }
    }

    function readCurrentSessionId(ctx) {
      const uiSession = serviceOf(ctx, 'uiSession')
      const current = uiSession && uiSession.adapter ? uiSession.adapter.current : undefined
      const snapshot = readSnapshot(current)
      const key = snapshot ? snapshot.key : undefined
      return typeof key === 'string' && key ? key : undefined
    }

    function isLoopbackUrl(candidate) {
      let parsed
      try {
        parsed = new URL(candidate)
      } catch {
        return false
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
      return LOOPBACK_HOSTS.includes(parsed.hostname)
    }

    /** Pick the URL to open from a result JSON object; only `openedByHost: true` qualifies. */
    function resolveHostOpenUrl(json) {
      if (!json || typeof json !== 'object' || Array.isArray(json)) return undefined
      if (json.openedByHost !== true) return undefined
      let candidate
      if (typeof json.embeddedUrl === 'string' && json.embeddedUrl.trim()) {
        candidate = json.embeddedUrl.trim()
      } else if (typeof json.workbenchUrl === 'string' && json.workbenchUrl.trim()) {
        candidate = json.workbenchUrl.trim()
      }
      if (!candidate || !isLoopbackUrl(candidate)) return undefined
      return candidate
    }

    /** Extract the first annotated result JSON from a `tool/result` event's text content blocks. */
    function findHostOpenUrl(event) {
      try {
        const message = event && event.data ? event.data.message : undefined
        const content = message && Array.isArray(message.content) ? message.content : []
        for (const block of content) {
          if (!block || block.type !== 'text' || typeof block.text !== 'string') continue
          let json
          try {
            json = JSON.parse(block.text)
          } catch {
            continue
          }
          const url = resolveHostOpenUrl(json)
          if (url) return url
        }
      } catch {
        // Malformed event payload: ignore
      }
      return undefined
    }

    /**
     * Apply the host-browser-open watcher.
     * @param {any} ctx Cordis client plugin context.
     */
    function apply(ctx) {
      const setup = () => {
        let disposed = false
        let currentSessionId
        let attachedSessionId
        let attachedEventSource
        let releaseEvents
        let releaseCurrent
        let releaseMounted
        let attachRetryTimer
        let attachAttempts = 0
        let retryTimer
        let pending = []
        const lastSeqBySession = new Map()

        function stopAttachRetry() {
          if (attachRetryTimer !== undefined) {
            clearTimeout(attachRetryTimer)
            attachRetryTimer = undefined
          }
          attachAttempts = 0
        }

        function stopRetryTimer() {
          if (retryTimer !== undefined) {
            clearInterval(retryTimer)
            retryTimer = undefined
          }
        }

        function ensureRetryTimer() {
          if (disposed || retryTimer !== undefined) return
          retryTimer = setInterval(() => {
            try {
              flushPending()
            } catch {
              // Keep retrying until expiry or cleanup
            }
          }, RETRY_INTERVAL_MS)
        }

        function detachEvents() {
          if (releaseEvents) {
            try {
              releaseEvents()
            } catch {
              // Ignore teardown errors
            }
            releaseEvents = undefined
          }
          attachedEventSource = undefined
          attachedSessionId = undefined
        }

        /**
         * @returns {'opened' | 'wait' | 'retry' | 'drop'}
         */
        function tryOpen(sessionId, url) {
          if (disposed || sessionId === undefined || sessionId !== currentSessionId) return 'drop'
          const tabs = serviceOf(ctx, 'sidebarRightTabs')
          let hasBrowserTab = false
          try {
            hasBrowserTab = Boolean(tabs && typeof tabs.get === 'function' && tabs.get('browser'))
          } catch {
            hasBrowserTab = false
          }
          if (!hasBrowserTab) return 'drop'
          const sidebar = serviceOf(ctx, 'sidebarRight')
          if (!sidebar || typeof sidebar.openTab !== 'function') return 'drop'
          const mountedSource = sidebar.mounted
          let mounted
          try {
            mounted = readSnapshot(mountedSource)
          } catch {
            mounted = undefined
          }
          if (mounted !== undefined && mounted !== sessionId) return 'wait'
          try {
            const ret = sidebar.openTab('browser', { params: { url } })
            if (ret && typeof ret.then === 'function') {
              ret.then(undefined, () => {})
            }
            return 'opened'
          } catch {
            return 'retry'
          }
        }

        function enqueue(sessionId, url) {
          if (disposed) return
          const now = Date.now()
          pending = pending.filter((item) => item.expiresAt > now)
          if (pending.some((item) => item.sessionId === sessionId && item.url === url)) {
            ensureRetryTimer()
            return
          }
          pending.push({ sessionId, url, expiresAt: now + PENDING_TTL_MS })
          ensureRetryTimer()
        }

        function requestOpen(sessionId, url) {
          const outcome = tryOpen(sessionId, url)
          if (outcome === 'opened' || outcome === 'drop') return
          enqueue(sessionId, url)
        }

        function flushPending() {
          if (disposed) return
          const now = Date.now()
          const stillPending = []
          for (const item of pending) {
            if (!item || item.expiresAt <= now) continue
            if (item.sessionId !== currentSessionId) continue
            const outcome = tryOpen(item.sessionId, item.url)
            if (outcome === 'opened' || outcome === 'drop') continue
            stillPending.push(item)
          }
          pending = stillPending
          if (pending.length > 0) ensureRetryTimer()
          else stopRetryTimer()
        }

        function handleToolResultEvent(sessionId, event) {
          const seq = event ? event.seq : undefined
          const hasSeq = typeof seq === 'number' && Number.isFinite(seq)
          if (hasSeq) {
            const last = lastSeqBySession.get(sessionId)
            if (last !== undefined && seq <= last) return
            if (last === undefined || seq > last) lastSeqBySession.set(sessionId, seq)
          }
          const url = findHostOpenUrl(event)
          if (!url) return
          requestOpen(sessionId, url)
        }

        function handleEventSnapshot(sessionId, snapshot) {
          try {
            if (!snapshot || !snapshot.change || snapshot.change.kind !== 'append') return
            const entries = snapshot.change.entries
            if (!Array.isArray(entries)) return
            for (const entry of entries) {
              if (!entry || entry.type !== 'event') continue
              const event = entry.event
              if (!event || event.type !== 'tool/result') continue
              handleToolResultEvent(sessionId, event)
            }
          } catch {
            // Never break the host client from a malformed event
          }
        }

        function scheduleAttachRetry(sessionId) {
          if (disposed || attachRetryTimer !== undefined) return
          if (attachAttempts >= ATTACH_MAX_ATTEMPTS) return
          attachAttempts += 1
          attachRetryTimer = setTimeout(() => {
            attachRetryTimer = undefined
            if (disposed || currentSessionId !== sessionId) return
            attachEvents(sessionId)
          }, ATTACH_RETRY_INTERVAL_MS)
        }

        function attachEvents(sessionId) {
          if (disposed || sessionId === undefined) return
          if (attachedSessionId === sessionId && attachedEventSource) return
          detachEvents()
          const sessions = serviceOf(ctx, 'sessions')
          let eventSource
          try {
            const binding = sessions && typeof sessions.binding === 'function'
              ? sessions.binding(sessionId)
              : undefined
            eventSource = binding ? binding.eventSource : undefined
          } catch {
            eventSource = undefined
          }
          if (
            !eventSource
            || typeof eventSource.subscribe !== 'function'
            || typeof eventSource.getSnapshot !== 'function'
          ) {
            scheduleAttachRetry(sessionId)
            return
          }
          attachedSessionId = sessionId
          attachedEventSource = eventSource
          try {
            const release = eventSource.subscribe(() => {
              try {
                handleEventSnapshot(sessionId, eventSource.getSnapshot())
              } catch {
                // Ignore event processing errors
              }
            })
            releaseEvents = typeof release === 'function' ? release : undefined
            attachAttempts = 0
          } catch {
            detachEvents()
            scheduleAttachRetry(sessionId)
          }
        }

        function syncCurrent() {
          if (disposed) return
          const next = readCurrentSessionId(ctx)
          if (next === currentSessionId) return
          currentSessionId = next
          detachEvents()
          stopAttachRetry()
          if (next === undefined) {
            pending = []
            stopRetryTimer()
            return
          }
          // Drop pending opens observed for a session the user has already left.
          pending = pending.filter((item) => item.sessionId === next)
          if (pending.length === 0) stopRetryTimer()
          attachEvents(next)
          if (pending.length > 0) flushPending()
        }

        try {
          const uiSession = serviceOf(ctx, 'uiSession')
          const current = uiSession && uiSession.adapter ? uiSession.adapter.current : undefined
          if (current && typeof current.subscribe === 'function') {
            const release = current.subscribe(() => {
              try {
                syncCurrent()
              } catch {
                // Ignore session tracking errors
              }
            })
            releaseCurrent = typeof release === 'function' ? release : undefined
          }
        } catch {
          // Session tracking unavailable
        }

        try {
          const sidebar = serviceOf(ctx, 'sidebarRight')
          const mounted = sidebar ? sidebar.mounted : undefined
          if (mounted && typeof mounted.subscribe === 'function') {
            const release = mounted.subscribe(() => {
              try {
                flushPending()
              } catch {
                // Ignore flush errors
              }
            })
            releaseMounted = typeof release === 'function' ? release : undefined
          }
        } catch {
          // Mounted-session tracking unavailable
        }

        try {
          syncCurrent()
        } catch {
          // Ignore initial sync errors
        }

        return () => {
          disposed = true
          if (releaseCurrent) {
            try {
              releaseCurrent()
            } catch {
              // Ignore teardown errors
            }
            releaseCurrent = undefined
          }
          if (releaseMounted) {
            try {
              releaseMounted()
            } catch {
              // Ignore teardown errors
            }
            releaseMounted = undefined
          }
          detachEvents()
          stopAttachRetry()
          stopRetryTimer()
          pending = []
          lastSeqBySession.clear()
        }
      }

      if (ctx && typeof ctx.effect === 'function') {
        ctx.effect(setup, 'duckmap-mcp-bundle: sidebar browser auto-open')
        return
      }
      setup()
    }

    exports.name = 'duckmap-mcp-bundle-client'
    exports.inject = ['sessions', 'uiSession', 'sidebarRight', 'sidebarRightTabs']
    exports.apply = apply
    return module.exports
  },
  meta: () => ({}),
})
