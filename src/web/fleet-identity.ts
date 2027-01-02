import { createHash } from "node:crypto";

/** Non-secret, window-specific pseudonym. Only the relay supplies this field
 * to the receiver, from the authenticated enrollment, never a send body. */
export function fleetSender(credentialId: string, receiver: string): string {
  return createHash("sha256").update(`luban/fleet/sender/1\0${receiver}\0${credentialId}`).digest("hex");
}
