import { isMobilePlatform } from "../utils/platform.js";

export const AVAK_SESSION_LOCK_KEY = "avak:active-session-lock";

export const AVAK_STOP_SIGNAL_KEY = "avak:remote-stop-signal";

export const AVAK_LOCK_TTL_MS = 12000;

export class CrossVaultCoordinator {
  constructor(app, onRemoteStop) {
    this.app = app;
    this.onRemoteStop = onRemoteStop;
    this.instanceId = `avak-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.vaultName = app?.vault?.getName?.() || "Obsidian";
    this.activeKind = null;
    this.heartbeatId = null;
    this.channel = null;

    try {
      if (typeof BroadcastChannel !== "undefined") {
        this.channel = new BroadcastChannel("avak-vault-sync");
        this.channel.onmessage = (ev) => this.handleMessage(ev?.data);
      }
    } catch (_) {
      this.channel = null;
    }

    this.boundStorage = (ev) => {
      if (!ev || ev.key !== AVAK_STOP_SIGNAL_KEY || !ev.newValue) return;
      try {
        const msg = JSON.parse(ev.newValue);
        this.handleMessage(msg);
      } catch { /* ignored */ }
    };
    window.addEventListener("storage", this.boundStorage);
  }

  handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "stop-request" && msg.targetInstanceId === this.instanceId) {
      this.onRemoteStop?.(msg.fromVault || "");
    }
  }

  readRemoteLock() {
    try {
      if (typeof localStorage === "undefined") return null;
      const raw = localStorage.getItem(AVAK_SESSION_LOCK_KEY);
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (!data || !data.instanceId || data.instanceId === this.instanceId) return null;
      if (Date.now() - (Number(data.updatedAt) || 0) > AVAK_LOCK_TTL_MS) return null;
      return data;
    } catch (_) {
      return null;
    }
  }

  writeLock(kind) {
    try {
      if (typeof localStorage === "undefined") return;
      localStorage.setItem(
        AVAK_SESSION_LOCK_KEY,
        JSON.stringify({
          instanceId: this.instanceId,
          vaultName: this.vaultName,
          kind,
          updatedAt: Date.now(),
        })
      );
    } catch { /* ignored */ }
  }

  clearLockIfOwned() {
    try {
      if (typeof localStorage === "undefined") return;
      const raw = localStorage.getItem(AVAK_SESSION_LOCK_KEY);
      if (!raw) return;
      const data = JSON.parse(raw);
      if (data && data.instanceId === this.instanceId) {
        localStorage.removeItem(AVAK_SESSION_LOCK_KEY);
      }
    } catch { /* ignored */ }
  }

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

  async requestRemoteStop(remoteLock) {
    if (!remoteLock?.instanceId) return;
    const payload = {
      type: "stop-request",
      targetInstanceId: remoteLock.instanceId,
      fromVault: this.vaultName,
      ts: Date.now(),
    };
    try { this.channel?.postMessage(payload); } catch { /* ignored */ }
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(AVAK_STOP_SIGNAL_KEY, JSON.stringify(payload));
      }
    } catch { /* ignored */ }

    // Wait up to 900ms for the other vault to release its lock
    for (let i = 0; i < 9; i++) {
      await new Promise((r) => window.setTimeout(r, 100));
      const cur = this.readRemoteLock();
      if (!cur || cur.instanceId !== remoteLock.instanceId) break;
    }
  }

  dispose() {
    this.markIdle();
    window.removeEventListener("storage", this.boundStorage);
    if (this.channel) {
      try { this.channel.close(); } catch { /* ignored */ }
      this.channel = null;
    }
  }
}
