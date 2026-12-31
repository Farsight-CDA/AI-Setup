// Asks the browser for a security key. Gatepane checks everything itself, see src/passkey.blood.

import type { Challenge, ConfirmationNeeded, NewKeyChallenge } from "./types.js";

// TypeScript doesn't know this yet.
declare global {
  interface PublicKeyCredentialRequestOptions { hints?: string[] }
  interface PublicKeyCredentialCreationOptions { hints?: string[] }
}

const encode = (buffer: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const decode = (text: string) => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
const listed = (ids: string[]) => ids.map((id) => ({ type: "public-key" as const, id: decode(id) }));

async function ask<T extends AuthenticatorResponse>(run: () => Promise<Credential | null>) {
  if (!window.PublicKeyCredential) throw new Error("This browser doesn't support security keys.");
  try {
    const made = await run() as PublicKeyCredential;
    return { id: made.id, response: made.response as T };
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
    if (error.name === "InvalidStateError") throw new Error("This security key is registered already.");
    if (error.name === "NotAllowedError") throw new Error("That was cancelled or took too long. Nothing happened.");
    throw error;
  }
}

async function assertion({ challenge, rp_id, keys = [] }: Challenge & { keys?: string[] }, pin = true) {
  const { id, response } = await ask<AuthenticatorAssertionResponse>(() => navigator.credentials.get({ publicKey: {
    challenge: decode(challenge), rpId: rp_id, allowCredentials: listed(keys), userVerification: pin ? "required" : "discouraged", hints: ["security-key"], timeout: 120_000,
  } }));
  return { id, client_data: encode(response.clientDataJSON), auth_data: encode(response.authenticatorData), signature: encode(response.signature) };
}

// For the login: any key that's registered here.
export const login = (start: Challenge) => assertion(start);

// For one approval, as the value of a header. A touch is enough for that.
export const sign = async (needed: ConfirmationNeeded) => encode(new TextEncoder().encode(JSON.stringify(await assertion(needed, false))).buffer);

// Creates a key that also works without a user name, and later with just a touch.
export async function create({ challenge, rp_id, account, title, known }: NewKeyChallenge) {
  const { response } = await ask<AuthenticatorAttestationResponse>(() => navigator.credentials.create({ publicKey: {
    challenge: decode(challenge),
    rp: { id: rp_id, name: "Gatepane" },
    // The same ID each time, so that a key which is set up again replaces its old entry.
    user: { id: new TextEncoder().encode(account), name: account, displayName: title },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    authenticatorSelection: { authenticatorAttachment: "cross-platform", residentKey: "required", requireResidentKey: true, userVerification: "required" },
    excludeCredentials: listed(known),
    hints: ["security-key"],
    attestation: "none",
    extensions: { credentialProtectionPolicy: "userVerificationOptionalWithCredentialIDList" },
    timeout: 120_000,
  } }));
  return { client_data: encode(response.clientDataJSON), auth_data: encode(response.getAuthenticatorData()) };
}
