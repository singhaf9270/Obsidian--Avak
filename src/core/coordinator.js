import { isMobilePlatform } from "../utils/platform.js";

export const AVAK_SESSION_LOCK_KEY = "avak:active-session-lock";

export const AVAK_STOP_SIGNAL_KEY = "avak:remote-stop-signal";

export const AVAK_LOCK_TTL_MS = 12000;

export class CrossVaultCoordinator {
  /** @param {ObsidianApp | null | undefined} app
   * @param {(fromVault: string) => void} [onRemoteStop] */
  constructor(app, onRemoteStop) {
    this.app = app;
    this.onRemoteStop = onRemoteStop;
    this.instanceId = `avak-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.vaultName = app?.vault?.getName?.() || "Obsidian";
    /** @type {string | null} */
    this.activeKind = null;
    /** @type {number | null} */
    this.heartbeatId = null;
    /** @type {BroadcastChannel | null} */
    this.channel = null;
    /** @type {Map<string, AvakRemoteLock>} */
    this.remoteLocks = new Map();

    try {
      if (typeof BroadcastChannel !== "undefined") {
        this.channel = new BroadcastChannel("avak-vault-sync");
        this.channel.onmessage = (ev) => {
          const rawData = /** @type {unknown} */ (ev?.data);
          this.handleMessage(/** @type {AvakCoordinatorMessage} */ (rawData));
        };
        this.channel.postMessage({
          type: "lock-query",
          fromInstanceId: this.instanceId,
        });
      }
    } catch {
      this.channel = null;
    }
  }

  /** @param {AvakCoordinatorMessage | null | undefined} msg */
  handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "stop-request" && msg.targetInstanceId === this.instanceId) {
      this.onRemoteStop?.(msg.fromVault || "");
      return;
    }
    if (msg.type === "lock-active" && msg.instanceId && msg.instanceId !== this.instanceId) {
      this.remoteLocks.set(msg.instanceId, {
        instanceId: msg.instanceId,
        vaultName: msg.vaultName || "Obsidian",
        kind: msg.kind || "live",
        updatedAt: Number(msg.updatedAt) || Date.now(),
      });
      return;
    }
    if (msg.type === "lock-release" && msg.instanceId) {
      this.remoteLocks.delete(msg.instanceId);
      return;
    }
    if (msg.type === "lock-query" && msg.fromInstanceId !== this.instanceId && this.activeKind) {
      this.writeLock(this.activeKind);
    }
  }

  /** @returns {AvakRemoteLock | null} */
  readRemoteLock() {
    const now = Date.now();
    for (const [id, data] of this.remoteLocks.entries()) {
      if (!data || id === this.instanceId || now - (Number(data.updatedAt) || 0) > AVAK_LOCK_TTL_MS) {
        this.remoteLocks.delete(id);
        continue;
      }
      return data;
    }
    return null;
  }

  /** @param {string} kind */
  writeLock(kind) {
    try {
      this.channel?.postMessage({
        type: "lock-active",
        instanceId: this.instanceId,
        vaultName: this.vaultName,
        kind,
        updatedAt: Date.now(),
      });
    } catch { /* ignored */ }
  }

  clearLockIfOwned() {
    try {
      this.channel?.postMessage({
        type: "lock-release",
        instanceId: this.instanceId,
      });
    } catch { /* ignored */ }
  }

  /** @param {string} kind */
  markActive(kind) {
    this.activeKind = kind;
    if (isMobilePlatform()) return;
    this.writeLock(kind);
    if (this.heartbeatId !== null) window.clearInterval(this.heartbeatId);
    this.heartbeatId = window.setInterval(() => {
      if (this.activeKind) this.writeLock(this.activeKind);
    }, 6000);
  }

  markIdle() {
    this.activeKind = null;
    if (this.heartbeatId !== null) {
      window.clearInterval(this.heartbeatId);
      this.heartbeatId = null;
    }
    this.clearLockIfOwned();
  }

  /** @param {AvakRemoteLock | null | undefined} remoteLock */
  async requestRemoteStop(remoteLock) {
    if (!remoteLock?.instanceId) return;
    const payload = {
      type: "stop-request",
      targetInstanceId: remoteLock.instanceId,
      fromVault: this.vaultName,
      ts: Date.now(),
    };
    try { this.channel?.postMessage(payload); } catch { /* ignored */ }

    // Wait up to 900ms for the other vault to release its lock
    for (let i = 0; i < 9; i++) {
      await new Promise((r) => window.setTimeout(r, 100));
      const cur = this.readRemoteLock();
      if (!cur || cur.instanceId !== remoteLock.instanceId) break;
    }
  }

  dispose() {
    this.markIdle();
    this.remoteLocks.clear();
    if (this.channel) {
      try { this.channel.close(); } catch { /* ignored */ }
      this.channel = null;
    }
  }
}
