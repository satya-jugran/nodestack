// Overview & Logs Views
    function renderHomeView() {
      const main = document.getElementById('page-view-home') || document.getElementById('main-body');
      const collections = state.collections || [];
      const curDbProvider = (typeof databaseState !== 'undefined' && databaseState.status?.provider ? databaseState.status.provider : 'sqlite').toLowerCase();
      const initialSubText = curDbProvider === 'postgres' ? 'PostgreSQL schema' : (curDbProvider === 'mssql' ? 'SQL Server schema' : 'data.db + WAL journal');
      const collectionsCount = collections.length;

      // Webhooks initial count
      const webhooksInitial = (typeof webhooksState !== 'undefined' && webhooksState.stats?.totalWebhooks !== undefined)
        ? webhooksState.stats.totalWebhooks
        : (typeof webhooksState !== 'undefined' && Array.isArray(webhooksState.webhooks))
          ? webhooksState.webhooks.length
          : '--';

      // Plugins initial count
      const pluginsInitial = (state.pluginNavItems && Array.isArray(state.pluginNavItems))
        ? state.pluginNavItems.length
        : '--';

      // Functions initial count
      const functionsInitial = (typeof functionsState !== 'undefined' && functionsState.stats?.totalFunctions !== undefined)
        ? functionsState.stats.totalFunctions
        : (typeof functionsState !== 'undefined' && Array.isArray(functionsState.functions))
          ? functionsState.functions.length
          : '--';

      // Flows initial count
      const flowsInitial = (typeof flowsState !== 'undefined' && Array.isArray(flowsState.flows))
        ? flowsState.flows.length
        : '--';

      // Queues initial count
      const queuesInitial = (typeof queuesState !== 'undefined' && queuesState.stats?.totalQueues !== undefined)
        ? queuesState.stats.totalQueues
        : (typeof queuesState !== 'undefined' && Array.isArray(queuesState.queues))
          ? queuesState.queues.filter(q => !q.isSystem).length
          : '--';

      // Schedules initial count
      const schedulesInitial = (typeof cronState !== 'undefined' && cronState.stats?.totalSchedules !== undefined)
        ? cronState.stats.totalSchedules
        : (typeof cronState !== 'undefined' && Array.isArray(cronState.schedules))
          ? cronState.schedules.length
          : '--';
      const schedulesActiveInitial = (typeof cronState !== 'undefined' && cronState.stats?.activeSchedules !== undefined)
        ? cronState.stats.activeSchedules
        : (typeof cronState !== 'undefined' && Array.isArray(cronState.schedules))
          ? cronState.schedules.filter(s => s.enabled).length
          : 0;
      const schedulesRunsInitial = (typeof cronState !== 'undefined' && cronState.stats?.totalRuns !== undefined)
        ? cronState.stats.totalRuns
        : 0;
      const schedulesSubInitial = schedulesInitial !== '--'
        ? `${schedulesActiveInitial} active${schedulesRunsInitial > 0 ? ` • ${schedulesRunsInitial} runs` : ' • 0 runs'}`
        : 'Cron & interval triggers';

      // API Keys initial count
      const apiKeysInitial = (typeof apiKeysState !== 'undefined' && Array.isArray(apiKeysState.keys))
        ? apiKeysState.keys.length
        : '--';
      const apiKeysActiveInitial = (typeof apiKeysState !== 'undefined' && Array.isArray(apiKeysState.keys))
        ? apiKeysState.keys.filter(k => k.status === 'active').length
        : 0;
      const apiKeysReqsInitial = (typeof apiKeysState !== 'undefined' && Array.isArray(apiKeysState.keys))
        ? apiKeysState.keys.reduce((sum, k) => sum + Number(k.totalRequests || 0), 0)
        : 0;
      const apiKeysSubInitial = apiKeysInitial !== '--'
        ? `${apiKeysActiveInitial} active${apiKeysReqsInitial > 0 ? ` • ${apiKeysReqsInitial} reqs` : ' • 0 reqs'}`
        : 'Scoped access tokens';

      main.innerHTML = `
        <div style="width: 100%; display: flex; flex-direction: column; gap: 1.25rem;">
          
          <!-- Consolidated Header & Presentation Status Bar -->
          <div style="background: var(--bg-card); border: 1px solid var(--border-subtle); border-radius: 10px; padding: 0.85rem 1.25rem; display: flex; flex-direction: column; gap: 0.65rem;">
            <!-- Core Header Status Line -->
            <div style="display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 0.75rem;">
              <div style="display: flex; align-items: center; gap: 0.75rem;">
                <div style="width: 34px; height: 34px; border-radius: 8px; background: var(--bg-main); border: 1px solid rgba(59, 130, 246, 0.4); display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
                  <img src="/_/icon.svg" width="22" height="22" alt="NodeStack" style="display: block;" />
                </div>
                <div>
                  <div style="display: flex; align-items: center; gap: 8px;">
                    <span style="font-weight: 800; font-size: 15px; color: var(--text-heading); letter-spacing: -0.02em;">NodeStack Core</span>
                    <span class="version-tag version-tag-accent">v2.10.1</span>
                    <span class="badge badge-get" style="font-size: 10.5px; display: inline-flex; align-items: center; gap: 5px;">
                      <span class="live-dot" style="width: 6px; height: 6px;"></span>
                      <span>Server Online</span>
                    </span>
                    <button type="button" class="badge badge-primary" id="home-status-db-label" onclick="selectNav('database')" style="font-size: 10.5px; display: inline-flex; align-items: center; gap: 4px; cursor: pointer; border: none;" title="Configure & Switch Database Engine">
                      <span>🗄️</span>
                      <span>DB: ${(typeof databaseState !== "undefined" && databaseState.status?.provider) ? (databaseState.status.provider === "postgres" ? "PostgreSQL" : databaseState.status.provider === "mssql" ? "SQL Server" : "SQLite") : "SQLite"}</span>
                    </button>
                  </div>
                  <div style="font-size: 11.5px; color: var(--text-muted); margin-top: 1px;">
                    TypeScript-Native Backend • Multi-App Multi-Tenancy • Realtime SSE • Extensible Plugins
                  </div>
                </div>
              </div>
            </div>

            <!-- Demo State Notification Bar (populated dynamically by demo.js) -->
            <div id="demo-state-home-card" style="border-top: 1px solid var(--border-subtle); padding-top: 0.55rem;">
              <!-- Populated dynamically by demo.js -->
            </div>
          </div>

          <!-- Zone 1 (Vitals Strip): High-Density 11-KPI Row + Integrated Telemetry Bar -->
          <div style="background: var(--bg-card); border: 1px solid var(--border-subtle); border-radius: 10px; overflow: hidden;">
            <!-- Top: 11 Horizontal KPI Metrics (Responsive auto-fitting row) -->
            <div class="home-kpi-grid" style="display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 170px), 1fr)); gap: 0.75rem; padding: 0.85rem 1.15rem;">
              <!-- KPI 1: Collections -->
              <div style="background: var(--bg-input); border: 1px solid var(--border-subtle); border-radius: 8px; padding: 0.75rem 1rem; cursor: pointer; transition: border-color 0.15s ease;" onclick="selectNav('collections')" title="Click to view all collections directory">
                <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 0.35rem;">
                  <div style="display: flex; align-items: center; gap: 6px;">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent-primary);"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>
                    <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-muted); letter-spacing: 0.05em;">Collections</span>
                  </div>
                  <span style="font-size: 11px; color: var(--accent-primary); font-weight: 600;">View ➔</span>
                </div>
                <div style="font-size: 22px; font-weight: 800; color: var(--text-heading);" id="home-stat-collections">${collectionsCount}</div>
                <div style="font-size: 11px; color: var(--text-muted); margin-top: 2px;">Registered tables</div>
              </div>

              <!-- KPI 2: Active Records -->
              <div style="background: var(--bg-input); border: 1px solid var(--border-subtle); border-radius: 8px; padding: 0.75rem 1rem;">
                <div style="display: flex; align-items: center; gap: 6px; margin-bottom: 0.35rem;">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent-primary);"><ellipse cx="12" cy="5" rx="9" ry="3"></ellipse><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"></path><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"></path></svg>
                  <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-muted); letter-spacing: 0.05em;">Total Records</span>
                </div>
                <div style="font-size: 22px; font-weight: 800; color: var(--text-heading);" id="home-stat-records">--</div>
                <div style="font-size: 11px; color: var(--text-muted); margin-top: 2px;">Active database rows</div>
              </div>

              <!-- KPI 3: Storage Size -->
              <div style="background: var(--bg-input); border: 1px solid var(--border-subtle); border-radius: 8px; padding: 0.75rem 1rem;">
                <div style="display: flex; align-items: center; gap: 6px; margin-bottom: 0.35rem;">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent-primary);"><line x1="22" y1="12" x2="2" y2="12"></line><path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"></path><line x1="6" y1="16" x2="6.01" y2="16"></line><line x1="10" y1="16" x2="10.01" y2="16"></line></svg>
                  <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-muted); letter-spacing: 0.05em;" id="home-stat-size-label">Storage Size</span>
                </div>
                <div style="font-size: 22px; font-weight: 800; color: var(--text-heading);" id="home-stat-size">--</div>
                <div style="font-size: 11px; color: var(--text-muted); margin-top: 2px;" id="home-stat-size-sub">${initialSubText}</div>
              </div>

              <!-- KPI 4: Realtime Streams -->
              <div style="background: var(--bg-input); border: 1px solid var(--border-subtle); border-radius: 8px; padding: 0.75rem 1rem;">
                <div style="display: flex; align-items: center; gap: 6px; margin-bottom: 0.35rem;">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent-primary);"><path d="M4.93 4.93a10 10 0 0 0 0 14.14M8.46 8.46a5 5 0 0 0 0 7.08M12 12h.01"/></svg>
                  <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-muted); letter-spacing: 0.05em;">Realtime Streams</span>
                </div>
                <div style="font-size: 22px; font-weight: 800; color: var(--text-heading);" id="home-stat-realtime">--</div>
                <div style="font-size: 11px; color: var(--text-muted); margin-top: 2px;">Connected SSE clients</div>
              </div>

              <!-- KPI 5: Webhooks -->
              <div style="background: var(--bg-input); border: 1px solid var(--border-subtle); border-radius: 8px; padding: 0.75rem 1rem; cursor: pointer; transition: border-color 0.15s ease;" onclick="selectNav('webhooks')" title="Click to view webhooks and delivery logs">
                <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 0.35rem;">
                  <div style="display: flex; align-items: center; gap: 6px;">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent-primary);"><path d="M18 16.98h-5.99c-1.1 0-1.95.94-2.48 1.9A4 4 0 0 1 2 17c0-2.21 1.79-4 4-4h5.99c1.1 0 1.95-.94 2.48-1.9A4 4 0 0 1 22 13c0 2.21-1.79 4-4 4z"/><circle cx="6" cy="17" r="1"/><circle cx="18" cy="13" r="1"/></svg>
                    <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-muted); letter-spacing: 0.05em;">Webhooks</span>
                  </div>
                  <span style="font-size: 11px; color: var(--accent-primary); font-weight: 600;">View ➔</span>
                </div>
                <div style="font-size: 22px; font-weight: 800; color: var(--text-heading);" id="home-stat-webhooks">${webhooksInitial}</div>
                <div style="font-size: 11px; color: var(--text-muted); margin-top: 2px;" id="home-stat-webhooks-sub">Endpoints & deliveries</div>
              </div>

              <!-- KPI 6: Plugins -->
              <div style="background: var(--bg-input); border: 1px solid var(--border-subtle); border-radius: 8px; padding: 0.75rem 1rem; cursor: pointer; transition: border-color 0.15s ease;" onclick="selectNav('plugins')" title="Click to browse plugins and extensions">
                <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 0.35rem;">
                  <div style="display: flex; align-items: center; gap: 6px;">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent-primary);"><rect x="3" y="3" width="7" height="7"></rect><rect x="14" y="3" width="7" height="7"></rect><rect x="14" y="14" width="7" height="7"></rect><rect x="3" y="14" width="7" height="7"></rect></svg>
                    <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-muted); letter-spacing: 0.05em;">Plugins</span>
                  </div>
                  <span style="font-size: 11px; color: var(--accent-primary); font-weight: 600;">View ➔</span>
                </div>
                <div style="font-size: 22px; font-weight: 800; color: var(--text-heading);" id="home-stat-plugins">${pluginsInitial}</div>
                <div style="font-size: 11px; color: var(--text-muted); margin-top: 2px;" id="home-stat-plugins-sub">Active extensions</div>
              </div>

              <!-- KPI 7: Functions -->
              <div style="background: var(--bg-input); border: 1px solid var(--border-subtle); border-radius: 8px; padding: 0.75rem 1rem; cursor: pointer; transition: border-color 0.15s ease;" onclick="selectNav('functions')" title="Click to view serverless functions and execution logs">
                <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 0.35rem;">
                  <div style="display: flex; align-items: center; gap: 6px;">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent-primary);"><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline></svg>
                    <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-muted); letter-spacing: 0.05em;">Functions</span>
                  </div>
                  <span style="font-size: 11px; color: var(--accent-primary); font-weight: 600;">View ➔</span>
                </div>
                <div style="font-size: 22px; font-weight: 800; color: var(--text-heading);" id="home-stat-functions">${functionsInitial}</div>
                <div style="font-size: 11px; color: var(--text-muted); margin-top: 2px;" id="home-stat-functions-sub">Serverless lambda logic</div>
              </div>

              <!-- KPI 8: Flows -->
              <div style="background: var(--bg-input); border: 1px solid var(--border-subtle); border-radius: 8px; padding: 0.75rem 1rem; cursor: pointer; transition: border-color 0.15s ease;" onclick="selectNav('flows')" title="Click to view visual function flows and state machines">
                <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 0.35rem;">
                  <div style="display: flex; align-items: center; gap: 6px;">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent-primary);"><circle cx="12" cy="5" r="3"></circle><line x1="12" y1="8" x2="12" y2="12"></line><circle cx="6" cy="19" r="3"></circle><circle cx="18" cy="19" r="3"></circle><path d="M12 12h-6v4"></path><path d="M12 12h6v4"></path></svg>
                    <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-muted); letter-spacing: 0.05em;">Flows</span>
                  </div>
                  <span style="font-size: 11px; color: var(--accent-primary); font-weight: 600;">View ➔</span>
                </div>
                <div style="font-size: 22px; font-weight: 800; color: var(--text-heading);" id="home-stat-flows">${flowsInitial}</div>
                <div style="font-size: 11px; color: var(--text-muted); margin-top: 2px;" id="home-stat-flows-sub">Visual pipelines</div>
              </div>

              <!-- KPI 9: Queues -->
              <div style="background: var(--bg-input); border: 1px solid var(--border-subtle); border-radius: 8px; padding: 0.75rem 1rem; cursor: pointer; transition: border-color 0.15s ease;" onclick="selectNav('queues')" title="Click to manage message queues and background workers">
                <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 0.35rem;">
                  <div style="display: flex; align-items: center; gap: 6px;">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent-primary);"><line x1="8" y1="6" x2="21" y2="6"></line><line x1="8" y1="12" x2="21" y2="12"></line><line x1="8" y1="18" x2="21" y2="18"></line><line x1="3" y1="6" x2="3.01" y2="6"></line><line x1="3" y1="12" x2="3.01" y2="12"></line><line x1="3" y1="18" x2="3.01" y2="18"></line></svg>
                    <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-muted); letter-spacing: 0.05em;">Queues</span>
                  </div>
                  <span style="font-size: 11px; color: var(--accent-primary); font-weight: 600;">View ➔</span>
                </div>
                <div style="font-size: 22px; font-weight: 800; color: var(--text-heading);" id="home-stat-queues">${queuesInitial}</div>
                <div style="font-size: 11px; color: var(--text-muted); margin-top: 2px;" id="home-stat-queues-sub">Async messages & workers</div>
              </div>

              <!-- KPI 10: Schedules -->
              <div style="background: var(--bg-input); border: 1px solid var(--border-subtle); border-radius: 8px; padding: 0.75rem 1rem; cursor: pointer; transition: border-color 0.15s ease;" onclick="selectNav('schedules')" title="Click to view and manage scheduled triggers">
                <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 0.35rem;">
                  <div style="display: flex; align-items: center; gap: 6px;">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent-primary);"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>
                    <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-muted); letter-spacing: 0.05em;">Schedules</span>
                  </div>
                  <span style="font-size: 11px; color: var(--accent-primary); font-weight: 600;">View ➔</span>
                </div>
                <div style="font-size: 22px; font-weight: 800; color: var(--text-heading);" id="home-stat-schedules">${schedulesInitial}</div>
                <div style="font-size: 11px; color: var(--text-muted); margin-top: 2px;" id="home-stat-schedules-sub">${schedulesSubInitial}</div>
              </div>

              <!-- KPI 11: API Keys -->
              <div style="background: var(--bg-input); border: 1px solid var(--border-subtle); border-radius: 8px; padding: 0.75rem 1rem; cursor: pointer; transition: border-color 0.15s ease;" onclick="selectNav('api-keys')" title="Click to manage API keys and access tokens">
                <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 0.35rem;">
                  <div style="display: flex; align-items: center; gap: 6px;">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent-primary);"><path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/></svg>
                    <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-muted); letter-spacing: 0.05em;">API Keys</span>
                  </div>
                  <span style="font-size: 11px; color: var(--accent-primary); font-weight: 600;">View ➔</span>
                </div>
                <div style="font-size: 22px; font-weight: 800; color: var(--text-heading);" id="home-stat-api-keys">${apiKeysInitial}</div>
                <div style="font-size: 11px; color: var(--text-muted); margin-top: 2px;" id="home-stat-api-keys-sub">${apiKeysSubInitial}</div>
              </div>
            </div>

            <!-- Bottom: Integrated 24h Telemetry Strip -->
            <div style="background: var(--bg-hover-subtle); border-top: 1px solid var(--border-subtle); padding: 0.65rem 1.15rem; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 0.75rem;">
              <div style="display: flex; align-items: center; gap: 1.5rem; flex-wrap: wrap;">
                <div style="display: flex; align-items: center; gap: 6px;">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent-primary);"><line x1="18" y1="20" x2="18" y2="10"></line><line x1="12" y1="20" x2="12" y2="4"></line><line x1="6" y1="20" x2="6" y2="14"></line></svg>
                  <span style="font-size: 11px; font-weight: 700; color: var(--text-heading); text-transform: uppercase; letter-spacing: 0.04em;">24h Telemetry</span>
                  <span class="badge badge-status-200" style="font-size: 9.5px; padding: 1px 5px;">Live</span>
                </div>
                <div style="display: flex; align-items: center; gap: 1.5rem; flex-wrap: wrap; font-size: 12px; color: var(--text-muted);">
                  <span>Requests: <strong id="home-snap-requests" style="color: var(--text-heading); font-family: var(--font-mono); font-weight: 700;">--</strong></span>
                  <span>Latency: <strong id="home-snap-latency" style="color: var(--text-heading); font-family: var(--font-mono); font-weight: 700;">--</strong></span>
                  <span>Error Rate: <strong id="home-snap-errors" style="color: var(--text-heading); font-family: var(--font-mono); font-weight: 700;">--</strong></span>
                  <span>Peak: <strong id="home-snap-peak" style="color: var(--text-heading); font-family: var(--font-mono); font-weight: 700;">--</strong></span>
                </div>
              </div>
              <button class="btn btn-secondary btn-sm" onclick="selectNav('logs')" style="padding: 2px 8px; font-size: 11px; display: inline-flex; align-items: center; gap: 4px;" title="Open in-depth observability metrics">
                <span>Full Metrics</span><span>➔</span>
              </button>
            </div>
          </div>

          <!-- Zone 2 (Accelerators & Tools): Starter Templates & Developer Tools -->
          <div class="home-tools-grid" style="display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr)); gap: 1rem;">
            <!-- Left: Starter Accelerators & Schema Recipes -->
            <div style="background: var(--bg-card); border: 1px solid var(--border-subtle); border-radius: 10px; padding: 1.1rem 1.25rem; display: flex; flex-direction: column; justify-content: space-between; gap: 0.85rem;">
              <div>
                <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 0.35rem;">
                  <div style="display: flex; align-items: center; gap: 7px;">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent-primary);"><path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/></svg>
                    <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-muted); letter-spacing: 0.05em;">Starter Accelerators</span>
                  </div>
                  <button class="btn btn-secondary btn-sm" onclick="openTemplatesModal()" style="font-size: 11px; padding: 2px 8px;" title="Browse all template recipes">
                    All Recipes ➔
                  </button>
                </div>
                <h4 style="font-size: 14px; font-weight: 700; color: var(--text-heading); margin: 0 0 0.2rem;">Schema Creation & Recipes</h4>
                <p style="font-size: 12px; color: var(--text-muted); line-height: 1.4; margin: 0;">
                  Design a new table schema from scratch, launch pre-seeded templates, or auto-infer structures from JSON.
                </p>
              </div>

              <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 130px), 1fr)); gap: 0.6rem;">
                <button class="btn btn-primary btn-sm" onclick="openNewCollectionModal()" style="font-size: 12px; padding: 7px 12px; display: flex; align-items: center; justify-content: center; gap: 6px;" title="Create new blank collection">
                  <span>+</span><span>New Collection</span>
                </button>
                <button class="btn btn-secondary btn-sm" onclick="openApplyTemplateConfirmModal('ecommerce')" style="font-size: 12px; padding: 7px 12px; display: flex; align-items: center; justify-content: center; gap: 6px;" title="Preview & install E-Commerce recipe">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--text-muted);"><circle cx="8" cy="21" r="1"/><circle cx="19" cy="21" r="1"/><path d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12"/></svg><span>E-Commerce</span>
                </button>
                <button class="btn btn-secondary btn-sm" onclick="openApplyTemplateConfirmModal('blog')" style="font-size: 12px; padding: 7px 12px; display: flex; align-items: center; justify-content: center; gap: 6px;" title="Preview & install Blog recipe">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--text-muted);"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg><span>Blog / CMS</span>
                </button>
                <button class="btn btn-secondary btn-sm" onclick="openApplyTemplateConfirmModal('crm')" style="font-size: 12px; padding: 7px 12px; display: flex; align-items: center; justify-content: center; gap: 6px;" title="Preview & install CRM recipe">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--text-muted);"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg><span>SaaS / CRM</span>
                </button>
                <button class="btn btn-secondary btn-sm" onclick="openImportJsonModal()" style="font-size: 12px; padding: 7px 12px; display: flex; align-items: center; justify-content: center; gap: 6px;" title="Paste JSON → Auto-infer schema">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--text-muted);"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg><span>Import JSON</span>
                </button>
              </div>
            </div>

            <!-- Right: Developer Quick Tools (TypeGen & Base Endpoints) -->
            <div style="background: var(--bg-card); border: 1px solid var(--border-subtle); border-radius: 10px; padding: 1.1rem 1.25rem; display: flex; flex-direction: column; justify-content: space-between; gap: 0.85rem;">
              <div>
                <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 0.35rem;">
                  <div style="display: flex; align-items: center; gap: 7px;">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent-primary);"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>
                    <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-muted); letter-spacing: 0.05em;">Developer Quick Tools</span>
                  </div>
                  <span class="badge badge-get" style="font-size: 10px;">SDK & API</span>
                </div>
                <h4 style="font-size: 14px; font-weight: 700; color: var(--text-heading); margin: 0 0 0.2rem;">TypeGen & API Endpoints</h4>
                <p style="font-size: 12px; color: var(--text-muted); line-height: 1.4; margin: 0;">
                  End-to-end type generation and connection URLs for client applications.
                </p>
              </div>

              <div style="display: flex; flex-direction: column; gap: 0.6rem;">
                <!-- Tool Row 1: TypeGen -->
                <div style="background: var(--bg-input); border: 1px solid var(--border-subtle); border-radius: 6px; padding: 0.65rem 0.9rem; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 0.5rem;">
                  <div style="display: flex; align-items: center; gap: 8px;">
                    <span style="font-size: 12.5px; font-weight: 700; color: var(--text-heading);">TypeScript TypeGen</span>
                    <span class="badge badge-get" style="font-size: 10px; padding: 1px 6px;">types.d.ts</span>
                  </div>
                  <div style="display: flex; align-items: center; gap: 6px;">
                    <button class="btn btn-secondary btn-sm" style="padding: 3px 9px; font-size: 11.5px;" onclick="window.open('/_/types.d.ts', '_blank')" title="View types.d.ts">View types.d.ts</button>
                    <button class="btn btn-primary btn-sm" style="padding: 3px 9px; font-size: 11.5px;" onclick="copyToClipboard('npx nodestack typegen > nodestack-types.ts', this)" title="Copy CLI command">Copy CLI</button>
                  </div>
                </div>

                <!-- Tool Row 2: API Endpoints -->
                <div style="background: var(--bg-input); border: 1px solid var(--border-subtle); border-radius: 6px; padding: 0.65rem 0.9rem; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 0.5rem;">
                  <div style="display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1;">
                    <span style="font-size: 12.5px; font-weight: 700; color: var(--text-heading); white-space: nowrap;">API Base</span>
                    <span class="badge badge-post" style="font-size: 10px; padding: 1px 6px; white-space: nowrap;">REST + SSE</span>
                    <code class="code-badge" title="${window.location.origin}/api">${window.location.origin}/api</code>
                  </div>
                  <div style="display: flex; align-items: center; gap: 6px; flex-shrink: 0;">
                    <button class="btn btn-secondary btn-sm" style="padding: 3px 9px; font-size: 11.5px;" onclick="copyToClipboard('${window.location.origin}/api', this)" title="Copy REST API URL">Copy API</button>
                    <button class="btn btn-secondary btn-sm" style="padding: 3px 9px; font-size: 11.5px;" onclick="copyToClipboard('${window.location.origin}/api/realtime', this)" title="Copy SSE Realtime URL">Copy SSE</button>
                  </div>
                </div>
              </div>
            </div>
          </div>

        </div>
      `;

      if (typeof fetchDemoStatus === 'function') {
        fetchDemoStatus();
      }

      // Asynchronously enrich dashboard overview with live metrics and counts
      api('/api/metrics').then((metrics) => {
        if (!metrics) return;

        // Top KPI row
        const recEl = document.getElementById('home-stat-records');
        if (recEl && metrics.database?.totalRecords !== undefined) {
          recEl.textContent = metrics.database.totalRecords.toLocaleString();
        }

        const sizeEl = document.getElementById('home-stat-size');
        if (sizeEl && metrics.database?.sizeFormatted) {
          sizeEl.textContent = metrics.database.sizeFormatted;
        }

        const sizeLabelEl = document.getElementById('home-stat-size-label');
        const sizeSubEl = document.getElementById('home-stat-size-sub');
        if (sizeSubEl && metrics.database?.provider) {
          if (metrics.database.provider === 'postgres') {
            if (sizeLabelEl) sizeLabelEl.textContent = 'Schema Storage Size';
            const schema = metrics.database.schemaName || (typeof state !== 'undefined' && state.activeApp?.slug ? `app_${state.activeApp.slug}` : 'public');
            const totalText = metrics.database.totalDatabaseSizeFormatted ? ` • DB: ${metrics.database.totalDatabaseSizeFormatted}` : '';
            sizeSubEl.textContent = `Schema: ${schema}${totalText}`;
            sizeSubEl.title = `Application-isolated storage in PostgreSQL schema '${schema}'${totalText}`;
          } else if (metrics.database.provider === 'mssql') {
            if (sizeLabelEl) sizeLabelEl.textContent = 'Schema Storage Size';
            const schema = metrics.database.schemaName || (typeof state !== 'undefined' && state.activeApp?.slug ? `app_${state.activeApp.slug}` : 'dbo');
            const totalText = metrics.database.totalDatabaseSizeFormatted ? ` • DB: ${metrics.database.totalDatabaseSizeFormatted}` : '';
            sizeSubEl.textContent = `Schema: [${schema}]${totalText}`;
            sizeSubEl.title = `Application-isolated storage in SQL Server schema '[${schema}]'${totalText}`;
          } else {
            if (sizeLabelEl) sizeLabelEl.textContent = 'Storage Size';
            sizeSubEl.textContent = 'data.db + WAL journal';
            sizeSubEl.title = 'Local SQLite database file and write-ahead log';
          }
        }

        const rtEl = document.getElementById('home-stat-realtime');
        if (rtEl && metrics.realtime?.connectedClients !== undefined) {
          const count = metrics.realtime.connectedClients;
          const effectiveCount = (count === 0 && state.realtimeEventSource && state.realtimeEventSource.readyState === 1) ? 1 : count;
          rtEl.textContent = effectiveCount.toString();
        }

        // System & Traffic Snapshot
        const reqEl = document.getElementById('home-snap-requests');
        if (reqEl && metrics.traffic24h?.totalRequests !== undefined) {
          reqEl.textContent = metrics.traffic24h.totalRequests.toLocaleString();
        }

        const latEl = document.getElementById('home-snap-latency');
        if (latEl && metrics.traffic24h?.avgDuration !== undefined) {
          latEl.textContent = `${metrics.traffic24h.avgDuration.toFixed(1)} ms`;
        }

        const errEl = document.getElementById('home-snap-errors');
        if (errEl && metrics.traffic24h?.overallErrorRate !== undefined) {
          const errRate = metrics.traffic24h.overallErrorRate;
          errEl.textContent = `${errRate.toFixed(1)} %`;
          errEl.style.color = errRate > 5 ? '#f87171' : 'var(--text-heading)';
        }

        const peakEl = document.getElementById('home-snap-peak');
        if (peakEl && metrics.traffic24h?.peakHourRequests !== undefined) {
          peakEl.textContent = `${metrics.traffic24h.peakHourRequests} req/h`;
        }
      }).catch(() => {});

      // Asynchronously load webhook vitals
      api('/api/webhooks/stats').then((stats) => {
        if (!stats) return;
        const whEl = document.getElementById('home-stat-webhooks');
        const whSubEl = document.getElementById('home-stat-webhooks-sub');
        if (whEl) {
          whEl.textContent = (stats.totalWebhooks !== undefined ? stats.totalWebhooks : 0).toString();
        }
        if (whSubEl) {
          const active = stats.activeWebhooks || 0;
          const deliveries = stats.totalDeliveries || 0;
          whSubEl.textContent = `${active} active${deliveries > 0 ? ` • ${deliveries} delivered` : ' • 0 delivered'}`;
        }
      }).catch(() => {});

      // Asynchronously load plugin vitals
      api('/api/plugins').then((pluginData) => {
        if (!pluginData) return;
        const plugEl = document.getElementById('home-stat-plugins');
        const plugSubEl = document.getElementById('home-stat-plugins-sub');
        const navItems = pluginData.navItems || [];
        const catalog = pluginData.catalog || [];
        if (plugEl) {
          plugEl.textContent = (navItems.length || 0).toString();
        }
        if (plugSubEl) {
          plugSubEl.textContent = `${navItems.length} active / ${catalog.length || 5} available`;
        }
      }).catch(() => {});

      // Asynchronously load function vitals
      const fnSlug = typeof getActiveAppSlug === 'function' ? getActiveAppSlug() : 'default';
      const fnEndpoint = fnSlug && fnSlug !== 'default' ? `/api/apps/${fnSlug}/functions/stats` : '/api/functions/stats';
      api(fnEndpoint).then((stats) => {
        if (!stats) return;
        if (typeof functionsState !== 'undefined') {
          functionsState.stats = stats;
        }
        const fnEl = document.getElementById('home-stat-functions');
        const fnSubEl = document.getElementById('home-stat-functions-sub');
        if (fnEl) {
          fnEl.textContent = (stats.totalFunctions !== undefined ? stats.totalFunctions : (stats.activeFunctions || 0)).toString();
        }
        if (fnSubEl) {
          const active = stats.activeFunctions || 0;
          const execs = stats.totalExecutions || 0;
          fnSubEl.textContent = `${active} active${execs > 0 ? ` • ${execs} runs` : ' • 0 runs'}`;
        }
      }).catch(() => {});

      // Asynchronously load flow vitals
      const flowSlug = typeof getActiveAppSlug === 'function' ? getActiveAppSlug() : 'default';
      const flowEndpoint = flowSlug && flowSlug !== 'default' ? `/api/apps/${flowSlug}/flows` : '/api/flows';
      api(flowEndpoint).then(async (flowsData) => {
        if (!flowsData) return;
        const flows = Array.isArray(flowsData) ? flowsData : (flowsData?.data || []);
        if (typeof flowsState !== 'undefined') {
          flowsState.flows = flows;
        }
        const flowEl = document.getElementById('home-stat-flows');
        const flowSubEl = document.getElementById('home-stat-flows-sub');
        if (flowEl) {
          flowEl.textContent = flows.length.toString();
        }
        if (flowSubEl) {
          const active = flows.filter(f => f.enabled !== false).length;
          try {
            const execEndpoint = flowSlug && flowSlug !== 'default' ? `/api/apps/${flowSlug}/flows/executions?perPage=1` : '/api/flows/executions?perPage=1';
            const execData = await api(execEndpoint);
            const runs = execData?.totalItems !== undefined ? execData.totalItems : (Array.isArray(execData) ? execData.length : 0);
            flowSubEl.textContent = `${active} active${runs > 0 ? ` • ${runs} runs` : ' • 0 runs'}`;
          } catch {
            flowSubEl.textContent = `${active} active • visual pipelines`;
          }
        }
      }).catch(() => {});

      // Asynchronously load queue vitals
      const qSlug = typeof getActiveAppSlug === 'function' ? getActiveAppSlug() : 'default';
      const qEndpoint = qSlug && qSlug !== 'default' ? `/api/apps/${qSlug}/queues/stats` : '/api/queues/stats';
      api(qEndpoint).then((stats) => {
        if (!stats) return;
        if (typeof queuesState !== 'undefined') {
          queuesState.stats = stats;
        }
        const qEl = document.getElementById('home-stat-queues');
        const qSubEl = document.getElementById('home-stat-queues-sub');
        const total = stats.totalQueues !== undefined ? stats.totalQueues : 0;
        if (qEl) {
          qEl.textContent = total.toString();
        }
        if (qSubEl) {
          const queued = stats.queued || 0;
          const comp = stats.completed || 0;
          qSubEl.textContent = `${queued} queued • ${comp} completed`;
        }
      }).catch(() => {});

      // Asynchronously load schedules vitals
      const cronSlug = typeof getActiveAppSlug === 'function' ? getActiveAppSlug() : 'default';
      const cronEndpoint = cronSlug && cronSlug !== 'default' ? `/api/apps/${cronSlug}/cron/stats` : '/api/cron/stats';
      api(cronEndpoint).then((stats) => {
        if (!stats) return;
        if (typeof cronState !== 'undefined') {
          cronState.stats = stats;
        }
        const schedEl = document.getElementById('home-stat-schedules');
        const schedSubEl = document.getElementById('home-stat-schedules-sub');
        if (schedEl) {
          schedEl.textContent = (stats.totalSchedules !== undefined ? stats.totalSchedules : 0).toString();
        }
        if (schedSubEl) {
          const active = stats.activeSchedules || 0;
          const runs = stats.totalRuns || 0;
          schedSubEl.textContent = `${active} active${runs > 0 ? ` • ${runs} runs` : ' • 0 runs'}`;
        }
      }).catch(() => {});

      // Asynchronously load API keys vitals
      const apiKeySlug = typeof getActiveAppSlug === 'function' ? getActiveAppSlug() : 'default';
      const apiKeyEndpoint = apiKeySlug && apiKeySlug !== 'default' ? `/api/apps/${apiKeySlug}/api-keys` : '/api/api-keys';
      api(apiKeyEndpoint).then((keysData) => {
        if (!keysData) return;
        const keys = Array.isArray(keysData) ? keysData : (keysData?.items || keysData?.data || []);
        if (typeof apiKeysState !== 'undefined') {
          apiKeysState.keys = keys;
          if (typeof updateSidebarApiKeysBadge === 'function') {
            updateSidebarApiKeysBadge(keys);
          }
        }
        const keyEl = document.getElementById('home-stat-api-keys');
        const keySubEl = document.getElementById('home-stat-api-keys-sub');
        if (keyEl) {
          keyEl.textContent = keys.length.toString();
        }
        if (keySubEl) {
          const active = keys.filter(k => k.status === 'active').length;
          const totalReqs = keys.reduce((sum, k) => sum + Number(k.totalRequests || 0), 0);
          keySubEl.textContent = `${active} active${totalReqs > 0 ? ` • ${totalReqs} reqs` : ' • 0 reqs'}`;
        }
      }).catch(() => {});
    }

    let auditState = {
      subTab: 'metrics', // 'metrics' | 'traffic' | 'audit'
      collection: '',
      action: 'all',
      search: '',
      page: 1,
      perPage: 25,
      totalItems: 0,
      totalPages: 1,
    };
    if (typeof window !== 'undefined') {
      window.auditState = auditState;
    }

    function loadLogsSubTab() {
      if (typeof auditState !== 'undefined' && auditState.subTab === 'audit') {
        if (typeof loadAuditLogs === 'function') return loadAuditLogs();
      } else if (typeof auditState !== 'undefined' && auditState.subTab === 'traffic') {
        if (typeof loadLogs === 'function') return loadLogs();
      } else {
        if (typeof loadAnalytics === 'function') return loadAnalytics();
      }
    }
    if (typeof window !== 'undefined') {
      window.loadLogsSubTab = loadLogsSubTab;
      window.switchLogsSubTab = switchLogsSubTab;
    }

    function switchLogsSubTab(subTab, pushState = true) {
      if (subTab !== 'traffic' && typeof stopLiveTail === 'function') {
        stopLiveTail();
      }
      if (subTab !== 'metrics' && typeof stopAnalyticsAutoRefresh === 'function') {
        stopAnalyticsAutoRefresh();
      }
      auditState.subTab = subTab;
      if (pushState && typeof updateUrl === 'function') {
        const path = (subTab === 'audit') ? '/_/logs/audit' : (subTab === 'traffic' ? '/_/logs' : '/_/logs/metrics');
        updateUrl(path);
      }
      if (typeof updateBreadcrumbs === 'function') {
        updateBreadcrumbs();
      }
      renderLogsView();
      loadLogsSubTab();
      if (subTab === 'metrics' && typeof analyticsState !== 'undefined' && analyticsState.autoRefreshEnabled && typeof startAnalyticsAutoRefresh === 'function') {
        startAnalyticsAutoRefresh();
      }
    }

    function renderLogsView() {
      const main = document.getElementById('page-view-logs') || document.getElementById('main-body');
      const subTab = auditState.subTab || 'metrics';
      const isMetrics = subTab === 'metrics';
      const isTraffic = subTab === 'traffic';
      const isAudit = subTab === 'audit';

      // Keep main header clean; actions live inside the Observability page
      const viewActions = document.getElementById('view-actions');
      if (viewActions) {
        viewActions.innerHTML = '';
      }

      const autoEnabled = typeof analyticsState !== 'undefined' ? Boolean(analyticsState.autoRefreshEnabled) : true;
      const pageActionsHtml = isMetrics
        ? `
            <button id="analytics-autorefresh-btn" class="btn btn-secondary btn-sm" onclick="toggleAnalyticsAutoRefresh()">
              <span id="autorefresh-indicator" style="display:inline-block; width:8px; height:8px; border-radius:50%; background:${autoEnabled ? '#10b981' : '#6b7280'}; margin-right:6px;"></span>
              <span id="autorefresh-label">${autoEnabled ? 'Auto-Refresh: 10s' : 'Auto-Refresh: Paused'}</span>
            </button>
            <button class="btn btn-secondary btn-sm" onclick="loadAnalytics()" title="Refresh metrics">Refresh</button>
          `
        : isAudit
          ? `
              <button class="btn btn-secondary btn-sm" onclick="loadAuditLogs()">Refresh Audit</button>
              <button class="btn btn-danger btn-sm" onclick="handlePruneAuditLogs()">Prune &gt; 90 Days</button>
            `
          : `
              <button class="btn btn-secondary btn-sm" onclick="openLogRetentionModal()">Retention &amp; Health</button>
              <button class="btn btn-secondary btn-sm" onclick="loadLogs()">Refresh</button>
              <button class="btn btn-danger btn-sm" onclick="clearLogs()">Clear Logs</button>
            `;

      main.innerHTML = `
        <div class="audit-subtabs-bar" style="flex-wrap:wrap; justify-content:space-between;">
          <div style="display:flex; align-items:center; gap:8px;">
            <button class="audit-subtab-btn ${isMetrics ? 'active' : ''}" onclick="switchLogsSubTab('metrics')">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>
              <span>Metrics</span>
            </button>
            <button class="audit-subtab-btn ${isTraffic ? 'active' : ''}" onclick="switchLogsSubTab('traffic')">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>
              <span>Logs</span>
            </button>
            <button class="audit-subtab-btn ${isAudit ? 'active' : ''}" onclick="switchLogsSubTab('audit')">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
              <span>Audit Trail</span>
            </button>
          </div>
          <div id="observability-page-actions" style="display:flex; align-items:center; gap:8px; margin-left:auto; flex-wrap:wrap;">
            ${pageActionsHtml}
          </div>
        </div>

        <div id="logs-content-area">
          ${isMetrics ? renderMetricsContentShell() : (isAudit ? renderAuditLogsContentShell() : renderTrafficLogsContentShell())}
        </div>
      `;
    }

    function renderMetricsContentShell() {
      if (typeof renderMetricsContentHtml === 'function') {
        return renderMetricsContentHtml();
      }
      return '<div style="padding:2rem; text-align:center; color:var(--text-muted);">Loading metrics...</div>';
    }

    function renderTrafficLogsContentShell() {
      if (typeof renderLogsExplorerShell === 'function') {
        return renderLogsExplorerShell();
      }
      return `
        <div class="table-container">
          <table>
            <thead>
              <tr>
                <th>Status</th>
                <th>Method</th>
                <th>URL</th>
                <th>Duration</th>
                <th>Time</th>
                <th>Client IP</th>
              </tr>
            </thead>
            <tbody id="logs-body">
              <tr><td colspan="6" style="text-align:center;padding:2rem;">Loading logs...</td></tr>
            </tbody>
          </table>
        </div>
      `;
    }

    function renderAuditLogsContentShell() {
      const collections = state.collections || [];

      return `
        <div class="audit-filter-bar" aria-label="Data Audit Trail">
          <div style="display:flex; align-items:center; gap:8px;">
            <label style="font-size:12px; font-weight:600; color:var(--text-muted);">Collection:</label>
            <select class="form-input" style="padding:4px 8px; font-size:12px; width:auto;" id="audit-filter-col" onchange="handleAuditFilterChange()">
              <option value="" ${auditState.collection === '' ? 'selected' : ''}>All Collections</option>
              ${collections.map(c => `<option value="${escapeHtml(c.name)}" ${auditState.collection === c.name ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('')}
            </select>
          </div>

          <div style="display:flex; align-items:center; gap:8px;">
            <label style="font-size:12px; font-weight:600; color:var(--text-muted);">Action:</label>
            <select class="form-input" style="padding:4px 8px; font-size:12px; width:auto;" id="audit-filter-action" onchange="handleAuditFilterChange()">
              <option value="all" ${auditState.action === 'all' ? 'selected' : ''}>All Actions</option>
              <option value="create" ${auditState.action === 'create' ? 'selected' : ''}>CREATE</option>
              <option value="update" ${auditState.action === 'update' ? 'selected' : ''}>UPDATE</option>
              <option value="delete" ${auditState.action === 'delete' ? 'selected' : ''}>DELETE</option>
            </select>
          </div>

          <div style="display:flex; align-items:center; gap:8px; margin-left:auto;">
            <input type="text" class="form-input" id="audit-filter-search" style="padding:4px 10px; font-size:12px; min-width:220px;" placeholder="Search records, actors..." value="${escapeHtml(auditState.search)}" onkeydown="if(event.key==='Enter')handleAuditFilterChange()">
            <button class="btn btn-secondary btn-sm" onclick="handleAuditFilterChange()">Filter</button>
          </div>
        </div>

        <div class="table-container">
          <table>
            <thead>
              <tr>
                <th style="width:140px;">Time</th>
                <th style="width:90px;">Action</th>
                <th style="width:130px;">Collection</th>
                <th style="width:140px;">Record ID</th>
                <th style="width:180px;">Actor</th>
                <th>Changes (Diff)</th>
              </tr>
            </thead>
            <tbody id="audit-logs-body">
              <tr><td colspan="6" style="text-align:center;padding:2rem;">Loading audit trail...</td></tr>
            </tbody>
          </table>
        </div>

        <div class="pagination-footer" id="audit-pagination-footer" style="display:none; margin-top:1rem; align-items:center; justify-content:space-between;">
          <div style="font-size:12px; color:var(--text-muted);" id="audit-page-info"></div>
          <div style="display:flex; align-items:center; gap:8px;">
            <button class="btn btn-secondary btn-sm" id="btn-audit-prev" onclick="changeAuditPage(-1)">Previous</button>
            <button class="btn btn-secondary btn-sm" id="btn-audit-next" onclick="changeAuditPage(1)">Next</button>
          </div>
        </div>
      `;
    }

    function handleAuditFilterChange() {
      const colEl = document.getElementById('audit-filter-col');
      const actionEl = document.getElementById('audit-filter-action');
      const searchEl = document.getElementById('audit-filter-search');

      if (colEl) auditState.collection = colEl.value;
      if (actionEl) auditState.action = actionEl.value;
      if (searchEl) auditState.search = searchEl.value;
      auditState.page = 1;

      loadAuditLogs();
    }

    function changeAuditPage(delta) {
      const newPage = auditState.page + delta;
      if (newPage >= 1 && newPage <= auditState.totalPages) {
        auditState.page = newPage;
        loadAuditLogs();
      }
    }

    async function loadAuditLogs() {
      const tb = document.getElementById('audit-logs-body');
      if (!tb) return;

      try {
        const queryParams = new URLSearchParams();
        queryParams.set('page', String(auditState.page));
        queryParams.set('perPage', String(auditState.perPage));
        if (auditState.collection) queryParams.set('collection', auditState.collection);
        if (auditState.action && auditState.action !== 'all') queryParams.set('action', auditState.action);
        if (auditState.search) queryParams.set('search', auditState.search);

        const res = await api('/api/audit-logs?' + queryParams.toString());
        auditState.totalItems = res.totalItems;
        auditState.totalPages = Math.max(1, res.totalPages);

        const paginationFooter = document.getElementById('audit-pagination-footer');
        const pageInfo = document.getElementById('audit-page-info');
        const btnPrev = document.getElementById('btn-audit-prev');
        const btnNext = document.getElementById('btn-audit-next');

        if (paginationFooter && pageInfo) {
          paginationFooter.style.display = 'flex';
          pageInfo.textContent = `Showing page ${res.page} of ${auditState.totalPages} (${res.totalItems} total change${res.totalItems === 1 ? '' : 's'})`;
          if (btnPrev) btnPrev.disabled = res.page <= 1;
          if (btnNext) btnNext.disabled = res.page >= auditState.totalPages;
        }

        if (!res.items || res.items.length === 0) {
          tb.innerHTML = '<tr><td colspan="6" style="text-align:center;padding:2.5rem;color:var(--text-muted);">No audit logs found matching your filters.</td></tr>';
          return;
        }

        tb.innerHTML = res.items.map(log => {
          const action = (log.action || '').toLowerCase();
          const actionClass = action === 'create' ? 'badge-get' : action === 'delete' ? 'badge-delete' : 'badge-post';
          const actorText = log.authEmail || (log.authId ? 'User: ' + log.authId : 'System / Public');
          const safeRecId = escapeHtml(log.recordId);
          const safeCol = escapeHtml(log.collection);
          const changedKeys = log.changedFields || Object.keys(log.diff || {});

          const diffSummary = changedKeys.length === 0
            ? '<span style="color:var(--text-muted); font-size:11px;">No field changes</span>'
            : changedKeys.map(k => {
                const fieldDiff = log.diff?.[k];
                const oldVal = fieldDiff?.old;
                const newVal = fieldDiff?.new;
                return `
                  <span style="display:inline-flex; align-items:center; gap:4px; margin:2px 4px; font-size:11px; background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.06); padding:2px 6px; border-radius:4px;">
                    <strong style="color:var(--text-heading);">${escapeHtml(k)}:</strong>
                    <span class="audit-diff-val-old">${formatAuditValue(oldVal)}</span>
                    <span class="audit-diff-arrow">➔</span>
                    <span class="audit-diff-val-new">${formatAuditValue(newVal)}</span>
                  </span>
                `;
              }).join('');

          return `
            <tr>
              <td style="color:var(--text-muted);font-size:12px;white-space:nowrap;" title="${escapeHtml(log.created)}">
                ${new Date(log.created).toLocaleString()}
              </td>
              <td><span class="badge ${actionClass}" style="text-transform:uppercase; font-size:10px;">${escapeHtml(log.action)}</span></td>
              <td><span class="badge badge-post">${safeCol}</span></td>
              <td><span class="id-pill" title="${safeRecId}">${safeRecId}</span></td>
              <td>
                <div style="display:flex; align-items:center; gap:5px; flex-wrap:wrap;">
                  <span style="color: var(--accent-primary); font-size:12px; font-weight:600;" title="${escapeHtml(log.authCollection || '')}">
                    ${escapeHtml(actorText)}
                  </span>
                  ${log.authProvider === 'external_oidc' ? '<span class="badge app-switcher-oidc-badge is-oidc">OIDC</span>' : ''}
                </div>
                ${log.actorId ? `<div style="font-size:10.5px; color:var(--text-muted); margin-top:2px;">via actor: <span style="font-family:var(--font-mono);">${escapeHtml(log.actorId)}</span></div>` : ''}
              </td>
              <td style="font-size:12px;">
                <div style="display:flex; flex-wrap:wrap; max-width:480px;">
                  ${diffSummary}
                </div>
              </td>
            </tr>
          `;
        }).join('');
      } catch (err) {
        tb.innerHTML = `<tr><td colspan="6" style="text-align:center;padding:2rem;color:var(--accent-danger);">Failed to load audit logs: ${escapeHtml(err.message)}</td></tr>`;
      }
    }

    async function handlePruneAuditLogs() {
      const confirmed = typeof showConfirmDialog === 'function'
        ? await showConfirmDialog({
            title: 'Prune Audit Logs',
            message: 'Prune audit logs older than 90 days? Historical records older than 90 days will be removed.',
            warning: 'This action cannot be undone. Historical audit trail records older than 90 days will be permanently deleted.',
            warningType: 'warning',
            confirmText: 'Prune Logs',
            cancelText: 'Cancel',
            variant: 'warning',
            icon: '⚠️',
          })
        : confirm('Prune audit logs older than 90 days? Historical records older than 90 days will be removed.');
      if (!confirmed) return;
      try {
        const res = await api('/api/audit-logs/prune', {
          method: 'POST',
          body: JSON.stringify({ olderThanDays: 90 })
        });
        toast(`Pruned ${res.deletedCount || 0} old audit records`, 'success');
        loadAuditLogs();
      } catch (err) {
        toast(err.message, 'error');
      }
    }



