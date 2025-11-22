// Logic for the admin configuration page.  This file implements
// loading and editing of homepage configuration, including the
// headline image and the sample image gallery.  All changes are
// persisted through REST API calls to the Node backend.

window.addEventListener('DOMContentLoaded', () => {
  const headPreview = document.getElementById('admin-head-preview');
  const headFileInput = document.getElementById('head-file');
  const btnUploadHead = document.getElementById('btn-upload-head');
  const samplesContainer = document.getElementById('admin-samples');
  const sampleFilesInput = document.getElementById('sample-files');
  const btnUploadSamples = document.getElementById('btn-upload-samples');

  // New admin elements for engines, login, notes and stats
  const imageEngineSelect = document.getElementById('image-engine-select');
  const imageEngineConfig = document.getElementById('image-engine-config');
  const btnSaveImageEngine = document.getElementById('btn-save-image-engine');
  const textEngineSelect = document.getElementById('text-engine-select');
  const textEngineConfig = document.getElementById('text-engine-config');
  const btnSaveTextEngine = document.getElementById('btn-save-text-engine');
  const loginProtectedCheckbox = document.getElementById('login-protected-checkbox');
  const btnSaveLoginProtected = document.getElementById('btn-save-login-protected');
  const globalNotesList = document.getElementById('global-notes-list');
  const noteIdInput = document.getElementById('note-id');
  const noteDateInput = document.getElementById('note-date');
  const noteOrderInput = document.getElementById('note-order');
  const noteTextInput = document.getElementById('note-text');
  const noteImageFile = document.getElementById('note-image-file');
  const noteImageUrlInput = document.getElementById('note-image-url');
  const btnUploadNoteImage = document.getElementById('btn-upload-note-image');
  const btnSaveNote = document.getElementById('btn-save-note');
  const btnCancelNote = document.getElementById('btn-cancel-note');
  const statsSummary = document.getElementById('stats-summary');
  const statsTableBody = document.querySelector('#stats-table tbody');

  // Load config and populate the page
  function loadConfig() {
    fetch('/api/config')
      .then((res) => res.json())
      .then((config) => {
        renderHeadImage(config.head_image);
        renderSamples(config.sample_images || []);
        // load login protection into checkbox if present
        if (loginProtectedCheckbox) {
          loginProtectedCheckbox.checked = !!config.login_protected;
        }
      })
      .catch((err) => {
        console.error('Failed to load config', err);
      });
  }

  function renderHeadImage(src) {
    headPreview.innerHTML = '';
    if (src) {
      const img = document.createElement('img');
      img.src = src;
      img.alt = '头图';
      headPreview.appendChild(img);
    }
  }

  function renderSamples(samples) {
    samplesContainer.innerHTML = '';
    samples.forEach((src) => {
      const filename = src.split('/').pop();
      const item = document.createElement('div');
      item.className = 'admin-sample-item';
      const img = document.createElement('img');
      img.src = src;
      img.alt = '示意图';
      const btnRemove = document.createElement('button');
      btnRemove.className = 'admin-sample-remove';
      btnRemove.textContent = '×';
      btnRemove.dataset.filename = filename;
      btnRemove.addEventListener('click', () => deleteSample(filename));
      item.appendChild(img);
      item.appendChild(btnRemove);
      samplesContainer.appendChild(item);
    });
  }

  function deleteSample(filename) {
    fetch(`/api/sample/${encodeURIComponent(filename)}`, {
      method: 'DELETE',
    })
      .then((res) => {
        if (!res.ok) throw new Error('删除失败');
        return res.json();
      })
      .then(({ sample_images }) => {
        renderSamples(sample_images);
      })
      .catch((err) => {
        console.error(err);
        alert('删除失败');
      });
  }

  // Upload head image
  if (btnUploadHead) {
    btnUploadHead.addEventListener('click', () => {
      const file = headFileInput.files && headFileInput.files[0];
      if (!file) {
        alert('请选择图片');
        return;
      }
      const formData = new FormData();
      formData.append('head_image', file);
      fetch('/api/upload-head', {
        method: 'POST',
        body: formData,
      })
        .then((res) => {
          if (!res.ok) throw new Error('上传失败');
          return res.json();
        })
        .then(({ head_image }) => {
          renderHeadImage(head_image);
          headFileInput.value = '';
          alert('头图已更新');
        })
        .catch((err) => {
          console.error(err);
          alert('上传失败');
        });
    });
  }

  // Upload sample images
  if (btnUploadSamples) {
    btnUploadSamples.addEventListener('click', () => {
      const files = sampleFilesInput.files ? Array.from(sampleFilesInput.files) : [];
      if (!files.length) {
        alert('请选择图片');
        return;
      }
      const formData = new FormData();
      files.forEach((file) => formData.append('samples', file));
      fetch('/api/upload-samples', {
        method: 'POST',
        body: formData,
      })
        .then((res) => {
          if (!res.ok) throw new Error('上传失败');
          return res.json();
        })
        .then(({ sample_images }) => {
          renderSamples(sample_images);
          sampleFilesInput.value = '';
          alert('示意图已更新');
        })
        .catch((err) => {
          console.error(err);
          alert('上传失败');
        });
    });
  }

  loadConfig();

  // ================== Engine Configuration ==================
  function loadImageEngine() {
    fetch('/api/config/image-engine')
      .then((res) => res.json())
      .then((cfg) => {
        if (imageEngineSelect) {
          imageEngineSelect.value = cfg.engine || 'local';
        }
        if (imageEngineConfig) {
          imageEngineConfig.value = JSON.stringify(cfg.config || {}, null, 2);
        }
      })
      .catch((err) => {
        console.error('Failed to load image engine config', err);
      });
  }
  function saveImageEngine() {
    if (!imageEngineSelect) return;
    const engine = imageEngineSelect.value;
    let cfgObj = {};
    try {
      cfgObj = imageEngineConfig.value ? JSON.parse(imageEngineConfig.value) : {};
    } catch (e) {
      alert('图片引擎配置不是有效的 JSON');
      return;
    }
    fetch('/api/config/image-engine', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ engine, config: cfgObj }),
    })
      .then((res) => {
        if (!res.ok) throw new Error('保存失败');
        return res.json();
      })
      .then(() => {
        alert('图片引擎配置已保存');
      })
      .catch((err) => {
        console.error(err);
        alert('保存失败');
      });
  }

  function loadTextEngine() {
    fetch('/api/config/text-engine')
      .then((res) => res.json())
      .then((cfg) => {
        if (textEngineSelect) {
          textEngineSelect.value = cfg.engine || 'stub';
        }
        if (textEngineConfig) {
          textEngineConfig.value = JSON.stringify(cfg.config || {}, null, 2);
        }
      })
      .catch((err) => {
        console.error('Failed to load text engine config', err);
      });
  }
  function saveTextEngine() {
    if (!textEngineSelect) return;
    const engine = textEngineSelect.value;
    let cfgObj = {};
    try {
      cfgObj = textEngineConfig.value ? JSON.parse(textEngineConfig.value) : {};
    } catch (e) {
      alert('文案引擎配置不是有效的 JSON');
      return;
    }
    fetch('/api/config/text-engine', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ engine, config: cfgObj }),
    })
      .then((res) => {
        if (!res.ok) throw new Error('保存失败');
        return res.json();
      })
      .then(() => {
        alert('文案引擎配置已保存');
      })
      .catch((err) => {
        console.error(err);
        alert('保存失败');
      });
  }

  // Login protection
  function saveLoginProtection() {
    const enabled = !!loginProtectedCheckbox.checked;
    fetch('/api/config/login-protected', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    })
      .then((res) => {
        if (!res.ok) throw new Error('保存失败');
        return res.json();
      })
      .then(() => {
        alert('登录保护设置已保存');
      })
      .catch((err) => {
        console.error(err);
        alert('保存失败');
      });
  }

  // ================== Global Notes ==================
  function loadGlobalNotes() {
    fetch('/api/admin/global-notes')
      .then((res) => res.json())
      .then(({ notes }) => {
        renderGlobalNotes(notes || []);
      })
      .catch((err) => {
        console.error('Failed to load global notes', err);
      });
  }
  function renderGlobalNotes(notes) {
    globalNotesList.innerHTML = '';
    if (!notes.length) {
      const empty = document.createElement('div');
      empty.textContent = '暂无小纸条';
      globalNotesList.appendChild(empty);
      return;
    }
    notes.forEach((note) => {
      const row = document.createElement('div');
      row.className = 'admin-note-row';
      const dateSpan = document.createElement('span');
      dateSpan.textContent = note.date;
      const orderSpan = document.createElement('span');
      orderSpan.textContent = `排序:${note.ordering}`;
      const textSpan = document.createElement('span');
      textSpan.textContent = note.text ? note.text.substring(0, 20) + (note.text.length > 20 ? '...' : '') : '';
      const actions = document.createElement('span');
      actions.className = 'admin-note-actions';
      const editBtn = document.createElement('button');
      editBtn.textContent = '编辑';
      editBtn.addEventListener('click', () => editNote(note));
      const delBtn = document.createElement('button');
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', () => deleteNote(note.id));
      actions.appendChild(editBtn);
      actions.appendChild(delBtn);
      row.appendChild(dateSpan);
      row.appendChild(orderSpan);
      row.appendChild(textSpan);
      row.appendChild(actions);
      globalNotesList.appendChild(row);
    });
  }
  function clearNoteForm() {
    noteIdInput.value = '';
    noteDateInput.value = '';
    noteOrderInput.value = '0';
    noteTextInput.value = '';
    noteImageFile.value = '';
    noteImageUrlInput.value = '';
    btnCancelNote.style.display = 'none';
  }
  function editNote(note) {
    noteIdInput.value = note.id;
    noteDateInput.value = note.date;
    noteOrderInput.value = note.ordering;
    noteTextInput.value = note.text || '';
    noteImageUrlInput.value = note.image_url || '';
    btnCancelNote.style.display = 'inline-block';
    // Optionally show existing image; we skip preview here
  }
  function deleteNote(id) {
    if (!confirm('确定删除此小纸条吗？')) return;
    fetch(`/api/admin/global-notes/${id}`, {
      method: 'DELETE',
    })
      .then((res) => {
        if (!res.ok) throw new Error('删除失败');
        return res.json();
      })
      .then(() => {
        alert('已删除');
        loadGlobalNotes();
      })
      .catch((err) => {
        console.error(err);
        alert('删除失败');
      });
  }
  // Upload note image to server and store URL in hidden input
  function uploadNoteImage() {
    const file = noteImageFile.files && noteImageFile.files[0];
    if (!file) {
      alert('请选择图片');
      return;
    }
    const formData = new FormData();
    formData.append('file', file);
    fetch('/api/upload-file', {
      method: 'POST',
      body: formData,
    })
      .then((res) => {
        if (!res.ok) throw new Error('上传失败');
        return res.json();
      })
      .then(({ url }) => {
        noteImageUrlInput.value = url;
        alert('图片上传成功');
      })
      .catch((err) => {
        console.error(err);
        alert('图片上传失败');
      });
  }
  // Save or update a note
  function saveNote() {
    const id = noteIdInput.value || undefined;
    const date = noteDateInput.value;
    const ordering = parseInt(noteOrderInput.value || '0', 10);
    const text = noteTextInput.value;
    const image_url = noteImageUrlInput.value || null;
    if (!date) {
      alert('请选择日期');
      return;
    }
    fetch('/api/admin/global-notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, date, image_url, text, ordering }),
    })
      .then((res) => {
        if (!res.ok) throw new Error('保存失败');
        return res.json();
      })
      .then(() => {
        alert('保存成功');
        clearNoteForm();
        loadGlobalNotes();
      })
      .catch((err) => {
        console.error(err);
        alert('保存失败');
      });
  }

  // Cancel editing
  if (btnCancelNote) {
    btnCancelNote.addEventListener('click', () => {
      clearNoteForm();
    });
  }

  // Attach event listeners
  if (btnSaveImageEngine) {
    btnSaveImageEngine.addEventListener('click', saveImageEngine);
  }
  if (btnSaveTextEngine) {
    btnSaveTextEngine.addEventListener('click', saveTextEngine);
  }
  if (btnSaveLoginProtected) {
    btnSaveLoginProtected.addEventListener('click', saveLoginProtection);
  }
  if (btnUploadNoteImage) {
    btnUploadNoteImage.addEventListener('click', uploadNoteImage);
  }
  if (btnSaveNote) {
    btnSaveNote.addEventListener('click', saveNote);
  }

  // ================== Stats ==================
  function loadStats() {
    fetch('/api/admin/stats')
      .then((res) => res.json())
      .then((stats) => {
        renderStats(stats);
      })
      .catch((err) => {
        console.error('Failed to load stats', err);
      });
  }
  function renderStats(stats) {
    if (!stats) return;
    // Summary
    if (statsSummary) {
      statsSummary.innerHTML = '';
      const totalUsers = document.createElement('div');
      totalUsers.textContent = `总用户数：${stats.total_users}`;
      const totalTasks = document.createElement('div');
      totalTasks.textContent = `总出图任务数：${stats.total_tasks}`;
      const avgTasks = document.createElement('div');
      avgTasks.textContent = `平均每用户总出图数：${stats.avg_tasks_per_user.toFixed(2)}`;
      const avgLogin = document.createElement('div');
      avgLogin.textContent = `平均每用户总登录天数：${stats.avg_login_days_per_user.toFixed(2)}`;
      statsSummary.appendChild(totalUsers);
      statsSummary.appendChild(totalTasks);
      statsSummary.appendChild(avgTasks);
      statsSummary.appendChild(avgLogin);
    }
    // Table
    if (statsTableBody) {
      statsTableBody.innerHTML = '';
      const map = {};
      (stats.daily_logins || []).forEach((row) => {
        map[row.date] = map[row.date] || { date: row.date, logins: 0, tasks: 0 };
        map[row.date].logins = row.count;
      });
      (stats.daily_tasks || []).forEach((row) => {
        map[row.date] = map[row.date] || { date: row.date, logins: 0, tasks: 0 };
        map[row.date].tasks = row.count;
      });
      const dates = Object.keys(map).sort((a, b) => (a < b ? 1 : -1));
      dates.forEach((d) => {
        const row = map[d];
        const tr = document.createElement('tr');
        const td1 = document.createElement('td');
        td1.textContent = d;
        const td2 = document.createElement('td');
        td2.textContent = row.logins;
        const td3 = document.createElement('td');
        td3.textContent = row.tasks;
        tr.appendChild(td1);
        tr.appendChild(td2);
        tr.appendChild(td3);
        statsTableBody.appendChild(tr);
      });
    }
  }

  // Initial load of new sections
  loadImageEngine();
  loadTextEngine();
  loadGlobalNotes();
  loadStats();
});