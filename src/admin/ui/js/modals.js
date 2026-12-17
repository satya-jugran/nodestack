// Modals & Data Import Wizard
    function closeModal() {
      const modalRoot = document.getElementById('modal-root');
      if (modalRoot) {
        modalRoot.innerHTML = '';
      }
    }

    // ==========================================
    // Form & Modal Micro-Interactions Helpers
    // ==========================================

    // Interactive Toggle Switch Helper (iOS/macOS Style)
    function handleToggleChange(inputEl, labelId) {
      if (!inputEl) return;
      const isChecked = Boolean(inputEl.checked);
      inputEl.setAttribute('aria-checked', isChecked ? 'true' : 'false');
      inputEl.value = isChecked ? 'true' : 'false';
      if (labelId) {
        const lbl = document.getElementById(labelId);
        if (lbl) {
          lbl.textContent = isChecked ? 'True' : 'False';
        }
      }
    }

    // JSON Editing: Real-time Syntax Validation
    function validateJsonField(el) {
      if (typeof el === 'string') el = document.getElementById(el);
      if (!el) return true;

      const errorId = el.id ? `${el.id}-error` : null;
      let errorEl = errorId ? document.getElementById(errorId) : null;
      const raw = el.value.trim();

      if (!raw) {
        el.classList.remove('input-invalid');
        el.classList.remove('input-valid');
        el.style.borderColor = '';
        el.style.boxShadow = '';
        if (errorEl) {
          errorEl.textContent = '';
          errorEl.style.display = 'none';
        }
        return true;
      }

      try {
        JSON.parse(raw);
        el.classList.remove('input-invalid');
        el.classList.add('input-valid');
        el.style.borderColor = 'var(--accent-success, #10b981)';
        el.style.boxShadow = '';
        if (errorEl) {
          errorEl.textContent = '';
          errorEl.style.display = 'none';
        }
        return true;
      } catch (err) {
        el.classList.remove('input-valid');
        el.classList.add('input-invalid');
        el.style.borderColor = 'var(--accent-danger, #ef4444)';
        el.style.boxShadow = '0 0 0 1px var(--accent-danger, #ef4444)';
        if (errorEl) {
          errorEl.textContent = 'Invalid JSON: ' + err.message;
          errorEl.style.display = 'block';
        }
        return false;
      }
    }

    // JSON Editing: Format / Prettify
    function formatJsonField(fieldId) {
      const el = typeof fieldId === 'string' ? document.getElementById(fieldId) : fieldId;
      if (!el) return;
      const raw = el.value.trim();
      if (!raw) return;

      try {
        const parsed = JSON.parse(raw);
        el.value = JSON.stringify(parsed, null, 2);
        validateJsonField(el);
        if (typeof toast === 'function') {
          toast('JSON formatted successfully', 'success');
        }
      } catch (err) {
        validateJsonField(el);
        if (typeof toast === 'function') {
          toast('Invalid JSON: ' + err.message, 'error');
        }
      }
    }

    // Format ISO / Timestamp values for <input type="datetime-local">
    function formatForDatetimeLocal(val) {
      if (!val) return '';
      try {
        const d = new Date(val);
        if (isNaN(d.getTime())) {
          if (typeof val === 'string') return val.replace(' ', 'T').slice(0, 16);
          return '';
        }
        const pad = (n) => String(n).padStart(2, '0');
        const yyyy = d.getFullYear();
        const mm = pad(d.getMonth() + 1);
        const dd = pad(d.getDate());
        const hh = pad(d.getHours());
        const min = pad(d.getMinutes());
        return `${yyyy}-${mm}-${dd}T${hh}:${min}`;
      } catch {
        return '';
      }
    }

    // Keyboard Ergonomics: Autofocus first editable field
    function focusFirstModalField(container) {
      const root = container || document.getElementById('modal-root');
      if (!root) return;

      const findAndFocus = () => {
        const candidates = root.querySelectorAll(
          'input:not([type="hidden"]):not([disabled]):not([readonly]), ' +
          'textarea:not([disabled]):not([readonly]), ' +
          'select:not([disabled]):not([readonly])'
        );

        for (const el of candidates) {
          const style = typeof window !== 'undefined' && window.getComputedStyle ? window.getComputedStyle(el) : null;
          if (style && (style.display === 'none' || style.visibility === 'hidden')) {
            continue;
          }
          if (typeof el.focus === 'function') {
            el.focus();
            return el;
          }
        }

        if (candidates.length > 0 && typeof candidates[0].focus === 'function') {
          candidates[0].focus();
          return candidates[0];
        }
      };

      findAndFocus();
      if (typeof requestAnimationFrame !== 'undefined') {
        requestAnimationFrame(findAndFocus);
      } else if (typeof setTimeout !== 'undefined') {
        setTimeout(findAndFocus, 20);
      }
    }

    // Keyboard Ergonomics: Submit active modal form
    function submitActiveModal() {
      const modalRoot = document.getElementById('modal-root');
      if (!modalRoot || modalRoot.children.length === 0 || !modalRoot.innerHTML.trim()) return;

      // Real-time pre-submission check: if active modal has JSON fields, validate syntax
      const jsonFields = modalRoot.querySelectorAll('.json-textarea, textarea[id^="field-"]');
      for (const jf of jsonFields) {
        if (!validateJsonField(jf)) {
          jf.focus();
          if (typeof toast === 'function') {
            toast('Please fix invalid JSON syntax before submitting', 'error');
          }
          return;
        }
      }

      // Restrict submission to explicit submit controls or footer action buttons
      // to prevent ambiguous modals (e.g. templates gallery) from triggering arbitrary body buttons
      const submitBtn = modalRoot.querySelector(
        '.modal-footer button[type="submit"]:not([disabled]), ' +
        '.modal-footer .btn-primary:not([disabled]), ' +
        '.modal-footer .btn-danger:not([disabled]), ' +
        'form button[type="submit"]:not([disabled]), ' +
        'form input[type="submit"]:not([disabled])'
      );

      if (submitBtn) {
        submitBtn.click();
        return;
      }

      const form = modalRoot.querySelector('form');
      if (form) {
        if (typeof form.requestSubmit === 'function') {
          form.requestSubmit();
        } else {
          form.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
        }
      }
    }

    // Keyboard Ergonomics: Global Escape & Ctrl+Enter / Cmd+Enter keydown handler
    function handleModalKeyDown(e) {
      const modalRoot = document.getElementById('modal-root');
      const hasModal = modalRoot && modalRoot.children.length > 0 && modalRoot.innerHTML.trim().length > 0;
      if (!hasModal) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeModal();
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        submitActiveModal();
        return;
      }

      if (e.key === 'Enter') {
        const target = e.target;
        if (target && target.tagName === 'INPUT' && target.type !== 'checkbox' && target.type !== 'radio' && target.type !== 'button' && target.type !== 'submit') {
          e.preventDefault();
          submitActiveModal();
          return;
        }
      }
    }

    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', handleModalKeyDown);
      window.addEventListener('keydown', handleModalKeyDown);
    }

    // Export Handler

    function openNewRecordModal() {
      if (typeof closeRecordDrawer === 'function') closeRecordDrawer();
      const col = state.activeCollection;
      const modal = document.getElementById('modal-root');
      modal.innerHTML = `
        <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
          <div class="modal">
            <div class="modal-header">
              <h2 class="modal-title">Create Record — ${col.name}</h2>
              <button class="btn btn-secondary btn-sm" onclick="closeModal()">✕</button>
            </div>
            <div class="modal-body">
              ${col.type === 'auth' ? `
                <div class="form-group">
                  <label class="form-label">Email *</label>
                  <input type="email" class="form-input" id="field-email" required>
                </div>
                <div class="form-group">
                  <label class="form-label">Password * (min 8 chars)</label>
                  <input type="password" class="form-input" id="field-password" required>
                </div>
              ` : ''}
              ${col.schema.map(f => `
                <div class="form-group">
                  ${f.type === 'json' ? `
                    <div class="json-field-container">
                      <div class="json-field-header">
                        <label class="form-label" style="margin:0;">${f.name} (${f.type}) ${f.required ? '*' : ''}</label>
                        <button type="button" class="btn btn-secondary btn-sm btn-format-json" style="font-size:11px; padding:2px 8px; line-height:1.4;" onclick="formatJsonField('field-${f.name}')" title="Format / Prettify JSON syntax">Format / Prettify</button>
                      </div>
                      <textarea class="form-textarea json-textarea" id="field-${f.name}" placeholder="{}" oninput="validateJsonField(this)" onblur="validateJsonField(this)"></textarea>
                      <div id="field-${f.name}-error" class="json-syntax-error" style="display:none;"></div>
                    </div>
                  ` : `
                    <label class="form-label">${f.name} (${f.type}) ${f.required ? '*' : ''}</label>
                    ${f.type === 'file' ? `
                      <input type="file" class="form-input" id="field-${f.name}" ${f.required ? 'required' : ''}>
                    ` : f.type === 'bool' ? `
                      <div class="toggle-control-wrapper">
                        <label class="toggle-switch" for="field-${f.name}">
                          <input type="checkbox" class="toggle-checkbox" id="field-${f.name}" role="switch" aria-checked="false" value="false" onchange="handleToggleChange(this, 'field-${f.name}-label')">
                          <span class="toggle-slider"></span>
                          <span class="toggle-state-label" id="field-${f.name}-label">False</span>
                        </label>
                      </div>
                    ` : f.type === 'date' ? `
                      <input type="datetime-local" class="form-input" id="field-${f.name}" ${f.required ? 'required' : ''}>
                    ` : f.type === 'number' ? `
                      <input type="number" class="form-input" id="field-${f.name}">
                    ` : `
                      <input type="text" class="form-input" id="field-${f.name}">
                    `}
                  `}
                </div>
              `).join('')}
            </div>
            <div class="modal-footer">
              <button class="btn btn-secondary" onclick="closeModal()">Cancel</button>
              <button class="btn btn-primary" onclick="submitNewRecord()">Create Record</button>
            </div>
          </div>
        </div>
      `;
      focusFirstModalField(modal);
    }

    async function submitNewRecord() {
      const col = state.activeCollection;

      // Real-time pre-submission check: validate JSON fields before submitting
      for (const f of col.schema) {
        if (f.type === 'json') {
          const el = document.getElementById(`field-${f.name}`);
          if (el && !validateJsonField(el)) {
            el.focus();
            toast(`Invalid JSON in field '${f.name}'. Please correct syntax before submitting.`, 'error');
            return;
          }
        }
      }

      const hasFileInput = col.schema.some(f => f.type === 'file');

      let body;
      if (hasFileInput) {
        const formData = new FormData();
        if (col.type === 'auth') {
          formData.append('email', document.getElementById('field-email').value);
          formData.append('password', document.getElementById('field-password').value);
        }

        for (const f of col.schema) {
          const el = document.getElementById(`field-${f.name}`);
          if (!el) continue;
          if (f.type === 'file') {
            if (el.files && el.files[0]) {
              formData.append(f.name, el.files[0]);
            }
          } else if (f.type === 'bool') {
            const isChecked = el.type === 'checkbox' ? el.checked : el.value === 'true';
            formData.append(f.name, isChecked ? 'true' : 'false');
          } else if (f.type === 'date') {
            if (el.value) {
              const parsedDate = new Date(el.value);
              formData.append(f.name, !isNaN(parsedDate.getTime()) ? parsedDate.toISOString() : el.value);
            } else {
              formData.append(f.name, '');
            }
          } else if (f.type === 'number') {
            formData.append(f.name, el.value);
          } else if (f.type === 'json') {
            formData.append(f.name, el.value.trim());
          } else {
            formData.append(f.name, el.value);
          }
        }
        body = formData;
      } else {
        const data = {};
        if (col.type === 'auth') {
          data.email = document.getElementById('field-email').value;
          data.password = document.getElementById('field-password').value;
        }

        for (const f of col.schema) {
          const el = document.getElementById(`field-${f.name}`);
          if (!el) continue;
          if (f.type === 'bool') {
            const isChecked = el.type === 'checkbox' ? el.checked : el.value === 'true';
            data[f.name] = isChecked;
          } else if (f.type === 'date') {
            if (el.value) {
              const parsedDate = new Date(el.value);
              data[f.name] = !isNaN(parsedDate.getTime()) ? parsedDate.toISOString() : el.value;
            } else {
              data[f.name] = null;
            }
          } else if (f.type === 'number') {
            data[f.name] = el.value !== '' ? Number(el.value) : null;
          } else if (f.type === 'json') {
            if (el.value.trim() !== '') {
              try {
                data[f.name] = JSON.parse(el.value.trim());
              } catch {
                data[f.name] = el.value.trim();
              }
            } else {
              data[f.name] = null;
            }
          } else {
            data[f.name] = el.value;
          }
        }
        body = JSON.stringify(data);
      }

      try {
        await api(`/api/collections/${col.name}/records`, {
          method: 'POST',
          body,
        });
        toast('Record created successfully!', 'success');
        closeModal();
        loadRecords();
      } catch (e) {
        toast(e.message, 'error');
      }
    }

    // Edit Record
    function editRecord(id) {
      if (typeof closeRecordDrawer === 'function') closeRecordDrawer();
      const rec = state.records.find(r => r.id === id);
      if (!rec) return;

      const col = state.activeCollection;
      const modal = document.getElementById('modal-root');
      modal.innerHTML = `
        <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
          <div class="modal">
            <div class="modal-header">
              <h2 class="modal-title">Edit Record — ${id}</h2>
              <button class="btn btn-secondary btn-sm" onclick="closeModal()">✕</button>
            </div>
            <div class="modal-body">
              ${col.schema.map(f => `
                <div class="form-group">
                  ${f.type === 'json' ? `
                    <div class="json-field-container">
                      <div class="json-field-header">
                        <label class="form-label" style="margin:0;">${f.name} (${f.type})</label>
                        <button type="button" class="btn btn-secondary btn-sm btn-format-json" style="font-size:11px; padding:2px 8px; line-height:1.4;" onclick="formatJsonField('field-edit-${f.name}')" title="Format / Prettify JSON syntax">Format / Prettify</button>
                      </div>
                      <textarea class="form-textarea json-textarea" id="field-edit-${f.name}" oninput="validateJsonField(this)" onblur="validateJsonField(this)">${typeof rec[f.name] === 'object' && rec[f.name] !== null ? JSON.stringify(rec[f.name], null, 2) : rec[f.name] || ''}</textarea>
                      <div id="field-edit-${f.name}-error" class="json-syntax-error" style="display:none;"></div>
                    </div>
                  ` : `
                    <label class="form-label">${f.name} (${f.type})</label>
                    ${f.type === 'file' ? `
                      ${rec[f.name] ? `
                        <div style="margin-bottom:6px; display:flex; align-items:center; gap:8px;">
                          <span style="font-size:12px; color:var(--text-muted);">Current:</span>
                          <a href="${escapeHtml(getRecordFileUrl(col.name, rec.id, rec[f.name]))}" target="_blank" style="color:#60a5fa; font-family:var(--font-mono); font-size:12px; text-decoration:underline;">
                            ${escapeHtml(rec[f.name])}
                          </a>
                        </div>
                      ` : ''}
                      <input type="file" class="form-input" id="field-edit-${f.name}">
                      <small style="color:var(--text-muted); font-size:11px;">Select a file to replace the existing one</small>
                    ` : f.type === 'bool' ? `
                      <div class="toggle-control-wrapper">
                        <label class="toggle-switch" for="field-edit-${f.name}">
                          <input type="checkbox" class="toggle-checkbox" id="field-edit-${f.name}" role="switch" aria-checked="${rec[f.name] ? 'true' : 'false'}" value="${rec[f.name] ? 'true' : 'false'}" ${rec[f.name] ? 'checked' : ''} onchange="handleToggleChange(this, 'field-edit-${f.name}-label')">
                          <span class="toggle-slider"></span>
                          <span class="toggle-state-label" id="field-edit-${f.name}-label">${rec[f.name] ? 'True' : 'False'}</span>
                        </label>
                      </div>
                    ` : f.type === 'date' ? `
                      <input type="datetime-local" class="form-input" id="field-edit-${f.name}" value="${formatForDatetimeLocal(rec[f.name])}">
                    ` : f.type === 'number' ? `
                      <input type="number" class="form-input" id="field-edit-${f.name}" value="${rec[f.name] ?? ''}">
                    ` : `
                      <input type="text" class="form-input" id="field-edit-${f.name}" value="${rec[f.name] ?? ''}">
                    `}
                  `}
                </div>
              `).join('')}
            </div>
            <div class="modal-footer">
              <button class="btn btn-secondary" onclick="closeModal()">Cancel</button>
              <button class="btn btn-primary" onclick="submitEditRecord('${id}')">Save Changes</button>
            </div>
          </div>
        </div>
      `;
      focusFirstModalField(modal);
    }

    async function submitEditRecord(id) {
      const col = state.activeCollection;

      // Real-time pre-submission check: validate JSON fields before submitting
      for (const f of col.schema) {
        if (f.type === 'json') {
          const el = document.getElementById(`field-edit-${f.name}`);
          if (el && !validateJsonField(el)) {
            el.focus();
            toast(`Invalid JSON in field '${f.name}'. Please correct syntax before submitting.`, 'error');
            return;
          }
        }
      }

      let hasNewFile = false;
      for (const f of col.schema) {
        if (f.type === 'file') {
          const el = document.getElementById(`field-edit-${f.name}`);
          if (el && el.files && el.files[0]) {
            hasNewFile = true;
            break;
          }
        }
      }

      let body;
      if (hasNewFile) {
        const formData = new FormData();
        for (const f of col.schema) {
          const el = document.getElementById(`field-edit-${f.name}`);
          if (!el) continue;
          if (f.type === 'file') {
            if (el.files && el.files[0]) {
              formData.append(f.name, el.files[0]);
            }
          } else if (f.type === 'bool') {
            const isChecked = el.type === 'checkbox' ? el.checked : el.value === 'true';
            formData.append(f.name, isChecked ? 'true' : 'false');
          } else if (f.type === 'date') {
            if (el.value) {
              const parsedDate = new Date(el.value);
              formData.append(f.name, !isNaN(parsedDate.getTime()) ? parsedDate.toISOString() : el.value);
            } else {
              formData.append(f.name, '');
            }
          } else if (f.type === 'number') {
            formData.append(f.name, el.value);
          } else if (f.type === 'json') {
            formData.append(f.name, el.value.trim());
          } else {
            formData.append(f.name, el.value);
          }
        }
        body = formData;
      } else {
        const data = {};
        for (const f of col.schema) {
          const el = document.getElementById(`field-edit-${f.name}`);
          if (!el) continue;
          if (f.type === 'file') {
            // Keep existing file
            continue;
          }
          if (f.type === 'bool') {
            const isChecked = el.type === 'checkbox' ? el.checked : el.value === 'true';
            data[f.name] = isChecked;
          } else if (f.type === 'date') {
            if (el.value) {
              const parsedDate = new Date(el.value);
              data[f.name] = !isNaN(parsedDate.getTime()) ? parsedDate.toISOString() : el.value;
            } else {
              data[f.name] = null;
            }
          } else if (f.type === 'number') {
            data[f.name] = el.value !== '' ? Number(el.value) : null;
          } else if (f.type === 'json') {
            if (el.value.trim() !== '') {
              try {
                data[f.name] = JSON.parse(el.value.trim());
              } catch {
                data[f.name] = el.value.trim();
              }
            } else {
              data[f.name] = null;
            }
          } else {
            data[f.name] = el.value;
          }
        }
        body = JSON.stringify(data);
      }

      try {
        await api(`/api/collections/${col.name}/records/${id}`, {
          method: 'PATCH',
          body,
        });
        toast('Record updated successfully!', 'success');
        closeModal();
        loadRecords();
      } catch (e) {
        toast(e.message, 'error');
      }
    }

    async function deleteRecord(id) {
      const safeId = typeof escapeHtml === 'function' ? escapeHtml(id) : id;
      const confirmed = typeof showConfirmDialog === 'function'
        ? await showConfirmDialog({
            title: 'Delete Record',
            message: `Are you sure you want to delete record <code>${safeId}</code>?`,
            messageText: `Are you sure you want to delete record '${id}'?`,
            warning: 'This action cannot be undone. The record and any attached files will be permanently removed.',
            warningType: 'danger',
            confirmText: 'Delete Record',
            cancelText: 'Cancel',
            variant: 'danger',
            icon: '⚠️',
          })
        : confirm(`Are you sure you want to delete record '${id}'?`);
      if (!confirmed) return;
      try {
        await api(`/api/collections/${state.activeCollection.name}/records/${id}`, {
          method: 'DELETE',
        });
        toast('Record deleted!', 'success');
        if (typeof closeRecordDrawer === 'function' && state.selectedRecordId === id) {
          closeRecordDrawer();
        }
        loadRecords();
      } catch (e) {
        toast(e.message, 'error');
      }
    }

    // New Collection Modal
    function openNewCollectionModal() {
      const modal = document.getElementById('modal-root');
      modal.innerHTML = `
        <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
          <div class="modal">
            <div class="modal-header">
              <h2 class="modal-title">Create Collection</h2>
              <button class="btn btn-secondary btn-sm" onclick="closeModal()">✕</button>
            </div>
            <div class="modal-body">
              <div style="background: rgba(59, 130, 246, 0.08); border: 1px solid rgba(59, 130, 246, 0.25); border-radius: 8px; padding: 0.75rem 0.9rem; margin-bottom: 1.25rem;">
                <div style="font-weight: 600; font-size: 11px; color: var(--accent-primary); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 0.5rem;">Or Start Fast With:</div>
                <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px;">
                  <button type="button" class="btn btn-secondary btn-sm" onclick="openTemplatesModal()" style="display: flex; align-items: center; justify-content: flex-start; gap: 8px; padding: 7px 10px; border-color: rgba(147, 197, 253, 0.25); text-align: left;">
                    <span style="font-size: 16px;">✨</span>
                    <div>
                      <div style="font-weight: 600; font-size: 12px; color: var(--text-heading);">Starter Templates</div>
                      <div style="font-size: 10px; color: var(--text-muted);">E-Commerce, Blog, CRM</div>
                    </div>
                  </button>
                  <button type="button" class="btn btn-secondary btn-sm" onclick="openImportJsonModal()" style="display: flex; align-items: center; justify-content: flex-start; gap: 8px; padding: 7px 10px; border-color: rgba(147, 197, 253, 0.25); text-align: left;">
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color:#60a5fa;"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                    <div>
                      <div style="font-weight: 600; font-size: 12px; color: var(--text-heading);">Paste JSON → Instant API</div>
                      <div style="font-size: 10px; color: var(--text-muted);">Auto-infer schema in 1 second</div>
                    </div>
                  </button>
                </div>
              </div>
              <div class="form-group">
                <label class="form-label">Collection Name *</label>
                <input type="text" class="form-input" id="new-col-name" placeholder="e.g. posts, products" required>
              </div>
              <div class="form-group">
                <label class="form-label">Type</label>
                <select class="form-select" id="new-col-type" onchange="toggleNewCollectionViewQuery(this.value)">
                  <option value="base">Base Collection</option>
                  <option value="auth">Auth Collection (Users, Members)</option>
                  <option value="view">SQL View (Read-Only)</option>
                </select>
              </div>
            </div>
            <div class="modal-footer">
              <button class="btn btn-secondary" onclick="closeModal()">Cancel</button>
              <button class="btn btn-primary" id="btn-create-collection-submit" onclick="submitNewCollection()">Create</button>
            </div>
          </div>
        </div>
      `;
      focusFirstModalField(modal);
    }

    // ==========================================
    // Paste JSON → Instant API (Schema Auto-Inference)
    // ==========================================

    let importJsonState = {
      parsedRecords: [],
      inferredFields: [],
      suggestedName: '',
      error: null,
    };

    function isClientDateString(val) {
      if (typeof val !== 'string') return false;
      const str = val.trim();
      if (str.length < 8 || str.length > 35) return false;
      if (/^\d+(\.\d+)?$/.test(str)) return false;
      const dateRegex = /^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T\s]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?)?$/i;
      if (!dateRegex.test(str)) return false;
      return !isNaN(Date.parse(str));
    }

    function inferFieldTypeClient(values) {
      const nonNull = values.filter((v) => v !== undefined && v !== null && v !== '');
      if (nonNull.length === 0) return 'text';

      if (nonNull.some((v) => typeof v === 'object')) return 'json';
      if (nonNull.every((v) => typeof v === 'boolean' || v === 'true' || v === 'false')) return 'bool';
      if (
        nonNull.every(
          (v) =>
            typeof v === 'number' ||
            (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim()) && !/^0\d+/.test(v.trim()))
        )
      )
        return 'number';
      if (nonNull.every((v) => isClientDateString(v))) return 'date';
      return 'text';
    }

    function sanitizeFieldNameClient(rawKey) {
      let clean = rawKey
        .trim()
        .replace(/[^a-zA-Z0-9_]/g, '_')
        .replace(/^_+/, '')
        .replace(/_+$/, '');
      if (!clean) clean = 'field';
      if (/^[0-9]/.test(clean)) clean = `f_${clean}`;
      return clean;
    }

    function openImportJsonModal() {
      const modal = document.getElementById('modal-root');
      modal.innerHTML = `
        <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
          <div class="modal modal-lg" style="max-width: 780px;">
            <div class="modal-header">
              <div style="display:flex; align-items:center; gap:0.6rem;">
                <div style="width:32px; height:32px; border-radius:8px; background:rgba(59,130,246,0.15); display:flex; align-items:center; justify-content:center; color:#60a5fa;"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg></div>
                <div>
                  <h2 class="modal-title" style="display:flex; align-items:center; gap:8px;">
                    Import from JSON
                    <span class="badge badge-get" style="font-size:10px; font-weight:700;">INSTANT API</span>
                  </h2>
                  <div style="font-size:12px; color:var(--text-muted); margin-top:2px;">
                    Paste any raw JSON object or array. Field types & SQLite columns are auto-inferred in 1 second.
                  </div>
                </div>
              </div>
              <button class="btn btn-secondary btn-sm" onclick="closeModal()">✕</button>
            </div>

            <div class="modal-body" style="gap:1rem; max-height:75vh; overflow-y:auto;">
              <!-- Collection Name Input -->
              <div class="form-group" style="margin-bottom:0.25rem;">
                <label class="form-label" style="display:flex; justify-content:space-between; align-items:center;">
                  <span>Collection Name *</span>
                  <span id="name-feedback" style="font-size:11px; color:var(--text-muted);">Will create SQLite table and REST API</span>
                </label>
                <div style="position:relative;">
                  <span style="position:absolute; left:12px; top:50%; transform:translateY(-50%); font-size:13px; color:var(--text-muted); font-family:monospace;">/api/collections/</span>
                  <input type="text" class="form-input" id="import-json-name" placeholder="products" style="padding-left:145px; font-family:monospace; font-weight:600;" oninput="updateImportJsonPreview()">
                </div>
              </div>

              <!-- Raw JSON Textarea -->
              <div class="form-group" style="margin-bottom:0.25rem;">
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.4rem;">
                  <label class="form-label" style="margin:0;">Raw JSON Payload (Object or Array) *</label>
                  <div style="display:flex; gap:6px;">
                    <button type="button" class="btn btn-secondary btn-sm" style="font-size:11px; padding:2px 8px;" onclick="formatJsonField('import-json-input')" title="Format / Prettify JSON">Format / Prettify</button>
                    <button class="btn btn-secondary btn-sm" style="font-size:11px; padding:2px 8px;" onclick="loadSampleJson()" title="Load realistic mock JSON">✨ Load Sample JSON</button>
                    <button class="btn btn-secondary btn-sm" style="font-size:11px; padding:2px 8px;" onclick="pasteFromClipboard()" title="Paste from clipboard">📋 Paste</button>
                    <button class="btn btn-secondary btn-sm" style="font-size:11px; padding:2px 8px;" onclick="clearJsonInput()">Clear</button>
                  </div>
                </div>
                <textarea class="form-textarea" id="import-json-input" placeholder='Paste mock JSON from ChatGPT, Postman, or an API spec:&#10;[&#10;  {&#10;    "name": "Wireless Headphones",&#10;    "price": 149.99,&#10;    "inStock": true,&#10;    "releasedAt": "2026-03-15T09:30:00Z",&#10;    "features": { "bluetooth": 5.3, "anc": true }&#10;  }&#10;]' style="min-height:160px; font-family:\x27JetBrains Mono\x27, monospace; font-size:12px; line-height:1.45; tab-size:2;" oninput="onJsonInputChanged()"></textarea>
              </div>

              <!-- Live Auto-Inference Schema Preview -->
              <div id="import-json-preview-container" style="background:var(--bg-input); border:1px solid var(--border-subtle); border-radius:8px; padding:0.85rem 1rem;">
                <div id="import-json-preview-content">
                  <div style="font-size:12px; color:var(--text-muted); display:flex; align-items:center; gap:8px;">
                    <span>ℹ</span>
                    <span>Paste raw JSON above to preview auto-inferred columns (text, number, bool, date, json).</span>
                  </div>
                </div>
              </div>
            </div>

            <div class="modal-footer" style="display:flex; justify-content:space-between; align-items:center;">
              <div style="font-size:11px; color:var(--text-muted); display:flex; align-items:center; gap:4px;">
                <span class="live-dot" style="width:6px; height:6px;"></span>
                <span>Creates collection, SQLite columns & populates records in 1s</span>
              </div>
              <div style="display:flex; gap:0.5rem;">
                <button class="btn btn-secondary" onclick="closeModal()">Cancel</button>
                <button class="btn btn-primary" id="btn-submit-import-json" onclick="submitImportJson()">Create Collection & Import Records</button>
              </div>
            </div>
          </div>
        </div>
      `;

      // If user had selected text or already typed something, re-trigger
      importJsonState = { parsedRecords: [], inferredFields: [], suggestedName: '', error: null };
      focusFirstModalField(modal);
    }

    function loadSampleJson() {
      const sample = [
        {
          name: 'Sony WH-1000XM5',
          category: 'Audio',
          price: 348.0,
          inStock: true,
          rating: 4.8,
          releasedAt: '2026-01-20T10:00:00Z',
          specs: { driver: '30mm', batteryHours: 30, anc: true },
        },
        {
          name: 'Apple AirPods Max',
          category: 'Audio',
          price: 549.0,
          inStock: true,
          rating: 4.6,
          releasedAt: '2025-11-15T08:00:00Z',
          specs: { driver: '40mm', batteryHours: 20, anc: true },
        },
        {
          name: 'Bose QuietComfort Ultra',
          category: 'Audio',
          price: 429.0,
          inStock: false,
          rating: 4.7,
          releasedAt: '2026-02-10T12:00:00Z',
          specs: { driver: '35mm', batteryHours: 24, spatialAudio: true },
        },
      ];

      const nameInput = document.getElementById('import-json-name');
      if (nameInput && !nameInput.value.trim()) {
        nameInput.value = 'products';
      }
      const jsonInput = document.getElementById('import-json-input');
      if (jsonInput) {
        jsonInput.value = JSON.stringify(sample, null, 2);
        onJsonInputChanged();
      }
    }

    async function pasteFromClipboard() {
      try {
        const text = await navigator.clipboard.readText();
        const jsonInput = document.getElementById('import-json-input');
        if (jsonInput && text) {
          jsonInput.value = text;
          onJsonInputChanged();
        }
      } catch {
        toast('Please paste using Ctrl+V or Cmd+V directly in the textarea', 'info');
      }
    }

    function clearJsonInput() {
      const jsonInput = document.getElementById('import-json-input');
      if (jsonInput) {
        jsonInput.value = '';
        onJsonInputChanged();
      }
    }

    function onJsonInputChanged() {
      const jsonInput = document.getElementById('import-json-input');
      const text = jsonInput?.value.trim();
      const previewContainer = document.getElementById('import-json-preview-content');
      const nameInput = document.getElementById('import-json-name');

      if (!text) {
        if (jsonInput) {
          jsonInput.classList.remove('input-invalid');
          jsonInput.style.borderColor = '';
          jsonInput.style.boxShadow = '';
        }
        importJsonState = { parsedRecords: [], inferredFields: [], suggestedName: '', error: null };
        if (previewContainer) {
          previewContainer.innerHTML = `
            <div style="font-size:12px; color:var(--text-muted); display:flex; align-items:center; gap:8px;">
              <span>ℹ</span>
              <span>Paste raw JSON above to preview auto-inferred columns (text, number, bool, date, json).</span>
            </div>
          `;
        }
        return;
      }

      try {
        const parsed = JSON.parse(text);
        if (jsonInput) {
          jsonInput.classList.remove('input-invalid');
          jsonInput.style.borderColor = '';
          jsonInput.style.boxShadow = '';
        }
        let records = [];
        let suggestedName = '';

        if (Array.isArray(parsed)) {
          if (parsed.length === 0) throw new Error('Array must contain at least one item');
          if (typeof parsed[0] !== 'object' || parsed[0] === null || Array.isArray(parsed[0])) {
            throw new Error('Array items must be JSON objects, not primitives');
          }
          records = parsed;
        } else if (typeof parsed === 'object' && parsed !== null) {
          const wrapperCandidates = ['data', 'items', 'records', 'results', 'rows', 'list'];
          for (const cand of wrapperCandidates) {
            if (Array.isArray(parsed[cand]) && parsed[cand].length > 0 && typeof parsed[cand][0] === 'object') {
              records = parsed[cand];
              suggestedName = parsed.collection || parsed.name || '';
              break;
            }
          }

          if (records.length === 0) {
            const arrayKeys = Object.keys(parsed).filter(
              (k) => Array.isArray(parsed[k]) && parsed[k].length > 0 && typeof parsed[k][0] === 'object'
            );
            if (arrayKeys.length === 1) {
              records = parsed[arrayKeys[0]];
              suggestedName = arrayKeys[0].toLowerCase();
            } else {
              records = [parsed];
            }
          }
        } else {
          throw new Error('JSON payload must be an object or an array of objects');
        }

        if (suggestedName && nameInput && !nameInput.value.trim()) {
          nameInput.value = suggestedName.replace(/[^a-zA-Z0-9_]/g, '_');
        }

        const rawKeys = [];
        const seenKeys = new Set();
        for (const rec of records) {
          for (const k of Object.keys(rec)) {
            if (!seenKeys.has(k)) {
              seenKeys.add(k);
              rawKeys.push(k);
            }
          }
        }

        const inferredFields = [];
        const existingFieldNames = new Set(['id', 'created', 'updated']);

        for (const k of rawKeys) {
          const lower = k.toLowerCase().trim();
          if (lower === 'id' || lower === 'created' || lower === 'updated') continue;

          const clean = sanitizeFieldNameClient(k);
          let finalName = clean;
          let counter = 1;
          while (existingFieldNames.has(finalName.toLowerCase())) {
            counter++;
            finalName = `${clean}_${counter}`;
          }
          existingFieldNames.add(finalName.toLowerCase());

          const vals = [];
          for (const rec of records) {
            if (rec[k] !== undefined) vals.push(rec[k]);
          }

          const type = inferFieldTypeClient(vals);
          const sampleVal = vals.length > 0 ? vals[0] : null;

          inferredFields.push({
            name: finalName,
            originalKey: k,
            type: type,
            sample: sampleVal,
          });
        }

        importJsonState = {
          parsedRecords: records,
          inferredFields: inferredFields,
          suggestedName: suggestedName,
          error: null,
        };

        renderInferredFieldsPreview();
      } catch (e) {
        if (jsonInput) {
          jsonInput.classList.add('input-invalid');
          jsonInput.style.borderColor = 'var(--accent-danger)';
          jsonInput.style.boxShadow = '0 0 0 1px var(--accent-danger)';
        }
        importJsonState = { parsedRecords: [], inferredFields: [], suggestedName: '', error: e.message };
        if (previewContainer) {
          previewContainer.innerHTML = `
            <div style="font-size:12px; color:var(--accent-danger); display:flex; align-items:center; gap:8px;">
              <span>⚠</span>
              <span>Invalid JSON: ${e.message}</span>
            </div>
          `;
        }
      }
    }

    function renderInferredFieldsPreview() {
      const previewContainer = document.getElementById('import-json-preview-content');
      if (!previewContainer) return;

      const { parsedRecords, inferredFields } = importJsonState;
      const colName = document.getElementById('import-json-name')?.value.trim() || 'my_collection';

      const typeBadges = {
        text: 'background:rgba(59,130,246,0.15); color:#60a5fa; border:1px solid rgba(59,130,246,0.3);',
        number: 'background:rgba(168,85,247,0.15); color:#c084fc; border:1px solid rgba(168,85,247,0.3);',
        bool: 'background:rgba(245,158,11,0.15); color:#fbbf24; border:1px solid rgba(245,158,11,0.3);',
        date: 'background:rgba(16,185,129,0.15); color:#34d399; border:1px solid rgba(16,185,129,0.3);',
        json: 'background:rgba(236,72,153,0.15); color:#f472b6; border:1px solid rgba(236,72,153,0.3);',
        email: 'background:rgba(20,184,166,0.15); color:#2dd4bf; border:1px solid rgba(20,184,166,0.3);',
        url: 'background:rgba(99,102,241,0.15); color:#818cf8; border:1px solid rgba(99,102,241,0.3);',
      };

      previewContainer.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.75rem; border-bottom:1px solid var(--border-subtle); padding-bottom:0.5rem;">
          <div style="display:flex; align-items:center; gap:8px;">
            <span style="font-weight:700; font-size:13px; color: var(--text-heading);">✓ ${parsedRecords.length} record${parsedRecords.length === 1 ? '' : 's'} detected</span>
            <span class="badge badge-get" style="font-size:11px;">${inferredFields.length} columns inferred</span>
          </div>
          <span style="font-size:11px; color:var(--text-muted);">Instant SQLite columns</span>
        </div>

        <div style="display:flex; flex-direction:column; gap:6px; max-height:180px; overflow-y:auto; margin-bottom:0.75rem; padding-right:4px;">
          ${inferredFields.map((f, idx) => `
            <div style="display:flex; align-items:center; justify-content:space-between; background:var(--bg-card); padding:6px 10px; border-radius:6px; border:1px solid var(--border-subtle); font-size:12px;">
              <div style="display:flex; align-items:center; gap:8px; min-width:140px;">
                <span style="font-family:monospace; font-weight:600; color: var(--text-heading);">${f.name}</span>
                ${f.originalKey !== f.name ? `<span style="font-size:10px; color:var(--text-muted); font-family:monospace;">(from "${f.originalKey}")</span>` : ''}
              </div>
              <div style="display:flex; align-items:center; gap:8px;">
                <select class="form-select" id="field-type-override-${idx}" style="font-size:11px; padding:2px 6px; height:24px; border-radius:4px; font-family:monospace; ${typeBadges[f.type] || ''}" onchange="onFieldTypeOverrideChanged(${idx}, this.value)">
                  <option value="text" ${f.type === 'text' ? 'selected' : ''}>text</option>
                  <option value="number" ${f.type === 'number' ? 'selected' : ''}>number</option>
                  <option value="bool" ${f.type === 'bool' ? 'selected' : ''}>bool</option>
                  <option value="date" ${f.type === 'date' ? 'selected' : ''}>date</option>
                  <option value="json" ${f.type === 'json' ? 'selected' : ''}>json</option>
                  <option value="email" ${f.type === 'email' ? 'selected' : ''}>email</option>
                  <option value="url" ${f.type === 'url' ? 'selected' : ''}>url</option>
                </select>
                <span style="color:var(--text-muted); font-size:11px; max-width:180px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-family:monospace;" title='${JSON.stringify(f.sample)}'>
                  ${f.sample !== null && f.sample !== undefined ? (typeof f.sample === 'object' ? JSON.stringify(f.sample) : String(f.sample)) : '<null>'}
                </span>
              </div>
            </div>
          `).join('')}
        </div>

        <div style="background:rgba(0,0,0,0.25); border:1px solid rgba(59,130,246,0.2); border-radius:6px; padding:6px 10px; font-size:11px; color:var(--text-muted); display:flex; justify-content:space-between; align-items:center;">
          <div>
            <span style="color:#60a5fa; font-weight:600;">REST API ready:</span>
            <code style="margin-left:6px; color: var(--text-heading);">GET /api/collections/${colName}/records</code>
          </div>
          <span style="font-size:10px; color:#34d399;">● Full CRUD + Realtime + Docs</span>
        </div>
      `;
    }

    function onFieldTypeOverrideChanged(idx, newType) {
      if (importJsonState.inferredFields[idx]) {
        importJsonState.inferredFields[idx].type = newType;
        renderInferredFieldsPreview();
      }
    }

    function updateImportJsonPreview() {
      if (importJsonState.parsedRecords.length > 0) {
        renderInferredFieldsPreview();
      }
    }

    async function submitImportJson() {
      const nameInput = document.getElementById('import-json-name');
      const jsonInput = document.getElementById('import-json-input');
      const submitBtn = document.getElementById('btn-submit-import-json');

      const name = nameInput ? nameInput.value.trim() : '';
      if (!name) {
        toast('Please enter a collection name', 'error');
        nameInput?.focus();
        return;
      }

      if (!/^[a-zA-Z0-9_]+$/.test(name)) {
        toast('Collection name must only contain alphanumeric characters and underscores', 'error');
        nameInput?.focus();
        return;
      }

      const text = jsonInput ? jsonInput.value.trim() : '';
      if (!text) {
        toast('Please paste raw JSON payload', 'error');
        jsonInput?.focus();
        return;
      }

      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Creating API...';
      }

      try {
        const schemaOverrides = (importJsonState.inferredFields || []).map((f) => ({
          name: f.name,
          type: f.type,
        }));

        const res = await api('/api/collections/import-json', {
          method: 'POST',
          body: JSON.stringify({
            name,
            data: text,
            schemaOverrides,
          }),
        });

        toast(
          `Collection '${res.collection.name}' created with ${res.recordCount} records in ${res.durationMs}ms!`,
          'success'
        );
        closeModal();
        await loadCollections();
        selectCollection(res.collection.name);
      } catch (e) {
        toast(e.message, 'error');
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = 'Create Collection & Import Records';
        }
      }
    }

    function toggleNewCollectionViewQuery(type) {
      const btn = document.getElementById('btn-create-collection-submit');
      if (btn) btn.textContent = type === 'view' ? 'Proceed' : 'Create';
    }

    async function submitNewCollection() {
      const name = document.getElementById('new-col-name').value.trim();
      const type = document.getElementById('new-col-type').value;

      if (type === 'view') {
        closeModal();
        if (typeof openViewDesigner === 'function') {
          openViewDesigner({ name });
        }
        return;
      }

      if (!name) return;

      try {
        const col = await api('/api/collections', {
          method: 'POST',
          body: JSON.stringify({
            name,
            type,
            schema: [
              { id: 'f_title', name: 'title', type: 'text', required: true },
            ],
          }),
        });

        toast(`Collection '${col.name}' created!`, 'success');
        closeModal();
        await loadCollections();
        selectCollection(col.name);
      } catch (e) {
        toast(e.message, 'error');
      }
    }


    function parseCsvClient(csvText) {
      const text = csvText.replace(/^\uFEFF/, '').trim();
      if (!text) return { headers: [], rows: [] };

      // Detect delimiter from first line
      const firstLine = text.split(/\r?\n/)[0] || '';
      let inQ = false, commas = 0, semis = 0, tabs = 0;
      for (let i = 0; i < firstLine.length; i++) {
        const c = firstLine[i];
        if (c === '"') inQ = !inQ;
        else if (!inQ) {
          if (c === ',') commas++;
          else if (c === ';') semis++;
          else if (c === '\t') tabs++;
        }
      }
      const delimiter = (tabs > commas && tabs > semis) ? '\t' : (semis > commas && semis > tabs) ? ';' : ',';

      const rows = [];
      let currentRow = [];
      let currentCell = '';
      let inQuotes = false;
      let i = 0;
      const len = text.length;

      while (i < len) {
        const char = text[i];
        if (inQuotes) {
          if (char === '"') {
            if (i + 1 < len && text[i + 1] === '"') {
              currentCell += '"';
              i += 2;
              continue;
            } else {
              inQuotes = false;
              i++;
              continue;
            }
          } else {
            currentCell += char;
            i++;
            continue;
          }
        } else {
          if (char === '"') {
            inQuotes = true;
            i++;
            continue;
          } else if (char === delimiter) {
            currentRow.push(currentCell);
            currentCell = '';
            i++;
            continue;
          } else if (char === '\r') {
            if (i + 1 < len && text[i + 1] === '\n') {
              i++;
            }
            currentRow.push(currentCell);
            currentCell = '';
            rows.push(currentRow);
            currentRow = [];
            i++;
            continue;
          } else if (char === '\n') {
            currentRow.push(currentCell);
            currentCell = '';
            rows.push(currentRow);
            currentRow = [];
            i++;
            continue;
          } else {
            currentCell += char;
            i++;
            continue;
          }
        }
      }
      currentRow.push(currentCell);
      rows.push(currentRow);

      if (rows.length > 0 && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '') {
        rows.pop();
      }

      if (rows.length === 0) return { headers: [], rows: [] };
      const headers = rows[0].map(h => h.trim());
      const dataRows = [];
      for (let r = 1; r < rows.length; r++) {
        const vals = rows[r];
        if (vals.length === 1 && vals[0].trim() === '') continue;
        const rowObj = {};
        for (let c = 0; c < headers.length; c++) {
          rowObj[headers[c]] = vals[c] !== undefined ? vals[c] : '';
        }
        dataRows.push(rowObj);
      }

      return { headers, rows: dataRows };
    }

    function findBestFieldMatch(headerName, col) {
      const clean = headerName.toLowerCase().replace(/[\s\-_]/g, '');
      if (!clean) return '';

      if (col.type === 'auth') {
        if (clean === 'email' || clean === 'mail') return 'email';
        if (clean === 'password' || clean === 'pass') return 'password';
      }

      // Exact or normalized match
      for (const f of col.schema) {
        const fClean = f.name.toLowerCase().replace(/[\s\-_]/g, '');
        if (fClean === clean) return f.name;
      }

      // Common aliases
      if (clean === 'id') return 'id';
      if (clean === 'created' || clean === 'createdat') return 'created';
      if (clean === 'updated' || clean === 'updatedat') return 'updated';

      // Substring match
      for (const f of col.schema) {
        const fClean = f.name.toLowerCase().replace(/[\s\-_]/g, '');
        if (clean.includes(fClean) || fClean.includes(clean)) {
          return f.name;
        }
      }

      return '';
    }

    function downloadSampleCsv() {
      const col = state.activeCollection;
      if (!col) return;
      const headers = [];
      const sampleRow1 = [];
      const sampleRow2 = [];

      if (col.type === 'auth') {
        headers.push('email', 'password');
        sampleRow1.push('user1@example.com', 'password123');
        sampleRow2.push('user2@example.com', 'password456');
      }

      for (const f of col.schema) {
        headers.push(f.name);
        if (f.type === 'number') {
          sampleRow1.push('10');
          sampleRow2.push('25');
        } else if (f.type === 'bool') {
          sampleRow1.push('true');
          sampleRow2.push('false');
        } else if (f.type === 'email') {
          sampleRow1.push('contact1@example.com');
          sampleRow2.push('contact2@example.com');
        } else if (f.type === 'date') {
          sampleRow1.push('2026-01-15');
          sampleRow2.push('2026-02-20');
        } else if (f.type === 'select' && f.options?.values?.length) {
          sampleRow1.push(f.options.values[0]);
          sampleRow2.push(f.options.values[1] || f.options.values[0]);
        } else if (f.type === 'json') {
          sampleRow1.push('{"tag": "demo"}');
          sampleRow2.push('{"tag": "test"}');
        } else {
          sampleRow1.push(`Sample ${f.name} 1`);
          sampleRow2.push(`Sample ${f.name} 2`);
        }
      }

      const csv = [
        headers.join(','),
        sampleRow1.map(v => v.includes(',') || v.includes('"') ? `"${v.replace(/"/g, '""')}"` : v).join(','),
        sampleRow2.map(v => v.includes(',') || v.includes('"') ? `"${v.replace(/"/g, '""')}"` : v).join(',')
      ].join('\r\n');

      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${col.name}_sample_template.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }

    function openImportModal() {
      const col = state.activeCollection;
      if (!col) return;

      currentImport = {
        fileName: '',
        headers: [],
        rows: [],
        mapping: {},
        continueOnError: true,
      };

      renderImportModalStep1();
    }

    function renderImportModalStep1() {
      const col = state.activeCollection;
      const modal = document.getElementById('modal-root');
      modal.innerHTML = `
        <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
          <div class="modal modal-lg">
            <div class="modal-header">
              <div>
                <h2 class="modal-title">Import CSV — ${col.name}</h2>
                <div style="font-size:12px; color:var(--text-muted); margin-top:2px;">Step 1: Upload or drag & drop CSV file</div>
              </div>
              <button class="btn btn-secondary btn-sm" onclick="closeModal()">✕</button>
            </div>
            <div class="modal-body" style="gap:1.25rem;">
              <div class="dropzone" id="csv-dropzone" 
                   ondragover="handleDragOver(event)" 
                   ondragleave="handleDragLeave(event)" 
                   ondrop="handleFileDrop(event)"
                   onclick="document.getElementById('csv-file-picker').click()">
                <div style="width:48px; height:48px; border-radius:50%; background:rgba(59,130,246,0.1); color:#60a5fa; display:flex; align-items:center; justify-content:center; font-size:24px;">
                  📁
                </div>
                <div style="font-weight:600; font-size:14px;">Drag & drop your CSV file here, or click to browse</div>
                <div style="font-size:12px; color:var(--text-muted);">Supports .csv files, RFC 4180 format, and auto-detects delimiters (, ; \\t)</div>
                <input type="file" id="csv-file-picker" accept=".csv,text/csv" style="display:none;" onchange="handleFileSelect(event)">
              </div>

              <div style="display:flex; justify-content:space-between; align-items:center; padding:0.75rem 1rem; background:var(--bg-input); border-radius:6px; border:1px solid var(--border-subtle); font-size:12px;">
                <span style="color:var(--text-muted);">Need a sample CSV with all collection headers?</span>
                <button class="btn btn-secondary btn-sm" onclick="downloadSampleCsv()">📥 Download Sample CSV</button>
              </div>

              <div>
                <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:0.5rem;">
                  <label class="form-label" style="margin:0; cursor:pointer;" onclick="togglePasteArea()">
                    <span id="paste-toggle-icon">▶</span> Or paste raw CSV text
                  </label>
                </div>
                <div id="paste-csv-container" style="display:none;">
                  <textarea class="form-textarea" id="paste-csv-input" placeholder="id,title,views&#10;1,My First Post,100" style="min-height:90px;"></textarea>
                  <div style="display:flex; justify-content:flex-end; margin-top:0.5rem;">
                    <button class="btn btn-secondary btn-sm" onclick="processPastedCsv()">Parse Pasted CSV</button>
                  </div>
                </div>
              </div>
            </div>
            <div class="modal-footer">
              <button class="btn btn-secondary" onclick="closeModal()">Cancel</button>
            </div>
          </div>
        </div>
      `;
      focusFirstModalField(modal);
    }

    function togglePasteArea() {
      const c = document.getElementById('paste-csv-container');
      const icon = document.getElementById('paste-toggle-icon');
      if (c.style.display === 'none') {
        c.style.display = 'block';
        icon.textContent = '▼';
      } else {
        c.style.display = 'none';
        icon.textContent = '▶';
      }
    }

    function handleDragOver(e) {
      e.preventDefault();
      const dz = document.getElementById('csv-dropzone');
      if (dz) dz.classList.add('dragover');
    }

    function handleDragLeave(e) {
      e.preventDefault();
      const dz = document.getElementById('csv-dropzone');
      if (dz) dz.classList.remove('dragover');
    }

    function handleFileDrop(e) {
      e.preventDefault();
      const dz = document.getElementById('csv-dropzone');
      if (dz) dz.classList.remove('dragover');

      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
        readAndProcessFile(e.dataTransfer.files[0]);
      }
    }

    function handleFileSelect(e) {
      if (e.target && e.target.files && e.target.files[0]) {
        readAndProcessFile(e.target.files[0]);
      }
    }

    function processPastedCsv() {
      const val = document.getElementById('paste-csv-input').value;
      if (!val.trim()) {
        toast('Please paste some CSV text first', 'error');
        return;
      }
      readAndProcessText(val, 'pasted_data.csv');
    }

    function readAndProcessFile(file) {
      const reader = new FileReader();
      reader.onload = (e) => {
        const text = e.target.result;
        readAndProcessText(text, file.name);
      };
      reader.onerror = () => {
        toast('Failed to read file', 'error');
      };
      reader.readAsText(file);
    }

    function readAndProcessText(text, fileName) {
      const parsed = parseCsvClient(text);
      if (parsed.headers.length === 0 || parsed.rows.length === 0) {
        toast('CSV file is empty or could not be parsed', 'error');
        return;
      }

      const col = state.activeCollection;
      currentImport.fileName = fileName;
      currentImport.headers = parsed.headers;
      currentImport.rows = parsed.rows;
      currentImport.mapping = {};

      // Auto-map columns
      for (const h of parsed.headers) {
        currentImport.mapping[h] = findBestFieldMatch(h, col);
      }

      renderImportModalStep2();
    }

    function renderImportModalStep2() {
      const col = state.activeCollection;
      const modal = document.getElementById('modal-root');

      // Options for schema field dropdown
      const fieldOptions = [
        { value: '', label: '-- Skip Field (Do not import) --' }
      ];

      if (col.type === 'auth') {
        fieldOptions.push(
          { value: 'email', label: 'email (email) *' },
          { value: 'password', label: 'password (text)' }
        );
      }

      for (const f of col.schema) {
        fieldOptions.push({
          value: f.name,
          label: `${f.name} (${f.type})${f.required ? ' *' : ''}`
        });
      }

      fieldOptions.push(
        { value: 'id', label: 'id (system ID)' },
        { value: 'created', label: 'created (system timestamp)' },
        { value: 'updated', label: 'updated (system timestamp)' }
      );

      modal.innerHTML = `
        <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
          <div class="modal modal-lg">
            <div class="modal-header">
              <div>
                <h2 class="modal-title">Visual Column Mapping — ${col.name}</h2>
                <div style="font-size:12px; color:var(--text-muted); margin-top:2px;">
                  Step 2: Map CSV columns to collection fields (File: <span class="code-badge">${currentImport.fileName}</span> — <strong>${currentImport.rows.length}</strong> rows detected)
                </div>
              </div>
              <button class="btn btn-secondary btn-sm" onclick="closeModal()">✕</button>
            </div>
            <div class="modal-body" style="gap:1.25rem;">
              <div class="mapping-table-container">
                <table class="mapping-table">
                  <thead>
                    <tr>
                      <th style="width:28%;">CSV Column Header</th>
                      <th style="width:32%;">Sample Values</th>
                      <th style="width:5%; text-align:center;"></th>
                      <th style="width:35%;">Collection Destination Field</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${currentImport.headers.map((h, idx) => {
                      const sampleVals = currentImport.rows.slice(0, 2).map(r => r[h]).filter(v => v !== undefined && v !== '');
                      const sampleStr = sampleVals.length > 0 ? sampleVals.join(' | ') : '<em style="color:#6b7280;">(empty)</em>';
                      const selected = currentImport.mapping[h] || '';

                      return `
                        <tr>
                          <td>
                            <span style="font-weight:600; font-size:13px;">${h}</span>
                          </td>
                          <td>
                            <span class="code-badge" title="${String(sampleStr).replace(/"/g, '&quot;')}">${sampleStr}</span>
                          </td>
                          <td style="text-align:center; color:var(--text-muted); font-size:14px;">
                            ➔
                          </td>
                          <td>
                            <select class="form-select" style="padding:0.4rem 0.6rem; font-size:12px; width:100%;" onchange="updateColumnMapping('${h.replace(/'/g, "\\'")}', this.value)">
                              ${fieldOptions.map(opt => `
                                <option value="${opt.value}" ${opt.value === selected ? 'selected' : ''}>${opt.label}</option>
                              `).join('')}
                            </select>
                          </td>
                        </tr>
                      `;
                    }).join('')}
                  </tbody>
                </table>
              </div>

              <!-- Live Mapped Preview -->
              <div>
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.5rem;">
                  <h4 style="font-size:13px; font-weight:700;">Live Mapped Preview (First 3 Rows)</h4>
                  <span style="font-size:11px; color:var(--text-muted);">Updates in real time as mappings change</span>
                </div>
                <div class="mapping-table-container" style="max-height:160px; overflow:auto;">
                  <table class="mapping-table" id="live-preview-table">
                    <!-- Injected dynamically -->
                  </table>
                </div>
              </div>

              <!-- Import Options -->
              <div style="display:flex; align-items:center; justify-content:space-between; padding:0.75rem 1rem; background:var(--bg-input); border-radius:6px; border:1px solid var(--border-subtle); font-size:12px;">
                <label style="display:flex; align-items:center; gap:8px; cursor:pointer;">
                  <input type="checkbox" id="import-continue-on-error" ${currentImport.continueOnError ? 'checked' : ''} onchange="currentImport.continueOnError = this.checked">
                  <span>Skip records with validation errors and continue importing</span>
                </label>
                <span style="color:var(--text-muted);">Ready to import: <strong>${currentImport.rows.length}</strong> records</span>
              </div>
            </div>
            <div class="modal-footer">
              <button class="btn btn-secondary" onclick="renderImportModalStep1()">← Change File</button>
              <button class="btn btn-primary" id="btn-do-import" onclick="executeImport()">
                <span>Import ${currentImport.rows.length} Records</span>
              </button>
            </div>
          </div>
        </div>
      `;

      renderLivePreview();
      focusFirstModalField(modal);
    }

    function updateColumnMapping(csvHeader, targetField) {
      currentImport.mapping[csvHeader] = targetField;
      renderLivePreview();
    }

    function renderLivePreview() {
      const table = document.getElementById('live-preview-table');
      if (!table) return;

      const activeMappings = Object.entries(currentImport.mapping).filter(([_, target]) => Boolean(target));
      if (activeMappings.length === 0) {
        table.innerHTML = `<tbody><tr><td colspan="5" style="text-align:center; padding:1.5rem; color:var(--text-muted);">No fields mapped yet. Map at least one column above to preview data.</td></tr></tbody>`;
        return;
      }

      const mappedHeaders = activeMappings.map(([_, target]) => target);
      const previewRows = currentImport.rows.slice(0, 3);

      table.innerHTML = `
        <thead>
          <tr>
            ${mappedHeaders.map(h => `<th>${h}</th>`).join('')}
          </tr>
        </thead>
        <tbody>
          ${previewRows.map(row => `
            <tr>
              ${activeMappings.map(([csvH, _]) => {
                const val = row[csvH];
                if (val === undefined || val === '') return '<td style="color:#6b7280;">NULL</td>';
                return `<td>${String(val).slice(0, 40)}</td>`;
              }).join('')}
            </tr>
          `).join('')}
        </tbody>
      `;
    }

    async function executeImport() {
      const col = state.activeCollection;
      if (!col) return;

      const activeMappings = Object.entries(currentImport.mapping).filter(([_, target]) => Boolean(target));
      if (activeMappings.length === 0) {
        toast('Please map at least one CSV column to a collection field', 'error');
        return;
      }

      const btn = document.getElementById('btn-do-import');
      if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<span>Importing...</span>';
      }

      try {
        // Transform all rows using mapped columns
        const recordsToImport = [];
        for (const row of currentImport.rows) {
          const rec = {};
          let hasAnyVal = false;
          for (const [csvH, targetF] of activeMappings) {
            const rawVal = row[csvH];
            if (rawVal !== undefined && rawVal !== '') {
              hasAnyVal = true;
              rec[targetF] = rawVal;
            }
          }
          if (hasAnyVal) {
            recordsToImport.push(rec);
          }
        }

        if (recordsToImport.length === 0) {
          throw new Error('No non-empty records found to import with current mappings');
        }

        const res = await api(`/api/collections/${col.name}/import`, {
          method: 'POST',
          body: JSON.stringify({
            records: recordsToImport,
            options: {
              continueOnError: currentImport.continueOnError,
            },
          }),
        });

        renderImportResults(res);
        await loadRecords();
      } catch (e) {
        toast(e.message, 'error');
        if (btn) {
          btn.disabled = false;
          btn.innerHTML = `<span>Import ${currentImport.rows.length} Records</span>`;
        }
      }
    }

    function renderImportResults(res) {
      const col = state.activeCollection;
      const modal = document.getElementById('modal-root');

      const hasErrors = res.errors && res.errors.length > 0;

      modal.innerHTML = `
        <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
          <div class="modal modal-lg">
            <div class="modal-header">
              <h2 class="modal-title">Import Finished — ${col.name}</h2>
              <button class="btn btn-secondary btn-sm" onclick="closeModal()">✕</button>
            </div>
            <div class="modal-body" style="gap:1.25rem;">
              <div style="background:${hasErrors && res.imported === 0 ? 'rgba(239,68,68,0.1)' : 'rgba(16,185,129,0.1)'}; border:1px solid ${hasErrors && res.imported === 0 ? 'rgba(239,68,68,0.3)' : 'rgba(16,185,129,0.3)'}; border-radius:8px; padding:1.25rem; display:flex; align-items:center; gap:1rem;">
                <div style="font-size:28px;">
                  ${res.imported > 0 ? '🎉' : '⚠️'}
                </div>
                <div>
                  <div style="font-weight:700; font-size:15px; color:${res.imported > 0 ? '#34d399' : '#f87171'};">
                    ${res.imported} of ${res.total} records imported successfully
                  </div>
                  <div style="font-size:12px; color:var(--text-muted); margin-top:2px;">
                    ${hasErrors ? `${res.failed} records had issues and were skipped.` : 'All records were validated and inserted into the database.'}
                  </div>
                </div>
              </div>

              ${hasErrors ? `
                <div>
                  <h4 style="font-size:13px; font-weight:700; color:#f87171; margin-bottom:0.5rem;">Errors & Skipped Rows (${res.errors.length})</h4>
                  <div class="mapping-table-container" style="max-height:220px; overflow-y:auto;">
                    <table class="mapping-table">
                      <thead>
                        <tr>
                          <th style="width:15%;">Row</th>
                          <th style="width:85%;">Error Message</th>
                        </tr>
                      </thead>
                      <tbody>
                        ${res.errors.map(err => `
                          <tr>
                            <td><span class="code-badge">Row ${err.row}</span></td>
                            <td style="color:#f87171; font-family:var(--font-mono); font-size:12px;">${err.error}</td>
                          </tr>
                        `).join('')}
                      </tbody>
                    </table>
                  </div>
                </div>
              ` : ''}
            </div>
            <div class="modal-footer">
              <button class="btn btn-primary" onclick="closeModal()">Done</button>
            </div>
          </div>
        </div>
      `;

      toast(`Import finished: ${res.imported} records added to ${col.name}`, res.imported > 0 ? 'success' : 'error');
    }

    // ==========================================
    // 1-Click Generate Mock Data Modal (Faker Engine)
    // ==========================================

    let selectedMockCount = 50;

    function getFieldMockDescription(f, col) {
      const clean = f.name.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (f.type === 'email' || clean.includes('email') || clean.includes('mail')) {
        return 'Realistic unique emails (e.g. sarah.jenkins@example.com)';
      }
      if (f.type === 'file') {
        if (clean.includes('avatar') || clean.includes('photo') || clean.includes('profile')) {
          return 'DiceBear / Unsplash avatar images (with SVG badge fallback)';
        }
        return 'Placeholder cover/product images with SVG metadata';
      }
      if (f.type === 'select') {
        const vals = f.options?.values || ['draft', 'published', 'archived'];
        return `Random distribution across options: [${vals.slice(0, 3).join(', ')}${vals.length > 3 ? '...' : ''}]`;
      }
      if (f.type === 'relation') {
        const targetId = f.options?.collectionId || 'collection';
        const targetCol = state.collections.find(c => c.id === targetId || c.name === targetId);
        const colTitle = targetCol ? targetCol.name : targetId;
        return `Auto-links to existing '${colTitle}' records (auto-seeds if empty)`;
      }
      if (f.type === 'number') {
        if (clean.includes('price') || clean.includes('cost') || clean.includes('amount') || clean.includes('salary')) {
          return 'Realistic currency figures (e.g. $19.99, $49.00, $129.50)';
        }
        if (clean === 'age') return 'Realistic human ages (18-70)';
        if (clean.includes('rating') || clean.includes('score')) return 'Star ratings (3.5 - 5.0)';
        return 'Random realistic numeric values';
      }
      if (f.type === 'bool') {
        return 'Distributed booleans (true/false weighted for active/published)';
      }
      if (f.type === 'date') {
        return 'Realistic ISO timestamps in recent past';
      }
      if (f.type === 'json') {
        return 'Structured mock JSON (tags, settings, address)';
      }
      if (clean === 'name' || clean === 'fullname' || clean === 'author' || clean === 'customer') {
        return 'Real human full names (e.g. Sarah Jenkins, Marcus Vance)';
      }
      if (clean === 'firstname') return 'First names (e.g. Sarah, Marcus)';
      if (clean === 'lastname') return 'Last names (e.g. Jenkins, Vance)';
      if (clean.includes('company') || clean.includes('org')) return 'Company names (e.g. Acme Corp, Nexus Digital)';
      if (clean.includes('title') || clean.includes('headline')) return 'Article/Product titles';
      if (clean.includes('bio') || clean.includes('desc') || clean.includes('about')) return 'Natural sentences and bios';
      if (clean.includes('city')) return 'World cities (e.g. San Francisco, Tokyo)';
      if (clean.includes('country')) return 'Country names (e.g. United States, Japan)';
      if (clean.includes('street') || clean.includes('address')) return 'Realistic street addresses';
      if (clean.includes('phone') || clean.includes('tel')) return 'International phone numbers';
      return `Realistic synthetic ${f.name} values`;
    }

    function selectMockCount(count) {
      selectedMockCount = count;
      document.querySelectorAll('.count-pill').forEach(btn => {
        if (parseInt(btn.getAttribute('data-count')) === count) {
          btn.classList.add('active');
        } else {
          btn.classList.remove('active');
        }
      });
      const input = document.getElementById('mock-custom-count');
      if (input) input.value = count;
      const submitBtn = document.getElementById('btn-submit-mock');
      if (submitBtn) {
        submitBtn.innerHTML = `<span>✨ Generate ${count} Records</span>`;
      }
    }

    function onMockCustomCountChange(val) {
      const parsed = Math.max(1, Math.min(500, parseInt(val) || 25));
      selectedMockCount = parsed;
      document.querySelectorAll('.count-pill').forEach(btn => {
        if (parseInt(btn.getAttribute('data-count')) === parsed) {
          btn.classList.add('active');
        } else {
          btn.classList.remove('active');
        }
      });
      const submitBtn = document.getElementById('btn-submit-mock');
      if (submitBtn) {
        submitBtn.innerHTML = `<span>✨ Generate ${parsed} Records</span>`;
      }
    }

    function openMockDataModal() {
      if (typeof isActiveAppProduction === 'function' && isActiveAppProduction()) {
        toast('Mock data generation is disabled while the application is in Production mode.', 'warning');
        return;
      }
      const col = state.activeCollection;
      if (!col) return;
      if (col.system) {
        toast('Mock data generation is disabled for system collections', 'warning');
        return;
      }

      selectedMockCount = 50;
      const modal = document.getElementById('modal-root');
      modal.innerHTML = `
        <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
          <div class="modal modal-lg">
            <div class="modal-header">
              <div style="display:flex; align-items:center; gap:0.75rem;">
                <div style="width:36px; height:36px; border-radius:8px; background:rgba(59,130,246,0.15); color:#60a5fa; display:flex; align-items:center; justify-content:center; font-size:18px;">
                  ✨
                </div>
                <div>
                  <h2 class="modal-title" style="margin:0;">Generate Mock Data — ${col.name}</h2>
                  <div style="font-size:12px; color:var(--text-muted); margin-top:2px;">Built-in Faker Engine with intelligent schema type inspection</div>
                </div>
              </div>
              <button class="btn btn-secondary btn-sm" onclick="closeModal()">✕</button>
            </div>

            <div class="modal-body" style="gap:1.25rem;">
              <!-- Record Count Picker -->
              <div>
                <label class="form-label" style="margin-bottom:0.5rem; font-weight:600;">How many records would you like to generate?</label>
                <div style="display:flex; align-items:center; gap:0.5rem; flex-wrap:wrap;">
                  <button type="button" class="count-pill" data-count="10" onclick="selectMockCount(10)">10 records</button>
                  <button type="button" class="count-pill" data-count="25" onclick="selectMockCount(25)">25 records</button>
                  <button type="button" class="count-pill active" data-count="50" onclick="selectMockCount(50)">50 records</button>
                  <button type="button" class="count-pill" data-count="100" onclick="selectMockCount(100)">100 records</button>
                  
                  <div style="display:flex; align-items:center; gap:6px; margin-left:auto;">
                    <span style="font-size:12px; color:var(--text-muted);">Custom:</span>
                    <input type="number" id="mock-custom-count" min="1" max="500" value="50" class="form-input" style="width:80px; padding:0.35rem 0.5rem; text-align:center;" oninput="onMockCustomCountChange(this.value)">
                  </div>
                </div>
              </div>

              <!-- Schema Field Inspection Preview -->
              <div>
                <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:0.5rem;">
                  <label class="form-label" style="margin:0; font-weight:600;">Schema Field Inspection</label>
                  <span style="font-size:11px; color:var(--text-muted);">${col.schema.length + (col.type === 'auth' ? 2 : 0)} fields detected</span>
                </div>
                <div class="mapping-table-container" style="max-height:220px; overflow-y:auto; border:1px solid var(--border-subtle); border-radius:6px;">
                  <table class="mapping-table" style="width:100%; border-collapse:collapse; font-size:12px;">
                    <thead>
                      <tr style="background:var(--bg-input); text-align:left; border-bottom:1px solid var(--border-subtle);">
                        <th style="padding:8px 12px; width:25%;">Field</th>
                        <th style="padding:8px 12px; width:15%;">Type</th>
                        <th style="padding:8px 12px; width:60%;">Simulated Content</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${col.type === 'auth' ? `
                        <tr style="border-bottom:1px solid var(--border-subtle);">
                          <td style="padding:8px 12px; font-weight:600;">email</td>
                          <td style="padding:8px 12px;"><span class="badge">auth</span></td>
                          <td style="padding:8px 12px; color:var(--text-muted);">Unique realistic emails (e.g. sarah.jenkins@example.com)</td>
                        </tr>
                        <tr style="border-bottom:1px solid var(--border-subtle);">
                          <td style="padding:8px 12px; font-weight:600;">password</td>
                          <td style="padding:8px 12px;"><span class="badge">auth</span></td>
                          <td style="padding:8px 12px; color:var(--text-muted);">Secure bcrypt-hashed credentials ("NodeStack2026!")</td>
                        </tr>
                      ` : ''}
                      ${col.schema.map(f => `
                        <tr style="border-bottom:1px solid var(--border-subtle);">
                          <td style="padding:8px 12px; font-weight:600;">
                            ${f.name} ${f.required ? '<span style="color:#f87171;">*</span>' : ''}
                          </td>
                          <td style="padding:8px 12px;">
                            <span class="badge badge-${f.type}">${f.type}</span>
                          </td>
                          <td style="padding:8px 12px; color:var(--text-muted);">
                            ${getFieldMockDescription(f, col)}
                          </td>
                        </tr>
                      `).join('')}
                    </tbody>
                  </table>
                </div>
              </div>

              <!-- Options -->
              <div style="background:var(--bg-input); padding:0.85rem 1rem; border-radius:6px; border:1px solid var(--border-subtle); display:flex; flex-direction:column; gap:0.6rem;">
                <label style="display:flex; align-items:center; gap:8px; font-size:13px; cursor:pointer;">
                  <input type="checkbox" id="mock-download-files" checked style="cursor:pointer;">
                  <span>Auto-download realistic avatar / placeholder images (DiceBear / Unsplash)</span>
                </label>
                <label style="display:flex; align-items:center; gap:8px; font-size:13px; cursor:pointer;">
                  <input type="checkbox" id="mock-auto-seed-relations" checked style="cursor:pointer;">
                  <span>Automatically seed empty referenced collections to satisfy relations</span>
                </label>
              </div>
            </div>

            <div class="modal-footer">
              <button class="btn btn-secondary" onclick="closeModal()">Cancel</button>
              <button class="btn btn-primary" id="btn-submit-mock" onclick="submitGenerateMockData()">
                <span>✨ Generate ${selectedMockCount} Records</span>
              </button>
            </div>
          </div>
        </div>
      `;
      focusFirstModalField(modal);
    }

    async function submitGenerateMockData() {
      const col = state.activeCollection;
      if (!col) return;

      const submitBtn = document.getElementById('btn-submit-mock');
      const downloadFiles = document.getElementById('mock-download-files')?.checked ?? true;
      const autoSeedRelations = document.getElementById('mock-auto-seed-relations')?.checked ?? true;

      const count = selectedMockCount || 50;

      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.innerHTML = `
          <div style="width:14px; height:14px; border:2px solid #ffffff; border-top-color:transparent; border-radius:50%; animation:spin 0.6s linear infinite;"></div>
          <span>Generating ${count} Records...</span>
        `;
      }

      try {
        const res = await api(`/api/collections/${col.name}/generate-mock`, {
          method: 'POST',
          body: JSON.stringify({
            count,
            options: {
              downloadFiles,
              autoSeedRelations,
            },
          }),
        });

        toast(`✨ Successfully generated ${res.count || count} realistic records!`, 'success');
        closeModal();
        await loadRecords();
      } catch (err) {
        toast(`Mock Generation Failed: ${err.message || String(err)}`, 'error');
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.innerHTML = `<span>✨ Generate ${count} Records</span>`;
        }
      }
    }

    // Starter Templates & Recipes Modal
    function openTemplatesModal() {
      const modal = document.getElementById('modal-root');
      const templates = [
        {
          id: 'ecommerce',
          name: 'E-Commerce',
          icon: '🛒',
          badge: '20 Items & Images',
          accent: '#3b82f6',
          description: 'Pre-seeded with 20 items & high-res SVG product images, categories, orders, verified reviews, customer favorites, and shopping cart.',
          collections: ['categories', 'products', 'orders', 'reviews', 'favorites', 'cart_items'],
          stats: '6 collections • 48 records • 25 images'
        },
        {
          id: 'blog',
          name: 'Blog / Content',
          icon: '📝',
          badge: 'Editorial Engine',
          accent: '#10b981',
          description: 'Pre-seeded with technical markdown articles, author avatars, category tags, cover images, and discussions.',
          collections: ['posts', 'authors', 'tags', 'comments'],
          stats: '4 collections • 28 records • 12 images'
        },
        {
          id: 'crm',
          name: 'SaaS / CRM',
          icon: '👥',
          badge: 'Pipeline & Deals',
          accent: '#8b5cf6',
          description: 'Pre-seeded with B2B companies with logo marks, leads with scoring, pipeline deal stages, and activity logs.',
          collections: ['companies', 'leads', 'deals', 'activities'],
          stats: '4 collections • 26 records • 6 images'
        }
      ];

      modal.innerHTML = `
        <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
          <div class="modal" style="max-width:820px; max-height:90vh; display:flex; flex-direction:column;">
            <div class="modal-header" style="align-items:flex-start;">
              <div>
                <div style="display:flex; align-items:center; gap:0.5rem; margin-bottom:0.25rem;">
                  <h2 class="modal-title" style="font-size:20px;">Starter Templates & Recipes</h2>
                  <span class="badge badge-get" style="font-size:11px;">1-Click Setup</span>
                </div>
                <p style="font-size:13px; color:var(--text-muted); margin:0;">
                  Never start from an empty database. Choose a battle-tested template pre-seeded with schemas, relations, and realistic data with images.
                </p>
              </div>
              <button class="btn btn-secondary btn-sm" onclick="closeModal()">✕</button>
            </div>
            
            <div class="modal-body" style="overflow-y:auto; padding:1.25rem; display:flex; flex-direction:column; gap:1.25rem;">
              <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(230px, 1fr)); gap:1rem;">
                ${templates.map(t => `
                  <div style="background:var(--bg-input); border:1px solid var(--border-subtle); border-radius:10px; padding:1.25rem; display:flex; flex-direction:column; justify-content:space-between; gap:1rem; position:relative; overflow:hidden; transition:all 0.2s ease;">
                    <div style="position:absolute; top:0; left:0; right:0; height:4px; background:${t.accent};"></div>
                    <div>
                      <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:0.6rem;">
                        <span style="font-size:24px;">${t.icon}</span>
                        <span class="badge" style="background:var(--bg-hover-subtle); border-color:rgba(255,255,255,0.15); font-size:11px; color: var(--text-heading);">${t.badge}</span>
                      </div>
                      <h3 style="font-size:16px; font-weight:700; margin-bottom:0.3rem; color: var(--text-heading);">${t.name}</h3>
                      <p style="font-size:12px; color:var(--text-muted); line-height:1.4; margin-bottom:0.75rem;">${t.description}</p>
                      
                      <div style="background:var(--bg-card); border:1px solid var(--border-subtle); border-radius:6px; padding:0.6rem; margin-bottom:0.5rem;">
                        <div style="font-size:11px; font-weight:700; color:var(--text-muted); text-transform:uppercase; letter-spacing:0.04em; margin-bottom:0.4rem;">Collections included:</div>
                        <div style="display:flex; flex-wrap:wrap; gap:4px;">
                          ${t.collections.map(c => `
                            <span style="background:var(--bg-input); border:1px solid var(--border-subtle); padding:2px 6px; border-radius:4px; font-family:var(--font-mono); font-size:11px; color:var(--text-main);">${c}</span>
                          `).join('')}
                        </div>
                      </div>
                      <div style="font-size:11px; color:var(--text-muted);">${t.stats}</div>
                    </div>

                    <button class="btn btn-primary" id="btn-apply-${t.id}" style="width:100%; display:flex; align-items:center; justify-content:center; gap:6px;" onclick="openApplyTemplateConfirmModal('${t.id}')">
                      <span>🚀 Launch ${t.name}</span>
                    </button>
                  </div>
                `).join('')}
              </div>

              <div style="background:rgba(255,255,255,0.03); border:1px solid var(--border-subtle); border-radius:8px; padding:0.75rem 1rem; display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:0.5rem;">
                <span style="font-size:12px; color:var(--text-muted);">
                  Click any template above to review schema preview & overwrite settings before launching.
                </span>
                <span style="font-size:12px; font-family:var(--font-mono); color:var(--text-muted);">
                  CLI: <code style="color:#60a5fa;">npx nodestack start --template ecommerce</code>
                </span>
              </div>
            </div>
          </div>
        </div>
      `;
      focusFirstModalField(modal);
    }

    function openApplyTemplateConfirmModal(templateId) {
      const templateMeta = {
        ecommerce: {
          name: 'E-Commerce Recipe',
          icon: '🛒',
          badge: '20 Items & SVG Images',
          accent: '#3b82f6',
          description: 'Complete online storefront architecture with products catalog, categories, customer orders, verified customer reviews, user favorites, and persistent cart.',
          collections: [
            { name: 'products', type: 'base', count: 20, desc: 'name, slug, price, description, inStock, rating, category, images (custom SVGs)' },
            { name: 'categories', type: 'base', count: 4, desc: 'title, slug, icon, active' },
            { name: 'orders', type: 'base', count: 8, desc: 'customerName, customerEmail, totalAmount, status, items' },
            { name: 'reviews', type: 'base', count: 15, desc: 'author, rating, comment, verifiedPurchase, product' },
            { name: 'favorites', type: 'base', count: 1, desc: 'user, product (customer wishlist)' },
            { name: 'cart_items', type: 'base', count: 0, desc: 'user, product, quantity (persistent shopping cart)' },
          ],
          stats: '6 collections • 48 pre-seeded sample records • 25 vector SVG product images',
        },
        blog: {
          name: 'Blog / Content Engine',
          icon: '📝',
          badge: 'Editorial Platform',
          accent: '#10b981',
          description: 'Modern publishing engine featuring rich markdown posts, author profiles with avatars, categorization tags, and reader comments.',
          collections: [
            { name: 'posts', type: 'base', count: 8, desc: 'title, slug, content (Markdown), published, author, tags, cover' },
            { name: 'authors', type: 'auth', count: 4, desc: 'name, bio, role, avatar (custom SVG)' },
            { name: 'tags', type: 'base', count: 6, desc: 'name, slug, color' },
            { name: 'comments', type: 'base', count: 12, desc: 'authorName, content, post, approved' },
          ],
          stats: '4 collections • 30 pre-seeded sample records • 4 author profile SVG avatars',
        },
        crm: {
          name: 'SaaS / CRM Pipeline',
          icon: '👥',
          badge: 'B2B Sales Pipeline',
          accent: '#8b5cf6',
          description: 'B2B customer relationship management pipeline with target companies, inbound leads, deal revenue stages, and sales team activities.',
          collections: [
            { name: 'companies', type: 'base', count: 6, desc: 'name, domain, size, industry, logo (custom SVG)' },
            { name: 'leads', type: 'base', count: 10, desc: 'firstName, lastName, email, company, status, score' },
            { name: 'deals', type: 'base', count: 8, desc: 'title, value, stage, company, probability' },
            { name: 'activities', type: 'base', count: 14, desc: 'type, subject, notes, deal, dueDate, completed' },
          ],
          stats: '4 collections • 38 pre-seeded sample records • 6 company vector SVG logos',
        },
      };

      const t = templateMeta[templateId] || templateMeta.ecommerce;
      const existingMatches = state.collections.filter(c => t.collections.some(tc => tc.name === c.name));

      const modal = document.getElementById('modal-root');
      modal.innerHTML = `
        <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
          <div class="modal" style="max-width: 580px;">
            <div class="modal-header" style="border-bottom: 1px solid var(--border-subtle); padding: 1.25rem 1.5rem;">
              <div style="display: flex; align-items: center; gap: 0.75rem;">
                <div style="width: 38px; height: 38px; border-radius: 8px; background: rgba(255,255,255,0.06); display: flex; align-items: center; justify-content: center; font-size: 20px;">
                  ${t.icon}
                </div>
                <div>
                  <h2 class="modal-title" style="font-size: 16px; margin: 0; color: var(--text-heading);">Confirm Template Launch: ${t.name}</h2>
                  <span style="font-size: 11px; color: var(--text-muted);">${t.badge}</span>
                </div>
              </div>
              <button class="btn btn-secondary btn-sm" onclick="closeModal()">✕</button>
            </div>

            <div class="modal-body" style="padding: 1.25rem 1.5rem; display: flex; flex-direction: column; gap: 1rem;">
              <p style="font-size: 13px; color: var(--text-muted); line-height: 1.5; margin: 0;">
                ${t.description}
              </p>

              <div style="background: var(--bg-input); border: 1px solid var(--border-subtle); border-radius: 8px; padding: 0.85rem 1rem;">
                <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-muted); letter-spacing: 0.04em; margin-bottom: 0.6rem;">
                  Collections to be created & pre-seeded:
                </div>
                <div style="display: flex; flex-direction: column; gap: 0.45rem;">
                  ${t.collections.map(c => `
                    <div style="display: flex; align-items: flex-start; justify-content: space-between; gap: 0.5rem; font-size: 12px; border-bottom: 1px solid rgba(255,255,255,0.04); padding-bottom: 0.35rem;">
                      <div>
                        <strong style="color: var(--text-heading); font-family: var(--font-mono);">${c.name}</strong>
                        <span style="color: var(--text-muted); font-size: 11px; margin-left: 6px;">(${c.desc})</span>
                      </div>
                      <span class="badge badge-get" style="font-size: 10px; flex-shrink: 0;">${c.count} records</span>
                    </div>
                  `).join('')}
                </div>
                <div style="margin-top: 0.6rem; font-size: 11px; color: var(--accent-primary);">
                  ✨ ${t.stats}
                </div>
              </div>

              ${existingMatches.length > 0 ? `
                <div style="background: var(--accent-warning-subtle); border: 1px solid var(--accent-warning); border-radius: 8px; padding: 0.75rem 1rem;">
                  <div style="font-size: 12px; font-weight: 700; color: var(--accent-warning); margin-bottom: 0.25rem;">
                    ⚠️ Existing Collections Detected
                  </div>
                  <div style="font-size: 12px; color: var(--text-main); line-height: 1.4;">
                    The following collection(s) already exist: <strong style="color: var(--text-heading);">${existingMatches.map(m => m.name).join(', ')}</strong>.
                  </div>
                </div>
              ` : ''}

              <div style="background: rgba(255, 255, 255, 0.03); border: 1px solid var(--border-subtle); border-radius: 8px; padding: 0.75rem 1rem;">
                <label style="display: flex; align-items: flex-start; gap: 0.6rem; font-size: 12px; color: var(--text-main); cursor: pointer;">
                  <input type="checkbox" id="confirm-template-overwrite" style="margin-top: 2px;">
                  <div>
                    <strong style="color: var(--text-heading);">Overwrite existing collections if they match</strong>
                    <div style="font-size: 11px; color: var(--text-muted); margin-top: 2px;">
                      If checked, matching tables and their records will be overwritten with the template data.
                    </div>
                  </div>
                </label>
              </div>
            </div>

            <div class="modal-footer" style="padding: 1rem 1.5rem; border-top: 1px solid var(--border-subtle); display: flex; justify-content: flex-end; gap: 0.75rem;">
              <button class="btn btn-secondary" onclick="closeModal()">Cancel</button>
              <button class="btn btn-primary" id="btn-confirm-apply-${templateId}" onclick="submitApplyTemplateConfirmed('${templateId}')" style="display: flex; align-items: center; gap: 6px;">
                <span>Confirm & Launch 🚀</span>
              </button>
            </div>
          </div>
        </div>
      `;
      focusFirstModalField(modal);
    }

    async function submitApplyTemplateConfirmed(templateId) {
      const btn = document.getElementById(`btn-confirm-apply-${templateId}`);
      const overwrite = document.getElementById('confirm-template-overwrite')?.checked ?? false;

      if (btn) {
        btn.disabled = true;
        btn.innerHTML = `
          <div style="width:13px; height:13px; border:2px solid #ffffff; border-top-color:transparent; border-radius:50%; animation:spin 0.6s linear infinite; display:inline-block; margin-right:4px;"></div>
          <span>Seeding Template...</span>
        `;
      }

      try {
        const res = await api('/api/templates/apply', {
          method: 'POST',
          body: JSON.stringify({
            template: templateId,
            overwrite: Boolean(overwrite),
          }),
        });

        if (res.skipped) {
          toast(res.message || `Template '${templateId}' is already applied.`, 'info');
        } else {
          toast(`✨ ${res.templateName} recipe installed! ${res.collections.length} collections, ${res.totalRecords} records seeded.`, 'success');
        }

        closeModal();
        await loadCollections();

        // Select the primary collection of the template
        const primaryColMap = {
          ecommerce: 'products',
          blog: 'posts',
          crm: 'deals',
        };
        const targetCol = primaryColMap[templateId] || res.collections[0];
        if (targetCol && state.collections.some(c => c.name === targetCol)) {
          selectCollection(targetCol);
        } else {
          selectNav('home');
        }
      } catch (err) {
        toast(`Failed to apply template: ${err.message || String(err)}`, 'error');
        if (btn) {
          btn.disabled = false;
          btn.innerHTML = `<span>Confirm & Launch 🚀</span>`;
        }
      }
    }

    function applyTemplateFromUi(templateId) {
      openApplyTemplateConfirmModal(templateId);
    }

    function buildForceCascadeQuery(force, cascade) {
      const params = [];
      if (force) params.push('force=true');
      if (cascade) params.push('cascade=true');
      return params.length ? `?${params.join('&')}` : '';
    }

    function openViewDependencyConfirmModal(errData, onConfirm) {
      const dependentViews = Array.isArray(errData?.dependentViews) ? errData.dependentViews : [];
      const operation = errData?.operation || 'update';
      const target = errData?.target || 'collection';
      const safeTarget = typeof escapeHtml === 'function' ? escapeHtml(target) : String(target);
      const safeOp = typeof escapeHtml === 'function' ? escapeHtml(operation) : String(operation);

      let cascadeLabel = 'Also update/clean up dependent views (cascade)';
      let cascadeHint = 'Updates or removes downstream SQL views automatically so none are left stale.';
      if (operation === 'delete') {
        cascadeLabel = 'Also cascade-delete all dependent views';
        cascadeHint = 'Drops and deletes every downstream SQL view listed above alongside the target.';
      } else if (operation === 'rename') {
        cascadeLabel = 'Also update SQL references in dependent views';
        cascadeHint = 'Rewrites references from the old name to the new name and refreshes their schemas.';
      } else if (operation === 'modify') {
        cascadeLabel = 'Also refresh or clean up dependent views';
        cascadeHint = 'Refreshes compatible downstream views and deletes any views invalidated by removed columns.';
      }

      const viewsListHtml = dependentViews.map(v => {
        const safeName = typeof escapeHtml === 'function' ? escapeHtml(v) : String(v);
        return `<li style="font-family:var(--font-mono); font-size:12px;">${safeName}</li>`;
      }).join('');

      const modal = document.getElementById('modal-root');
      modal.innerHTML = `
        <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
          <div class="modal confirm-dialog" style="max-width:480px;">
            <div class="modal-header" style="border-bottom-color:rgba(245, 158, 11, 0.25);">
              <div style="display:flex; align-items:center; gap:0.5rem;">
                <span style="font-size:18px;">⚠️</span>
                <h2 class="modal-title" style="font-size:16px; color:#f59e0b;">Dependent SQL Views Found</h2>
              </div>
              <button class="btn btn-secondary btn-sm" onclick="closeModal()">✕</button>
            </div>
            <div class="modal-body" style="padding:1.25rem; display:flex; flex-direction:column; gap:0.9rem;">
              <p style="font-size:13px; color:var(--text-main, #cbd5e1); line-height:1.5; margin:0;">
                Cannot ${safeOp} <strong style="color: var(--text-heading); font-family:var(--font-mono);">${safeTarget}</strong> without confirmation because the following SQL view(s) depend on it:
              </p>
              <div class="confirm-dialog-banner" style="background:rgba(245, 158, 11, 0.08); border:1px solid rgba(245, 158, 11, 0.28); padding:0.75rem 0.9rem; border-radius:6px;">
                <ul style="margin:0; padding-left:1.2rem; display:flex; flex-direction:column; gap:0.25rem;">
                  ${viewsListHtml}
                </ul>
              </div>
              <label style="display:flex; align-items:flex-start; gap:0.55rem; font-size:13px; cursor:pointer; color:var(--text-main, #cbd5e1);">
                <input type="checkbox" id="confirm-patch-cascade-views" style="margin-top:3px;">
                <span>
                  <strong>${cascadeLabel}</strong><br>
                  <span style="font-size:11.5px; opacity:0.8;">${cascadeHint} Leave unchecked to apply only to <code>${safeTarget}</code> (<code>force=true</code>).</span>
                </span>
              </label>
            </div>
            <div class="modal-footer" style="padding:0.75rem 1.25rem;">
              <button class="btn btn-secondary" onclick="closeModal()">Cancel</button>
              <button class="btn btn-danger" id="btn-confirm-view-dep-proceed">
                Proceed Anyway
              </button>
            </div>
          </div>
        </div>
      `;

      const proceedBtn = document.getElementById('btn-confirm-view-dep-proceed');
      if (proceedBtn) {
        proceedBtn.addEventListener('click', () => {
          const cascade = Boolean(document.getElementById('confirm-patch-cascade-views')?.checked);
          closeModal();
          if (typeof onConfirm === 'function') {
            onConfirm({ force: true, cascade });
          }
        });
      }

      focusFirstModalField(modal);
    }

    // Delete Collection Modal
    function openDeleteCollectionModal(colName) {
      const col = state.collections.find(c => c.name === colName) || { name: colName };
      const safeColName = typeof escapeHtml === 'function' ? escapeHtml(col.name) : col.name;
      const modal = document.getElementById('modal-root');
      modal.innerHTML = `
        <div class="modal-backdrop" onclick="if(event.target===this)closeModal()">
          <div class="modal confirm-dialog" style="max-width:440px;">
            <div class="modal-header" style="border-bottom-color:rgba(239, 68, 68, 0.2);">
              <div style="display:flex; align-items:center; gap:0.5rem;">
                <span style="font-size:18px;">⚠️</span>
                <h2 class="modal-title danger" style="font-size:16px;">Delete Collection</h2>
              </div>
              <button class="btn btn-secondary btn-sm" onclick="closeModal()">✕</button>
            </div>
            <div class="modal-body" style="padding:1.25rem; display:flex; flex-direction:column; gap:1rem;">
              <p style="font-size:13px; color:var(--text-main, #cbd5e1); line-height:1.5; margin:0;">
                Are you sure you want to permanently delete the collection <strong style="color: var(--text-heading); font-family:var(--font-mono);">${safeColName}</strong>?
              </p>
              <div class="confirm-dialog-banner danger">
                This will drop the SQLite table <strong style="font-family:var(--font-mono);">${safeColName}</strong>, remove all schema definitions, and permanently erase all stored records and file assets.
              </div>
              <div class="form-group" style="margin:0;">
                <label class="form-label" style="font-size:12px;">Type <strong>${safeColName}</strong> to confirm:</label>
                <input type="text" class="form-input" id="confirm-delete-col-input" placeholder="${safeColName}" autofocus>
              </div>
            </div>
            <div class="modal-footer" style="padding:0.75rem 1.25rem;">
              <button class="btn btn-secondary" onclick="closeModal()">Cancel</button>
              <button class="btn btn-danger" id="btn-confirm-delete-col" disabled>
                Delete Permanently
              </button>
            </div>
          </div>
        </div>
      `;

      const input = document.getElementById('confirm-delete-col-input');
      const btn = document.getElementById('btn-confirm-delete-col');
      if (input && btn) {
        input.addEventListener('input', () => {
          btn.disabled = (input.value.trim() !== col.name);
        });
        input.addEventListener('keydown', (e) => {
          const currentBtn = document.getElementById('btn-confirm-delete-col');
          if (e.key === 'Enter' && input.value.trim() === col.name && currentBtn && !currentBtn.disabled) {
            currentBtn.click();
          }
        });
        btn.onclick = () => {
          submitDeleteCollection(col.name, false, false);
        };
      }

      focusFirstModalField(modal);
    }

    async function submitDeleteCollection(colName, force = false, cascade = false) {
      const btn = document.getElementById('btn-confirm-delete-col');
      if (btn) {
        btn.disabled = true;
        btn.innerHTML = `
          <div style="width:12px; height:12px; border:2px solid #ffffff; border-top-color:transparent; border-radius:50%; animation:spin 0.6s linear infinite; display:inline-block; margin-right:4px;"></div>
          <span>Deleting...</span>
        `;
      }

      try {
        const query = buildForceCascadeQuery(force, cascade);
        await api('/api/collections/' + encodeURIComponent(colName) + query, {
          method: 'DELETE',
        });

        toast(`Collection '${colName}' deleted successfully`, 'success');
        closeModal();

        if (state.activeCollection?.name === colName) {
          state.activeCollection = null;
        }

        await loadCollections();
        selectNav('home');
      } catch (err) {
        const conflict = err && err.status === 409 && err.data && err.data.data && err.data.data.code === 'VIEW_DEPENDENCY_CONFLICT'
          ? err.data.data
          : null;
        const modalBody = document.querySelector('#modal-root .modal-body');

        if (conflict && !force && modalBody) {
          document.getElementById('delete-col-dep-warning')?.remove();
          const depViews = Array.isArray(conflict.dependentViews) ? conflict.dependentViews : [];
          const viewsListHtml = depViews.map(v => {
            const safeName = typeof escapeHtml === 'function' ? escapeHtml(v) : String(v);
            return `<li style="font-family:var(--font-mono); font-size:12px;">${safeName}</li>`;
          }).join('');

          const warningEl = document.createElement('div');
          warningEl.id = 'delete-col-dep-warning';
          warningEl.style.cssText = 'background:rgba(245, 158, 11, 0.08); border:1px solid rgba(245, 158, 11, 0.35); border-radius:6px; padding:0.75rem 0.9rem; display:flex; flex-direction:column; gap:0.5rem;';
          warningEl.innerHTML = `
            <div style="font-size:12.5px; font-weight:600; color:#f59e0b;">
              ⚠️ Dependent SQL Views Detected
            </div>
            <ul style="margin:0; padding-left:1.15rem; display:flex; flex-direction:column; gap:0.2rem;">
              ${viewsListHtml}
            </ul>
            <label style="display:flex; align-items:flex-start; gap:0.5rem; font-size:12.5px; cursor:pointer; color:var(--text-main, #cbd5e1); margin-top:0.2rem;">
              <input type="checkbox" id="confirm-delete-cascade-views" style="margin-top:2px;">
              <span>Also cascade-delete dependent views (<code>cascade=true</code>). Leave unchecked to delete only the target.</span>
            </label>
          `;
          modalBody.appendChild(warningEl);

          if (btn) {
            btn.disabled = false;
            btn.textContent = 'Force Delete';
            btn.onclick = () => {
              const cascadeChecked = Boolean(document.getElementById('confirm-delete-cascade-views')?.checked);
              submitDeleteCollection(colName, true, cascadeChecked);
            };
          }
          return;
        }

        toast(`Failed to delete collection: ${err.message || String(err)}`, 'error');
        if (btn) {
          btn.disabled = false;
          btn.innerHTML = force ? 'Force Delete' : 'Delete Permanently';
        }
      }
    }

    // Expose helpers on window for browser event handlers & tests
    if (typeof window !== 'undefined') {
      window.closeModal = closeModal;
      window.openNewRecordModal = openNewRecordModal;
      window.submitNewRecord = submitNewRecord;
      window.editRecord = editRecord;
      window.submitEditRecord = submitEditRecord;
      window.deleteRecord = deleteRecord;
      window.openNewCollectionModal = openNewCollectionModal;
      window.toggleNewCollectionViewQuery = toggleNewCollectionViewQuery;
      window.openImportJsonModal = openImportJsonModal;
      window.submitNewCollection = submitNewCollection;
      window.openImportModal = openImportModal;
      window.openMockDataModal = openMockDataModal;
      window.openTemplatesModal = openTemplatesModal;
      window.openApplyTemplateConfirmModal = openApplyTemplateConfirmModal;
      window.openDeleteCollectionModal = openDeleteCollectionModal;
      window.submitDeleteCollection = submitDeleteCollection;
      window.openViewDependencyConfirmModal = openViewDependencyConfirmModal;
      window.buildForceCascadeQuery = buildForceCascadeQuery;
      window.handleToggleChange = handleToggleChange;
      window.validateJsonField = validateJsonField;
      window.formatJsonField = formatJsonField;
      window.formatForDatetimeLocal = formatForDatetimeLocal;
      window.focusFirstModalField = focusFirstModalField;
      window.submitActiveModal = submitActiveModal;
      window.handleModalKeyDown = handleModalKeyDown;
    }


