import { whoami } from "./envelope.ts";
import { checkHealth, listRemotePeers, listRemoteSessions } from "./mailbox.ts";
import { buildRequestId, findLiveRemoteServe, remoteRpc } from "./remote.ts";
import type { SessionOutput } from "./run.ts";
import { failure } from "./state.ts";

export type PeerSessionEntry = {
  handle: string;
  kind: string;
  state: string;
  stale: boolean;
};

export type PeerDeviceEntry = {
  deviceId: string;
  label: string | null;
  tfSessions: PeerSessionEntry[];
  casmHandles: string[];
};

export async function peers(
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 10_000,
): Promise<PeerDeviceEntry[]> {
  const health = await checkHealth(env, timeoutMs);
  if (!health.ok) throw failure(7, health.reason);

  const [peerList, remoteSessions] = await Promise.all([
    listRemotePeers(env, timeoutMs),
    listRemoteSessions(env, timeoutMs),
  ]);

  const byDevice = new Map<string, PeerDeviceEntry>();
  const ensureDevice = (deviceId: string, label: string | null = null): PeerDeviceEntry => {
    let entry = byDevice.get(deviceId);
    if (!entry) {
      entry = { deviceId, label, tfSessions: [], casmHandles: [] };
      byDevice.set(deviceId, entry);
    } else if (entry.label === null && label !== null) {
      entry.label = label;
    }
    return entry;
  };

  for (const dir of remoteSessions.devices) {
    ensureDevice(dir.deviceId, dir.label || null);
  }
  for (const peer of peerList.peers) {
    const label =
      typeof peer.certificate?.label === "string" && peer.certificate.label !== ""
        ? peer.certificate.label
        : null;
    ensureDevice(peer.deviceId, label);
  }
  for (const session of remoteSessions.items) {
    const entry = ensureDevice(session.deviceId);
    entry.tfSessions.push({
      handle: `${session.deviceId}/tf:${session.sessionId}`,
      kind: session.harness.kind,
      state: session.state,
      stale: session.stale,
    });
  }

  const from = whoami(env) ?? "unknown";
  const depth = Number(env.CASM_DEPTH ?? "0");
  const safeDepth = Number.isSafeInteger(depth) && depth >= 0 ? depth : 0;

  for (const entry of byDevice.values()) {
    const liveServe = await findLiveRemoteServe(entry.deviceId, env, timeoutMs).catch(() => null);
    if (liveServe === null) continue;
    try {
      const reply = await remoteRpc(
        entry.deviceId,
        {
          protocol: 1,
          requestId: buildRequestId(),
          op: "list",
          deadline: Date.now() + 5000,
          from,
          depth: safeDepth,
        },
        5,
        env,
        timeoutMs,
      );
      if (!reply.timedOut && reply.response.ok && Array.isArray(reply.response.result)) {
        entry.casmHandles = (reply.response.result as SessionOutput[]).map(
          (item) => `${entry.deviceId}/${item.handle}`,
        );
      }
    } catch {
      // Degrade gracefully to tf: handles when remote casm serve list fails.
    }
  }

  return [...byDevice.values()];
}
