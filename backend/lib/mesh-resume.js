import fs from 'node:fs';
import path from 'node:path';

const MAX_ENTRIES = 500;

function normalizeTitleKey(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/\.[a-z0-9]{2,4}$/i, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export class MeshResumeStore {
  constructor(dataDir, { getLocalDevice = null } = {}) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, 'mesh-resume.json');
    this.getLocalDevice = getLocalDevice;
    this.entries = new Map(); // itemKey -> entry
    this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (Array.isArray(raw)) {
        for (const item of raw) {
          if (item && typeof item.itemKey === 'string') {
            this.entries.set(item.itemKey, item);
          }
        }
      }
    } catch {}
  }

  save() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const list = this.getAll().slice(0, MAX_ENTRIES);
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
      fs.renameSync(tmp, this.filePath);
    } catch {}
  }

  recordLocalProgress({ itemKey, title, positionSec, durationSec, sourceDeviceId = '' }) {
    if (!itemKey || !Number.isFinite(Number(positionSec))) return null;
    const duration = Math.max(0, Number(durationSec) || 0);
    let pos = Math.max(0, Math.round(Number(positionSec)));
    const ratio = duration > 0 ? Math.min(1, pos / duration) : 0;

    // Reset near end credits (>= 93%) so next play starts cleanly from beginning
    const completed = duration > 60 && ratio >= 0.93;
    if (completed) pos = 0;

    const local = this.getLocalDevice?.() || {};
    const entry = {
      itemKey: String(itemKey),
      titleKey: normalizeTitleKey(title),
      title: String(title || '').slice(0, 180),
      positionSec: pos,
      durationSec: duration,
      progressRatio: completed ? 1 : Number(ratio.toFixed(4)),
      completed,
      sourceDeviceId: String(sourceDeviceId || ''),
      updatedByDeviceId: local.deviceId || '',
      updatedByDeviceName: local.deviceName || '',
      updatedAt: Date.now(),
    };

    this.entries.set(entry.itemKey, entry);
    this._trim();
    this.save();
    return entry;
  }

  mergeRemote(remoteEntries = []) {
    if (!Array.isArray(remoteEntries)) return [];
    const updated = [];
    for (const remote of remoteEntries) {
      if (!remote || typeof remote.itemKey !== 'string' || !Number.isFinite(Number(remote.updatedAt))) continue;
      const existing = this.entries.get(remote.itemKey);
      if (!existing || Number(remote.updatedAt) > Number(existing.updatedAt || 0)) {
        const clean = {
          itemKey: String(remote.itemKey).slice(0, 64),
          titleKey: normalizeTitleKey(remote.title || remote.titleKey),
          title: String(remote.title || '').slice(0, 180),
          positionSec: Math.max(0, Math.round(Number(remote.positionSec) || 0)),
          durationSec: Math.max(0, Math.round(Number(remote.durationSec) || 0)),
          progressRatio: Math.max(0, Math.min(1, Number(remote.progressRatio) || 0)),
          completed: Boolean(remote.completed),
          sourceDeviceId: String(remote.sourceDeviceId || '').slice(0, 64),
          updatedByDeviceId: String(remote.updatedByDeviceId || '').slice(0, 64),
          updatedByDeviceName: String(remote.updatedByDeviceName || '').slice(0, 48),
          updatedAt: Number(remote.updatedAt),
        };
        this.entries.set(clean.itemKey, clean);
        updated.push(clean);
      }
    }
    if (updated.length > 0) {
      this._trim();
      this.save();
    }
    return updated;
  }

  get(itemKey) {
    return this.entries.get(itemKey) || null;
  }

  findByTitle(title) {
    const key = normalizeTitleKey(title);
    if (!key) return null;
    let best = null;
    for (const entry of this.entries.values()) {
      if (entry.titleKey === key) {
        if (!best || (entry.updatedAt || 0) > (best.updatedAt || 0)) best = entry;
      }
    }
    return best;
  }

  getAll() {
    return Array.from(this.entries.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  _trim() {
    if (this.entries.size <= MAX_ENTRIES) return;
    const sorted = this.getAll();
    this.entries = new Map(sorted.slice(0, MAX_ENTRIES).map((e) => [e.itemKey, e]));
  }
}
