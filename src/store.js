'use strict';

const fs = require('node:fs');
const path = require('node:path');

const PRIORITIES = ['low', 'medium', 'high'];
const MAX_TITLE = 140;
const MAX_TAGS = 5;
const MAX_TAG_LEN = 20;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
  }
}

function todayISO(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function validDate(value) {
  if (!DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/**
 * Validate and normalise user input.
 * `partial` = true for PATCH (only provided fields are checked).
 */
function clean(input, partial) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationError('Body must be a JSON object');
  }
  const out = {};

  if (!partial || 'title' in input) {
    if (typeof input.title !== 'string' || !input.title.trim()) {
      throw new ValidationError('title is required');
    }
    const title = input.title.trim();
    if (title.length > MAX_TITLE) {
      throw new ValidationError(`title must be at most ${MAX_TITLE} characters`);
    }
    out.title = title;
  }

  if ('priority' in input) {
    if (!PRIORITIES.includes(input.priority)) {
      throw new ValidationError(`priority must be one of: ${PRIORITIES.join(', ')}`);
    }
    out.priority = input.priority;
  }

  if ('due' in input) {
    if (input.due === null || input.due === '') {
      out.due = null;
    } else if (typeof input.due === 'string' && validDate(input.due)) {
      out.due = input.due;
    } else {
      throw new ValidationError('due must be a valid date in YYYY-MM-DD format or null');
    }
  }

  if ('tags' in input) {
    if (!Array.isArray(input.tags)) throw new ValidationError('tags must be an array');
    const tags = [];
    for (const raw of input.tags) {
      if (typeof raw !== 'string') throw new ValidationError('tags must be strings');
      const tag = raw.trim().toLowerCase();
      if (!tag) continue;
      if (tag.length > MAX_TAG_LEN) {
        throw new ValidationError(`each tag must be at most ${MAX_TAG_LEN} characters`);
      }
      if (!tags.includes(tag)) tags.push(tag);
    }
    if (tags.length > MAX_TAGS) throw new ValidationError(`at most ${MAX_TAGS} tags per task`);
    out.tags = tags;
  }

  if ('done' in input) {
    if (typeof input.done !== 'boolean') throw new ValidationError('done must be true or false');
    out.done = input.done;
  }

  return out;
}

class TaskStore {
  /**
   * @param {{file?: string}} [options] When `file` is given, tasks are persisted to it as JSON.
   */
  constructor(options = {}) {
    this.file = options.file || null;
    this.tasks = [];
    this.nextId = 1;
    this._load();
  }

  _load() {
    if (!this.file) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(data.tasks)) {
        this.tasks = data.tasks;
        this.nextId = Number.isInteger(data.nextId)
          ? data.nextId
          : this.tasks.reduce((m, t) => Math.max(m, t.id), 0) + 1;
      }
    } catch {
      // No file yet (or unreadable) -> start empty.
    }
  }

  _save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ nextId: this.nextId, tasks: this.tasks }));
    fs.renameSync(tmp, this.file);
  }

  list({ status, priority, q, tag } = {}) {
    let items = this.tasks;
    if (status === 'active') items = items.filter((t) => !t.done);
    if (status === 'done') items = items.filter((t) => t.done);
    if (PRIORITIES.includes(priority)) items = items.filter((t) => t.priority === priority);
    if (tag) items = items.filter((t) => t.tags.includes(String(tag).toLowerCase()));
    if (q) {
      const needle = String(q).toLowerCase();
      items = items.filter(
        (t) => t.title.toLowerCase().includes(needle) || t.tags.some((g) => g.includes(needle))
      );
    }
    const weight = { high: 0, medium: 1, low: 2 };
    return [...items].sort((a, b) => {
      if (a.done !== b.done) return a.done ? 1 : -1;
      if (weight[a.priority] !== weight[b.priority]) return weight[a.priority] - weight[b.priority];
      if (a.due && b.due) return a.due.localeCompare(b.due);
      if (a.due) return -1;
      if (b.due) return 1;
      return a.id - b.id;
    });
  }

  get(id) {
    return this.tasks.find((t) => t.id === id) || null;
  }

  create(input) {
    const data = clean(input, false);
    const task = {
      id: this.nextId++,
      title: data.title,
      priority: data.priority || 'medium',
      due: data.due || null,
      tags: data.tags || [],
      done: false,
      createdAt: new Date().toISOString(),
      completedAt: null,
    };
    this.tasks.push(task);
    this._save();
    return task;
  }

  update(id, input) {
    const task = this.get(id);
    if (!task) return null;
    const data = clean(input, true);
    if ('done' in data && data.done !== task.done) {
      task.completedAt = data.done ? new Date().toISOString() : null;
    }
    Object.assign(task, data);
    this._save();
    return task;
  }

  remove(id) {
    const idx = this.tasks.findIndex((t) => t.id === id);
    if (idx === -1) return false;
    this.tasks.splice(idx, 1);
    this._save();
    return true;
  }

  clearCompleted() {
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((t) => !t.done);
    this._save();
    return before - this.tasks.length;
  }

  stats(now = new Date()) {
    const today = todayISO(now);
    const total = this.tasks.length;
    const done = this.tasks.filter((t) => t.done).length;
    const active = total - done;
    const overdue = this.tasks.filter((t) => !t.done && t.due && t.due < today).length;
    const dueToday = this.tasks.filter((t) => !t.done && t.due === today).length;
    const byPriority = { low: 0, medium: 0, high: 0 };
    for (const t of this.tasks) if (!t.done) byPriority[t.priority] += 1;
    return {
      total,
      done,
      active,
      overdue,
      dueToday,
      completionRate: total === 0 ? 0 : Math.round((done / total) * 100),
      byPriority,
    };
  }
}

module.exports = { TaskStore, ValidationError, PRIORITIES };
