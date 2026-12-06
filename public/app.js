'use strict';

(function () {
  const $ = (id) => document.getElementById(id);
  const state = { status: '', q: '' };

  // ---------- API ----------
  async function api(method, url, body) {
    const res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  // ---------- helpers ----------
  function todayISO() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text; // textContent => no XSS
    return node;
  }

  function dueChip(task) {
    if (!task.due) return null;
    const today = todayISO();
    const chip = el('span', 'chip due', '📅 ' + task.due);
    if (!task.done && task.due < today) {
      chip.classList.add('overdue');
      chip.textContent = '⚠ overdue · ' + task.due;
    } else if (!task.done && task.due === today) {
      chip.classList.add('today');
      chip.textContent = '⏰ due today';
    }
    return chip;
  }

  // ---------- render ----------
  function renderTask(task) {
    const li = el('li', `item p-${task.priority}${task.done ? ' done' : ''}`);

    const check = el('input', 'check');
    check.type = 'checkbox';
    check.checked = task.done;
    check.setAttribute('aria-label', `Mark "${task.title}" as ${task.done ? 'not done' : 'done'}`);
    check.addEventListener('change', () => mutate(() => api('PATCH', `/api/tasks/${task.id}`, { done: check.checked })));

    const body = el('div', 'body');
    const title = el('div', 'title', task.title);
    const meta = el('div', 'meta');
    meta.appendChild(el('span', `chip prio ${task.priority}`, task.priority));
    const due = dueChip(task);
    if (due) meta.appendChild(due);
    task.tags.forEach((t) => meta.appendChild(el('span', 'chip', '#' + t)));
    body.append(title, meta);

    const actions = el('div', 'actions');
    const edit = el('button', 'edit', '✎');
    edit.type = 'button';
    edit.title = 'Edit title';
    edit.setAttribute('aria-label', 'Edit task');
    edit.addEventListener('click', () => startEdit(task, title));
    const del = el('button', 'del', '✕');
    del.type = 'button';
    del.title = 'Delete';
    del.setAttribute('aria-label', 'Delete task');
    del.addEventListener('click', () => mutate(() => api('DELETE', `/api/tasks/${task.id}`)));
    actions.append(edit, del);

    li.append(check, body, actions);
    return li;
  }

  function startEdit(task, titleEl) {
    const input = el('input', 'edit-input');
    input.type = 'text';
    input.value = task.title;
    input.maxLength = 140;
    titleEl.replaceWith(input);
    input.focus();
    input.select();
    let finished = false;
    const finish = async (save) => {
      if (finished) return;
      finished = true;
      const next = input.value.trim();
      if (save && next && next !== task.title) {
        await mutate(() => api('PATCH', `/api/tasks/${task.id}`, { title: next }));
      } else {
        await refresh();
      }
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') finish(true);
      if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
  }

  function renderStats(s) {
    $('statDone').textContent = s.done;
    $('statTotal').textContent = s.total;
    $('statActive').textContent = s.active;
    $('statToday').textContent = s.dueToday;
    $('statOverdue').textContent = s.overdue;
    $('ringText').textContent = s.completionRate + '%';
    $('ring').style.setProperty('--pct', s.completionRate);
    $('greeting').textContent =
      s.total > 0 && s.active === 0
        ? 'All clear. Nice work! 🎉'
        : s.overdue > 0
          ? `${s.overdue} task${s.overdue > 1 ? 's' : ''} need attention.`
          : 'Ship the day.';
  }

  async function refresh() {
    const params = new URLSearchParams();
    if (state.status) params.set('status', state.status);
    if (state.q) params.set('q', state.q);
    const [{ tasks }, stats] = await Promise.all([api('GET', '/api/tasks?' + params), api('GET', '/api/stats')]);
    const list = $('list');
    list.replaceChildren(...tasks.map(renderTask));
    $('empty').hidden = tasks.length > 0;
    renderStats(stats);
  }

  async function mutate(fn) {
    try {
      await fn();
    } catch (err) {
      showError(err.message);
    }
    await refresh();
  }

  function showError(msg) {
    const box = $('formError');
    box.textContent = msg;
    box.hidden = !msg;
  }

  // ---------- events ----------
  $('addForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    showError('');
    const tags = $('tags').value.split(',').map((t) => t.trim()).filter(Boolean);
    try {
      await api('POST', '/api/tasks', {
        title: $('title').value,
        priority: $('priority').value,
        due: $('due').value || null,
        tags,
      });
      $('title').value = '';
      $('tags').value = '';
      $('due').value = '';
      $('title').focus();
      await refresh();
    } catch (err) {
      showError(err.message);
    }
  });

  document.querySelectorAll('.tab').forEach((btn) =>
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.status = btn.dataset.status;
      refresh();
    })
  );

  let timer;
  $('search').addEventListener('input', (e) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      state.q = e.target.value.trim();
      refresh();
    }, 200);
  });

  $('clear').addEventListener('click', () => mutate(() => api('DELETE', '/api/tasks?completed=true')));

  document.addEventListener('keydown', (e) => {
    const tag = document.activeElement && document.activeElement.tagName;
    if (e.key === '/' && tag !== 'INPUT' && tag !== 'SELECT') {
      e.preventDefault();
      $('search').focus();
    }
  });

  // Theme (stored per browser; safe if storage is blocked)
  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
  }
  let theme;
  try {
    theme = localStorage.getItem('fb-theme');
  } catch (_) { /* ignore */ }
  if (!theme) theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  applyTheme(theme);
  $('theme').addEventListener('click', () => {
    theme = theme === 'dark' ? 'light' : 'dark';
    applyTheme(theme);
    try {
      localStorage.setItem('fb-theme', theme);
    } catch (_) { /* ignore */ }
  });

  fetch('/health')
    .then((r) => r.json())
    .then((h) => { $('version').textContent = 'v' + h.version; })
    .catch(() => {});

  refresh().catch((err) => showError(err.message));
})();
