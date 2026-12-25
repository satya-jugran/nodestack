// Schema & Fields Management
    const FIELD_TYPE_ICONS = {
      text: '🔤',
      number: '🔢',
      bool: '☑️',
      email: '📧',
      url: '🌐',
      date: '📅',
      select: '📋',
      json: '📦',
      file: '📎',
      relation: '🔗',
    };

    const FIELD_TYPES = ['text', 'number', 'bool', 'email', 'url', 'date', 'select', 'json', 'file', 'relation'];

    let draggedFieldIdx = null;

    function handleFieldDragStart(event, idx) {
      draggedFieldIdx = idx;
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', String(idx));
      }
    }

    function handleFieldDragOver(event) {
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'move';
      }
    }

    function handleFieldDragEnd(event) {
      draggedFieldIdx = null;
    }

    function handleFieldDrop(event, targetIdx) {
      event.preventDefault();
      const rawData = event.dataTransfer?.getData ? event.dataTransfer.getData('text/plain') : null;
      const parsedDataIdx = rawData ? parseInt(rawData, 10) : NaN;
      const sourceIdx = draggedFieldIdx !== null ? draggedFieldIdx : parsedDataIdx;
      draggedFieldIdx = null;
      if (!isNaN(sourceIdx) && sourceIdx !== targetIdx) {
        moveField(sourceIdx, targetIdx);
      }
    }

    function isSystemSchemaLocked() {
      return Boolean(state.activeCollection && state.activeCollection.system);
    }

    function moveField(fromIdx, toIdx) {
      if (isSystemSchemaLocked()) return;
      const schema = state.activeCollection?.schema;
      if (!schema || fromIdx < 0 || fromIdx >= schema.length || toIdx < 0 || toIdx >= schema.length || fromIdx === toIdx) return;
      const [moved] = schema.splice(fromIdx, 1);
      schema.splice(toIdx, 0, moved);
      renderFieldRows(schema);
      renderAccessRulesSection(state.activeCollection);
    }

    function moveFieldUp(idx) {
      moveField(idx, idx - 1);
    }

    function moveFieldDown(idx) {
      moveField(idx, idx + 1);
    }

    function updateFieldOption(idx, prop, val) {
      if (isSystemSchemaLocked()) return;
      const f = state.activeCollection?.schema?.[idx];
      if (!f) return;
      f.options = f.options || {};
      f.options[prop] = val;
    }

    function updateFieldSelectValues(idx, val) {
      if (isSystemSchemaLocked()) return;
      const f = state.activeCollection?.schema?.[idx];
      if (!f) return;
      f.options = f.options || {};
      f.options.values = val.split(',').map(s => s.trim()).filter(Boolean);
    }

    function renderSchemaView() {
      if (typeof showPageView === 'function') {
        showPageView('collections');
      }
      const col = state.activeCollection;

      // Initialize rules state for this collection
      state.activeRules = {};
      for (const rk of RULE_KEYS) {
        state.activeRules[rk.key] = initRuleState(col[rk.prop]);
      }

      const topActions = document.getElementById('view-actions');
      if (topActions) topActions.innerHTML = '';
      const actions = document.getElementById('collection-actions');
      if (actions) actions.innerHTML = '';

      const isProd = typeof isActiveAppProduction === 'function' && isActiveAppProduction();
      const isSystem = Boolean(col.system);
      const nameLocked = Boolean(isSystem || isProd);

      const main = document.getElementById('collections-detail-pane') || document.getElementById('main-body');
      main.innerHTML = `
        <div class="collection-view-header" style="display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 0.75rem; margin-bottom: 1.25rem; padding-bottom: 0.75rem; border-bottom: 1px solid var(--border-subtle);">
          <div>
            <h2 style="font-size: 16px; font-weight: 800; color: var(--text-heading); margin: 0; display: flex; align-items: center; gap: 8px;">
              <span>${escapeHtml(col.displayName || col.name)} Schema &amp; Rules</span>
              <span class="badge ${col.type === 'view' ? 'badge-warning' : 'badge-get'}" style="font-size: 10px; font-weight: 700;">${col.type.toUpperCase()}</span>
              ${isSystem ? `<span class="badge" style="font-size: 10px; background: rgba(148, 163, 184, 0.2); color: var(--text-muted);">SYSTEM</span>` : ''}
            </h2>
            <p style="font-size: 12px; color: var(--text-muted); margin: 3px 0 0 0;">
              ${isSystem ? 'System-managed table schema (read-only). Columns are owned by NodeStack or its plugin.' : 'Define database columns, field types, validations, and API access rules.'}
            </p>
          </div>
          <div style="display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap;">
            ${!isSystem ? `
              <button class="btn btn-danger btn-sm" onclick="openDeleteCollectionModal('${escapeHtml(col.name)}')" title="Permanently delete this collection">
                Delete Collection
              </button>
              <button class="btn btn-primary btn-sm" onclick="saveSchemaChanges()">Save Schema</button>
            ` : `
              <span class="badge badge-secondary" id="schema-readonly-badge" style="font-size: 11px; padding: 4px 10px; display: inline-flex; align-items: center; gap: 5px;">
                <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>
                <span>Read-Only System Schema</span>
              </span>
            `}
          </div>
        </div>

        <div style="max-width: 860px; display:flex; flex-direction:column; gap: 1.5rem;">
          ${isSystem ? `
            <div class="system-schema-readonly-banner" id="system-schema-readonly-banner" role="note" style="display:flex; align-items:flex-start; gap:10px; padding:0.75rem 1rem; border-radius:8px; border:1px solid var(--border-subtle); background:var(--bg-card-hover); font-size:12px; color:var(--text-muted); line-height:1.45;">
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0; margin-top:1px; color:var(--accent-primary);"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>
              <div>
                <strong style="color:var(--text-heading);">System-managed schema (read-only).</strong>
                Columns, field types, and collection metadata for <code style="font-family:var(--font-mono);">${escapeHtml(col.name)}</code> are managed automatically by NodeStack and cannot be modified or deleted.
              </div>
            </div>
          ` : ''}

          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 1rem;">
            <div class="form-group" style="margin-bottom: 0;">
              <label class="form-label" for="schema-col-display-name">Display Name</label>
              <input type="text" class="form-input" id="schema-col-display-name" value="${escapeHtml(col.displayName || col.name)}" placeholder="e.g. Customer Orders" ${isSystem ? 'disabled' : ''}>
            </div>
            <div class="form-group" style="margin-bottom: 0;">
              <label class="form-label" for="schema-col-name">Collection Name <span style="font-weight: 400; color: var(--text-muted);">${isSystem ? '(Locked — System Table)' : (isProd ? '(Locked in Production)' : '(URL &amp; scope key)')}</span></label>
              <input type="text" class="form-input" id="schema-col-name" value="${escapeHtml(col.name)}" style="font-family: var(--font-mono);" ${nameLocked ? 'disabled' : ''} title="${isSystem ? 'System collection names cannot be changed.' : (isProd ? 'Locked in Production mode. Switch to Development to rename.' : '')}">
            </div>
          </div>

          ${col.type === 'view' ? `
            <div style="border:1px solid var(--border-subtle); border-radius:8px; padding:1.25rem; background:var(--bg-card);">
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.75rem; gap:0.5rem; flex-wrap:wrap;">
                <h3 style="font-size:14px; font-weight:700; margin:0;">SQL View Query (Read-Only)</h3>
                <div style="display:flex; align-items:center; gap:0.5rem;">
                  <span class="badge badge-warning" style="font-size:10px;">AUTO-INFERS SCHEMA</span>
                  <button type="button" class="btn btn-secondary btn-sm" onclick="openViewDesigner({ existingCol: state.activeCollection })">Open in View Designer</button>
                </div>
              </div>
              <textarea class="form-textarea" id="schema-view-query" rows="6" style="font-family: var(--font-mono); font-size: 12px; width:100%;">${escapeHtml((col.options?.viewQueries && col.options.viewQueries[(typeof databaseState !== 'undefined' && databaseState?.status?.provider ? databaseState.status.provider.toLowerCase() : 'sqlite')]) || '')}</textarea>
              <p style="font-size:11px; color:var(--text-muted); margin:6px 0 0 0;">
                Saving updates the SQL <code>VIEW</code> for the active dialect and re-infers output columns automatically.
              </p>
            </div>
          ` : ''}

          <div style="border:1px solid var(--border-subtle); border-radius:8px; padding:1.25rem; background:var(--bg-card);">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:1rem; gap:0.5rem; flex-wrap:wrap;">
              <h3 style="font-size:14px; font-weight:700;">${col.type === 'view' ? 'Inferred View Columns' : 'Fields Schema'}</h3>
              ${col.type !== 'view' && !isSystem ? `
              <div style="display:flex; align-items:center; gap:0.5rem;">
                <button type="button" class="btn btn-secondary btn-sm" onclick="addFieldToSchema()">+ Add Field</button>
              </div>
              ` : (isSystem ? `<span class="badge badge-secondary" style="font-size: 10px;">LOCKED</span>` : '')}
            </div>
            <div id="schema-fields-container" style="display:flex; flex-direction:column; gap:0.75rem;">
              <!-- Field rows -->
            </div>
          </div>

          <div id="access-rules-container-wrapper">
            <!-- Access Rules Section -->
          </div>

          ${!isSystem ? `
            <div style="border:1px solid rgba(239, 68, 68, 0.35); border-radius:8px; padding:1.25rem; background:rgba(239, 68, 68, 0.05); display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:1rem;">
              <div>
                <h4 style="color:#ef4444; font-size:14px; font-weight:700; margin-bottom:0.25rem;">⚠️ Danger Zone</h4>
                <p style="font-size:12px; color:var(--text-muted); margin:0;">
                  Permanently delete collection <strong>${col.name}</strong>, drop the SQLite table, and delete all records and stored files.
                </p>
              </div>
              <button class="btn btn-danger btn-sm" onclick="openDeleteCollectionModal('${col.name}')">Delete Collection</button>
            </div>
          ` : ''}
        </div>
      `;

      renderFieldRows(col.schema);
      renderAccessRulesSection(col);
    }

    function renderFieldRows(fields) {
      const container = document.getElementById('schema-fields-container');
      if (!container) return;

      const collections = state.collections || [];
      const isReadOnly = isSystemSchemaLocked();
      const disabledAttr = isReadOnly ? 'disabled' : '';

      container.innerHTML = fields.map((f, idx) => {
        const isRelation = f.type === 'relation';
        const isSelect = f.type === 'select';
        const icon = FIELD_TYPE_ICONS[f.type] || '🏷️';

        // Target collection configuration for relation type
        let relationConfigHtml = '';
        if (isRelation) {
          const selectedTarget = f.options?.collectionId || '';
          const nonUsersCols = collections.filter(c => c && c.name !== '_users');
          const isUsersSelected = selectedTarget === '_users' || selectedTarget === 'c_users_system';

          relationConfigHtml = `
            <div class="field-target-config field-relation-config" style="display:flex; align-items:center; gap:0.35rem; font-size:12px; color:var(--text-muted); flex:2; min-width:180px;">
              <span style="white-space:nowrap; font-weight:500;">Relates to:</span>
              <select class="form-select field-relation-select" style="flex:1; min-width:110px; font-size:12px;" ${disabledAttr} onchange="updateFieldOption(${idx}, 'collectionId', this.value)">
                <option value="_users" ${isUsersSelected ? 'selected' : ''}>Users (_users)</option>
                ${nonUsersCols.map(c => `
                  <option value="${escapeHtml(c.id)}" ${selectedTarget === c.id || selectedTarget === c.name ? 'selected' : ''}>${escapeHtml(c.name)}</option>
                `).join('')}
              </select>
            </div>
          `;
        }

        // Allowed options configuration for select type
        let selectConfigHtml = '';
        if (isSelect) {
          const allowedVals = Array.isArray(f.options?.values) ? f.options.values.join(', ') : (f.options?.values || '');
          const defaultVal = f.defaultValue !== undefined && f.defaultValue !== null ? String(f.defaultValue) : '';
          selectConfigHtml = `
            <div class="field-target-config field-select-config" style="display:flex; align-items:center; gap:0.45rem; font-size:12px; color:var(--text-muted); flex:2.4; min-width:220px; flex-wrap:wrap;">
              <span style="white-space:nowrap; font-weight:500;">Options:</span>
              <input type="text" class="form-input field-select-values-input" style="flex:1.5; min-width:110px; font-size:12px;" value="${escapeHtml(allowedVals)}" placeholder="draft, published" ${disabledAttr} onchange="updateFieldSelectValues(${idx}, this.value)" title="Comma-separated allowed options">
              <span style="white-space:nowrap; font-weight:500;">Default:</span>
              <input type="text" class="form-input field-default-value-input" style="flex:0.8; min-width:70px; max-width:110px; font-size:12px;" value="${escapeHtml(defaultVal)}" placeholder="(none)" ${disabledAttr} onchange="updateField(${idx}, 'defaultValue', this.value !== '' ? this.value : undefined)" title="Default value when omitted on create">
            </div>
          `;
        }

        return `
          <div class="schema-field-row ${isReadOnly ? 'is-readonly' : ''}" style="display:flex; gap:0.6rem; align-items:center; background:var(--bg-input); padding:0.5rem 0.75rem; border-radius:6px; flex-wrap:wrap;" data-index="${idx}" ${isReadOnly ? 'draggable="false"' : `draggable="true" ondragstart="handleFieldDragStart(event, ${idx})" ondragover="handleFieldDragOver(event)" ondragend="handleFieldDragEnd(event)" ondrop="handleFieldDrop(event, ${idx})"`}>
            ${!isReadOnly ? `
            <div class="field-reorder-group" style="display:flex; align-items:center; gap:2px;">
              <span class="field-drag-handle" title="Drag to reorder" style="cursor:grab; user-select:none; color:var(--text-muted); font-size:14px; padding:0 2px;">⋮⋮</span>
              <div class="field-reorder-buttons" style="display:flex; flex-direction:column;">
                <button type="button" class="btn-field-reorder btn-field-up" onclick="moveFieldUp(${idx})" ${idx === 0 ? 'disabled' : ''} title="Move up" style="line-height:1; padding:0 2px; font-size:9px; background:none; border:none; color:var(--text-muted); cursor:${idx === 0 ? 'default' : 'pointer'}; opacity:${idx === 0 ? 0.35 : 1};">▲</button>
                <button type="button" class="btn-field-reorder btn-field-down" onclick="moveFieldDown(${idx})" ${idx === fields.length - 1 ? 'disabled' : ''} title="Move down" style="line-height:1; padding:0 2px; font-size:9px; background:none; border:none; color:var(--text-muted); cursor:${idx === fields.length - 1 ? 'default' : 'pointer'}; opacity:${idx === fields.length - 1 ? 0.35 : 1};">▼</button>
              </div>
            </div>
            ` : ''}

            <span class="badge field-type-badge" data-type="${f.type}" style="font-size:11px; padding:2px 6px; background:rgba(255,255,255,0.06); border:1px solid var(--border-subtle); display:inline-flex; align-items:center; gap:3px;">
              <span class="field-type-icon">${icon}</span>
            </span>

            <input type="text" class="form-input field-name-input" style="flex:2; min-width:110px;" value="${escapeHtml(f.name)}" placeholder="Field name" ${disabledAttr} oninput="state.activeCollection.schema[${idx}].name = this.value" onchange="updateField(${idx}, 'name', this.value)">

            <select class="form-select field-type-select" style="flex:1.5; min-width:130px;" ${disabledAttr} onchange="updateField(${idx}, 'type', this.value)">
              ${FIELD_TYPES.map(t => `
                <option value="${t}" ${f.type === t ? 'selected' : ''}>${FIELD_TYPE_ICONS[t] || '🏷️'} ${t}</option>
              `).join('')}
            </select>

            ${relationConfigHtml}
            ${selectConfigHtml}

            <label style="display:flex; align-items:center; gap:4px; font-size:12px; cursor:${isReadOnly ? 'default' : 'pointer'}; user-select:none; opacity:${isReadOnly ? 0.8 : 1};">
              <input type="checkbox" ${f.required ? 'checked' : ''} ${disabledAttr} onchange="updateField(${idx}, 'required', this.checked)"> Req
            </label>
            <label style="display:flex; align-items:center; gap:4px; font-size:12px; cursor:${isReadOnly ? 'default' : 'pointer'}; user-select:none; opacity:${isReadOnly ? 0.8 : 1};">
              <input type="checkbox" ${f.unique ? 'checked' : ''} ${disabledAttr} onchange="updateField(${idx}, 'unique', this.checked)"> Uniq
            </label>
            <label style="display:flex; align-items:center; gap:4px; font-size:12px; cursor:${isReadOnly ? 'default' : 'pointer'}; user-select:none; opacity:${isReadOnly ? 0.8 : 1};" title="Protected (Admin-Only Write): readable in responses, but non-admin users receive 403 when trying to set or change this field">
              <input type="checkbox" class="field-admin-only-cb" ${f.adminOnly ? 'checked' : ''} ${disabledAttr} onchange="updateField(${idx}, 'adminOnly', this.checked)"> 🔒 Protected
            </label>
            <label style="display:flex; align-items:center; gap:4px; font-size:12px; cursor:${isReadOnly ? 'default' : 'pointer'}; user-select:none; opacity:${isReadOnly ? 0.8 : 1};" title="Personally Identifiable Information (PII): redacted automatically during GDPR anonymization and backup scrubbing">
              <input type="checkbox" class="field-pii-cb" ${(f.isPII === true || (f.isPII === undefined && f.type === 'email')) ? 'checked' : ''} ${disabledAttr} onchange="updateField(${idx}, 'isPII', this.checked)"> 🛡️ PII
            </label>
            ${!isReadOnly ? `<button type="button" class="btn btn-danger btn-sm" onclick="removeField(${idx})" title="Remove field">✕</button>` : ''}
          </div>
        `;
      }).join('');
    }

    function addFieldToSchema() {
      if (isSystemSchemaLocked()) return;
      state.activeCollection.schema.push({
        id: `f_${Math.random().toString(36).substring(2, 8)}`,
        name: `field_${state.activeCollection.schema.length + 1}`,
        type: 'text',
        required: false,
        unique: false,
        adminOnly: false,
        isPII: false,
        options: {},
      });
      renderFieldRows(state.activeCollection.schema);
      renderAccessRulesSection(state.activeCollection);
    }

    function updateField(idx, prop, val) {
      if (isSystemSchemaLocked()) return;
      const f = state.activeCollection?.schema?.[idx];
      if (!f) return;
      f[prop] = val;

      if (prop === 'type') {
        f.options = f.options || {};
        if (val === 'relation') {
          if (!f.options.collectionId) {
            const otherCols = (state.collections || []).filter(c => c.id !== state.activeCollection?.id && c.name !== '_users');
            const targetCol = otherCols.length > 0 ? otherCols[0] : null;
            f.options.collectionId = targetCol ? targetCol.id : '_users';
          }
        } else if (val === 'select') {
          if (!f.options.values) {
            f.options.values = [];
          }
        }
        renderFieldRows(state.activeCollection.schema);
      }

      if (prop === 'name') {
        renderAccessRulesSection(state.activeCollection);
      }
    }

    function removeField(idx) {
      if (isSystemSchemaLocked()) return;
      state.activeCollection.schema.splice(idx, 1);
      renderFieldRows(state.activeCollection.schema);
      renderAccessRulesSection(state.activeCollection);
    }

    async function saveSchemaChanges(opts = {}) {
      const col = state.activeCollection;
      if (col && col.system) {
        if (typeof toast === 'function') {
          toast('System table schemas are read-only and cannot be modified.', 'warning');
        }
        return;
      }
      const force = Boolean(opts && typeof opts === 'object' && opts.force === true);
      const cascade = Boolean(opts && typeof opts === 'object' && opts.cascade === true);
      try {
        const rlsCheckbox = document.getElementById('schema-rls-enabled');
        const nameEl = document.getElementById('schema-col-name');
        const displayNameEl = document.getElementById('schema-col-display-name');
        const nextName = nameEl ? nameEl.value.trim() : col.name;
        const body = {
          ...(nextName && nextName !== col.name ? { name: nextName } : {}),
          ...(displayNameEl ? { displayName: displayNameEl.value.trim() || nextName || col.name } : {}),
          schema: col.schema,
          rlsEnabled: rlsCheckbox ? Boolean(rlsCheckbox.checked) : Boolean(col.rlsEnabled),
        };

        if (col.type === 'view') {
          const viewQueryEl = document.getElementById('schema-view-query');
          const activeDialect = (typeof databaseState !== 'undefined' && databaseState?.status?.provider)
            ? String(databaseState.status.provider).toLowerCase()
            : 'sqlite';
          const existingQueries = col.options?.viewQueries || {};
          body.options = {
            ...(col.options || {}),
            viewQueries: {
              ...existingQueries,
              ...(viewQueryEl ? { [activeDialect]: viewQueryEl.value.trim() } : {}),
            },
          };
        }

        const query = typeof buildForceCascadeQuery === 'function'
          ? buildForceCascadeQuery(force, cascade)
          : (force ? `?force=true${cascade ? '&cascade=true' : ''}` : '');

        const updated = await api(`/api/collections/${encodeURIComponent(col.name)}${query}`, {
          method: 'PATCH',
          body: JSON.stringify(body),
        });

        toast('Schema & API rules updated successfully!', 'success');
        await loadCollections();
        selectCollection(updated.name);
      } catch (e) {
        const errPayload = e && (e.details || e.data?.error?.details || e.data?.data);
        const conflict = e && e.status === 409 && errPayload && errPayload.code === 'VIEW_DEPENDENCY_CONFLICT'
          ? errPayload
          : null;
        if (conflict && !force && typeof openViewDependencyConfirmModal === 'function') {
          openViewDependencyConfirmModal(conflict, (nextOpts) => saveSchemaChanges(nextOpts));
          return;
        }
        toast(e.message, 'error');
      }
    }
