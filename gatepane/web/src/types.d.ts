// What Gatepane's API answers, the same as the structs in src/web.blood, src/admin.blood and src/login.blood. Nothing checks
// that they match.

export type Then = "allow" | "approval" | "yubikey" | "deny";

// src/web.blood

export interface ListEntry {
  id: string;
  state: string;
  service_title: string;
  summary: string;
  created_at: string;
  expires_at: string;
  note: string | null;
  // The approval needs a security key.
  strict: boolean;
}

export interface Body {
  size: number;
  content_type: string | null;
  text: string | null;
  fields: [name: string, value: string][];
  files: { name: string; content_type: string; size: number }[];
}

export interface Request {
  method: string;
  url: string;
  headers: [name: string, value: string][];
  body: Body | null;
}

export interface WantedSecret {
  fields: string[];
  asked: string[];
}

export interface Entry extends ListEntry {
  details: string;
  // One of both.
  request: Request | null;
  secret: WantedSecret | null;
}

export interface Grant {
  source: string;
  entry: string;
  name: string;
  until: string;
}

// src/admin.blood

export interface Action {
  name: string;
  text: string;
  details: string;
  // It only looks at something.
  reads: boolean;
  then: Then;
}

export interface Service {
  id: string;
  title: string;
  description: string;
  package: string;
  key: string;
  key_found: boolean;
  actions: Action[];
}

export interface Setup {
  packages: { name: string; title: string; actions: Action[] }[];
  keys: string[];
}

export interface Secret {
  source: string;
  entry: string;
  name: string;
  fields: string[];
  then: Then;
  problem: string;
}

export interface Person {
  id: string;
  title: string;
  keys: number;
  link_until: string | null;
}

export interface NewLink {
  url: string;
  until: string;
}

// src/login.blood and src/helper.blood

export interface Me {
  account: string;
  title: string;
  management: boolean;
  connects: boolean;
}

export interface Key {
  id: string;
  name: string;
  added: string;
}

export interface Challenge {
  challenge: string;
  rp_id: string;
}

export interface NewKeyChallenge extends Challenge {
  account: string;
  title: string;
  management: boolean;
  // Keys that are registered already.
  known: string[];
}

// The `error` of the answer is "confirmation_needed".
export interface ConfirmationNeeded extends Challenge {
  keys: string[];
}

export interface AppCode {
  link: string;
  expires_in: number;
}

export interface Connection {
  url: string;
  code: string;
  expires_in: number;
}
