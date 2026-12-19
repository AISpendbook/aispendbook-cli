/**
 * The machine id sent with capacity samples and heartbeats, so several machines (or proxies) of one
 * deployment add up on the server instead of overwriting each other's minutes.
 *
 * It is SHA-256 of a random install id (created once, kept 0600 in the local state directory) and the
 * deployment id, cut to MACHINE_ID_HEX hex characters: stable for this install and deployment, different
 * per deployment, and it names no host, user or address. The same install id gives the same machine id
 * on every sync, so a resend replaces the minutes it sent before.
 */
import { createHash, randomBytes } from "node:crypto";

export const MACHINE_ID_HEX = 24;
const INSTALL_ID_BYTES = 16;

export function newInstallId(): string {
  return randomBytes(INSTALL_ID_BYTES).toString("hex");
}

export function machineId(installId: string, deployment: string): string {
  return `m_${createHash("sha256").update(`${installId}\u0000${deployment}`).digest("hex").slice(0, MACHINE_ID_HEX)}`;
}
