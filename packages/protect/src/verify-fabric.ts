// Verify a Mycelium transfer without trusting NoData.
//
// Two claims the Mycelium makes, each checkable here with what ships in this
// package and nothing else (no network, no NoData server, no secret):
//
//   1. "The relay carried this envelope, and NoData signed for it."
//      verifyRelayReceipt: the receipt NoData signs on every send
//      (schema nodata.shield-relay-receipt/v1). The signature must verify under
//      a key pinned in NODATA-KEYS.json, never under the key the receipt names.
//      With the opened command or file, it also checks the sender's commitment
//      (released_sha256): what you opened is what the sender filed.
//
//   2. "The decision is on BOTH organisations' chains."
//      verifyBothSides: two evidence packs, one exported by each organisation.
//      Each must verify on its own (verifyPack + pinned signer), and each must
//      hold the fabric.send decision for the same envelope, one as the sender's
//      side and one as the recipient's, with the same decision.
//
// What this does not prove, stated in FABRIC-RECEIPT-FORMAT.md: that the
// content was correct, or that no other copy exists outside the relay.
//
//   npx @nodatachat/protect@3 verify-relay-receipt receipt.json [--opened file]
//   npx @nodatachat/protect@3 verify-both-sides a-pack.json b-pack.json --blob <id>

import { createHash, webcrypto } from "node:crypto";
import { checkOrigin, contextEras, mlDsaEras, type PinnedKeys } from "./pinned-keys";
import { canonicalize, verifyPack, type CheckResult, type EvidencePack, type Receipt } from "./verify-pack";

// Local, not imported from verify-pack: verify-pack is also bundled into the
// MCP, and changing it would oblige an MCP release for nothing it uses.
async function ed25519Verify(pubkeyHex: string, signatureHex: string, data: Uint8Array): Promise<boolean> {
  const raw = Uint8Array.from(Buffer.from(pubkeyHex, "hex"));
  if (raw.length !== 32) throw new Error(`Ed25519 pubkey must be 32 bytes (got ${raw.length})`);
  const key = await webcrypto.subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);
  return webcrypto.subtle.verify({ name: "Ed25519" }, key, Uint8Array.from(Buffer.from(signatureHex, "hex")), data);
}

export const RELAY_RECEIPT_SCHEMA = "nodata.shield-relay-receipt/v1";

export interface RelayReceipt {
  payload: Record<string, unknown>;
  signature_hex: string;
  signing_pubkey_hex?: string | null;
  signing_kid?: string | null;
  signed_at?: string | null;
}

const lc = (h: unknown) => (typeof h === "string" ? h.toLowerCase() : "");
const isHex = (s: unknown, len?: number) => typeof s === "string" && /^[0-9a-f]+$/i.test(s) && (len === undefined || s.length === len);

/** The relay receipt's checks. `opened`: the bytes you opened (the canonical command or the file). */
export async function verifyRelayReceipt(raw: unknown, keys: PinnedKeys, opts: { opened?: Uint8Array | string } = {}): Promise<CheckResult[]> {
  const r = raw as RelayReceipt | null;
  const checks: CheckResult[] = [];
  const p = r?.payload;
  if (!r || typeof r !== "object" || !p || typeof p !== "object" || !isHex(r.signature_hex, 128)) {
    return [{ name: "Relay receipt shape", passed: false, detail: "Expected { payload, signature_hex (64 bytes hex) }." }];
  }
  const shapeOk = p.schema === RELAY_RECEIPT_SCHEMA && typeof p.blob_id === "string" && isHex(p.sender_kid, 16) && isHex(p.recipient_kid, 16) && isHex(p.ciphertext_sha256_hex, 64);
  checks.push({
    name: "Relay receipt shape",
    passed: shapeOk,
    detail: shapeOk
      ? `envelope ${String(p.blob_id)} · from ${String(p.sender_kid)} to ${String(p.recipient_kid)} · ciphertext sha256 ${String(p.ciphertext_sha256_hex).slice(0, 16)}…`
      : `Not a ${RELAY_RECEIPT_SCHEMA} payload (schema, blob_id, sender_kid, recipient_kid, ciphertext_sha256_hex).`,
  });

  // The signer is whichever PINNED key verifies; the key the receipt names is only a hint.
  const pinned = [
    ...keys.chain_keys.map((k) => ({ kid: k.kid, hex: lc(k.ed25519_pubkey_hex) })),
    ...keys.pack_envelope_signers.map((k) => ({ kid: k.kid, hex: lc(k.ed25519_pubkey_hex) })),
  ].filter((k) => isHex(k.hex, 64));
  const named = lc(r.signing_pubkey_hex);
  const order = [...pinned.filter((k) => k.hex === named), ...pinned.filter((k) => k.hex !== named)];
  const signed = new TextEncoder().encode(canonicalize(p));
  let signer: string | null = null;
  for (const k of order) {
    try {
      if (await ed25519Verify(k.hex, r.signature_hex, signed)) { signer = k.kid; break; }
    } catch { /* a malformed key in the file is not a signer */ }
  }
  checks.push({
    name: "Signed by NoData's published keys (NODATA-KEYS.json)",
    passed: signer !== null,
    detail: signer
      ? `Ed25519 over the canonical payload verifies under pinned key ${signer}.`
      : pinned.length === 0
        ? "The keys file pins no keys, so the signer cannot be checked."
        : "No pinned key verifies this signature. A receipt that verifies only under the key it names is not NoData's.",
  });

  checks.push(...folderChecks(p));

  if (opts.opened !== undefined) {
    const committed = typeof p.released_sha256 === "string" ? p.released_sha256.toLowerCase() : null;
    const bytes = typeof opts.opened === "string" ? new TextEncoder().encode(opts.opened) : opts.opened;
    const got = createHash("sha256").update(bytes).digest("hex");
    checks.push({
      name: "What you opened is what the sender committed to",
      passed: committed !== null && committed === got,
      detail: committed === null
        ? "This receipt carries no sender commitment (released_sha256), so the opened content cannot be tied to it."
        : committed === got
          ? `sha256 ${got.slice(0, 16)}… equals the sender's released_sha256.`
          : `sha256 of what you opened is ${got.slice(0, 16)}…; the sender committed to ${committed.slice(0, 16)}….`,
    });
  }
  return checks;
}

// ── Connection-folder membership (FABRIC-RECEIPT-FORMAT.md §3) ───────────────
// Re-implemented from the spec with node:crypto only (this package depends on
// nothing else for hashing); the product's implementation is
// @nodatachat/crypto folder-projection.ts, and a test checks the two agree.
// RFC 6962 tree: leaf = sha256(0x00 | leaf bytes), node = sha256(0x01 | l | r),
// an odd node promoted, never duplicated.

export interface FolderLeafPreimage { v: 1; ph: string; h: string; n: number; mh: string }
export interface FolderProofStep { sibling: string; sibling_is_right: boolean }
export interface FolderEvidence { root: string; leaf: FolderLeafPreimage; proof: FolderProofStep[] }

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest();
const HEX64 = /^[0-9a-f]{64}$/;

/** The leaf a file stands for in a folder projection: sha256 of its labelled fields, hex. */
export function folderLeaf(p: FolderLeafPreimage): string {
  return sha(`nodata.folder.leaf.v1|${p.ph}|${p.h}|${p.n}|${p.mh}`).toString("hex");
}

/** Climb from a hex leaf to the root along the proof. */
export function folderInclusionHolds(leaf: string, proof: FolderProofStep[], root: string): boolean {
  if (!HEX64.test(leaf) || !HEX64.test(root) || !Array.isArray(proof) || proof.length > 64) return false;
  let cur = sha(Buffer.concat([Buffer.from([0x00]), Buffer.from(leaf, "hex")]));
  for (const s of proof) {
    if (!s || !HEX64.test(s.sibling)) return false;
    const sib = Buffer.from(s.sibling, "hex");
    cur = sha(Buffer.concat([Buffer.from([0x01]), s.sibling_is_right ? cur : sib, s.sibling_is_right ? sib : cur]));
  }
  return cur.toString("hex") === root;
}

function readFolderEvidence(x: unknown): FolderEvidence | null {
  const f = x as Partial<FolderEvidence> | null;
  const l = f?.leaf as Partial<FolderLeafPreimage> | undefined;
  if (!f || typeof f.root !== "string" || !HEX64.test(f.root) || !Array.isArray(f.proof) || !l || l.v !== 1) return null;
  if (![l.ph, l.h, l.mh].every((h) => typeof h === "string" && HEX64.test(h)) || !Number.isInteger(l.n)) return null;
  return f as FolderEvidence;
}

/** The checks on a relay receipt's folder evidence, when it carries one. */
export function folderChecks(payload: Record<string, unknown>): CheckResult[] {
  if (payload.folder === undefined) return [];
  const f = readFolderEvidence(payload.folder);
  if (!f) return [{ name: "A member of the folder the receiver approved", passed: false, detail: "The receipt's folder evidence is malformed (root, leaf {v, ph, h, n, mh}, proof)." }];
  const leaf = folderLeaf(f.leaf);
  const inTree = folderInclusionHolds(leaf, f.proof, f.root);
  // The projection names ORIGINALS: an original's leaf holds its own hash; a
  // clean copy's leaf holds the hash of the original it was made from.
  const released = typeof payload.released_sha256 === "string" ? payload.released_sha256.toLowerCase() : null;
  const source = typeof payload.source_sha256 === "string" ? payload.source_sha256.toLowerCase() : null;
  const sameFile = f.leaf.h === (source ?? released);
  return [
    {
      name: "A member of the folder the receiver approved",
      passed: inTree,
      detail: inTree
        ? `The file's leaf climbs ${f.proof.length} step(s) to root ${f.root.slice(0, 16)}…, the projection the receiver approved.`
        : `The leaf does not climb to root ${f.root.slice(0, 16)}…: not a file of the approved projection.`,
    },
    {
      name: "The approved file is the one released",
      passed: sameFile,
      detail: sameFile
        ? source
          ? `A clean copy of the approved original (sha256 ${source.slice(0, 16)}…).`
          : `The approved file's sha256 equals what the sender released (${f.leaf.h.slice(0, 16)}…).`
        : `The approved leaf names ${f.leaf.h.slice(0, 16)}…, the sender released ${(source ?? released ?? "nothing").slice(0, 16)}….`,
    },
  ];
}

/** The root is the one the receiver's own pack records it approved (fabric.grant, stage folder_approve). */
export async function verifyApprovalInPack(root: string, pack: EvidencePack, keys: PinnedKeys): Promise<CheckResult[]> {
  const own = [...(await verifyPack(pack, { contextSince: contextEras(keys), mlDsaSince: mlDsaEras(keys) })), checkOrigin(pack, keys)];
  const failed = own.filter((c) => !c.passed);
  const approvals = (pack?.nodata_evidence_pack?.receipts ?? []).filter((r) => {
    const ev = r.payload as { surface?: unknown; decision?: unknown; subject?: { stage?: unknown }; data?: { root?: unknown } } | null;
    return ev?.surface === "fabric.grant" && ev.decision === "grant" && ev.subject?.stage === "folder_approve" && ev.data?.root === root;
  });
  return [
    { name: "The receiver's pack verifies", passed: failed.length === 0, detail: failed.length === 0 ? `${own.length} checks hold.` : `Fails: ${failed.map((c) => c.name).join("; ")}.` },
    {
      name: "The receiver approved this root",
      passed: approvals.length > 0,
      detail: approvals.length > 0
        ? `A signed folder_approve receipt names root ${root.slice(0, 16)}… (${approvals[0].created_at}).`
        : `No folder_approve receipt in this pack names root ${root.slice(0, 16)}….`,
    },
  ];
}

interface SideHit { side: string; decision: string; receipt: Receipt }

/** The fabric.send decisions in a pack for one envelope. Payload = the signed event_data. */
export function fabricDecisionsFor(pack: EvidencePack, blobId: string): SideHit[] {
  const out: SideHit[] = [];
  for (const r of pack?.nodata_evidence_pack?.receipts ?? []) {
    const ev = r.payload as { surface?: unknown; decision?: unknown; subject?: { blob_id?: unknown }; data?: { side?: unknown } } | null;
    if (!ev || ev.surface !== "fabric.send" || ev.subject?.blob_id !== blobId) continue;
    out.push({ side: String(ev.data?.side ?? ""), decision: String(ev.decision ?? ""), receipt: r });
  }
  return out;
}

/** Both organisations' packs verify on their own, and both hold the decision for this envelope. */
export async function verifyBothSides(packA: EvidencePack, packB: EvidencePack, blobId: string, keys: PinnedKeys): Promise<CheckResult[]> {
  const checks: CheckResult[] = [];
  const contextSince = contextEras(keys);
  const mlDsaSince = mlDsaEras(keys);
  for (const [label, pack] of [["first", packA], ["second", packB]] as const) {
    const own = [...(await verifyPack(pack, { contextSince, mlDsaSince })), checkOrigin(pack, keys)];
    const failed = own.filter((c) => !c.passed);
    checks.push({
      name: `The ${label} organisation's pack verifies`,
      passed: failed.length === 0,
      detail: failed.length === 0 ? `${own.length} checks hold.` : `Fails: ${failed.map((c) => c.name).join("; ")}.`,
    });
  }

  return [...checks, ...fabricSideChecks(packA, packB, blobId)];
}

/** The two side checks alone: which side each pack holds for this envelope, and whether the decisions agree. */
export function fabricSideChecks(packA: EvidencePack, packB: EvidencePack, blobId: string): CheckResult[] {
  const checks: CheckResult[] = [];
  const a = fabricDecisionsFor(packA, blobId);
  const b = fabricDecisionsFor(packB, blobId);
  const sides = (h: SideHit[]) => new Set(h.map((x) => x.side));
  const sa = sides(a);
  const sb = sides(b);
  const split = (sa.has("sender") && sb.has("recipient")) || (sa.has("recipient") && sb.has("sender"));
  const same = sa.has("both") || sb.has("both");
  checks.push({
    name: "The decision is on both organisations' chains",
    passed: split,
    detail: a.length === 0 || b.length === 0
      ? `Envelope ${blobId}: ${a.length} decision(s) in the first pack, ${b.length} in the second. Each side must export its own.`
      : split
        ? `Envelope ${blobId}: the sender's side and the recipient's side each hold their own signed receipt.`
        : same
          ? `Envelope ${blobId} was sent inside one organisation (side "both"): there is no second chain to compare.`
          : `Envelope ${blobId}: sides ${[...sa].join(",")} and ${[...sb].join(",")}, not one sender and one recipient.`,
  });

  const da = new Set(a.map((x) => x.decision));
  const db = new Set(b.map((x) => x.decision));
  const agree = a.length > 0 && b.length > 0 && da.size === 1 && db.size === 1 && [...da][0] === [...db][0];
  checks.push({
    name: "Both sides record the same decision",
    passed: agree,
    detail: agree ? `Both record "${[...da][0]}".` : `First: ${[...da].join(",") || "none"} · second: ${[...db].join(",") || "none"}.`,
  });
  return checks;
}

// ── What an agent received, against the receipt that released it ──────────
//
// The agent read (v1.decrypt), access/retrieve (table, document, folder) and a
// governed Mycelium send all sign released_sha256 = sha256(canonical(released)):
// the rows or documents exactly as the agent received them. With the pack the
// organisation exported and the response the agent kept, anyone checks, offline
// and without NoData, that this is what was released, and reads from the same
// signed receipt what was withheld (column and key NAMES, counts, never values).
// It proves what was released through the door; it does not prove what a model
// absorbed by another path (a cache, another tool, a copy held in the clear).

/** The released value inside what the agent kept: a full response body
 *  ({ rows } read · { context } retrieve · { documents } folder) or the bare array. */
export function releasedValue(received: unknown): unknown {
  const o = received as { rows?: unknown; documents?: unknown; context?: unknown } | null;
  if (o && typeof o === "object" && !Array.isArray(o)) {
    if (Array.isArray(o.rows)) return o.rows;
    if (Array.isArray(o.context)) return o.context;
    if (Array.isArray(o.documents)) return o.documents;
  }
  return received;
}

/** The forms a release commits to. Rows, table context and folders: sha256 of
 *  the canonical JSON. A document's chunks: sha256 of their text joined by a
 *  blank line (the same on the server and the holder). */
export function releasedDigests(value: unknown): string[] {
  const out = [createHash("sha256").update(canonicalize(value)).digest("hex")];
  if (Array.isArray(value) && value.length > 0 && value.every((c) => c && typeof (c as { text?: unknown }).text === "string")) {
    out.push(createHash("sha256").update((value as Array<{ text: string }>).map((c) => c.text).join("\n\n"), "utf8").digest("hex"));
  }
  return out;
}

const WITHHELD_FIELDS = ["columns_withheld", "columns_requested_not_granted", "keys_never_derived", "withheld_types", "dropped_columns"] as const;
const WITHHELD_COUNTS = ["rows_withheld_by_policy", "spans_withheld", "files_denied"] as const;

/** The organisation's pack, verified, and one receipt's signed data from it. */
async function receiptInVerifiedPack(pack: EvidencePack, receiptId: string, keys: PinnedKeys): Promise<{ checks: CheckResult[]; r?: Receipt; data?: Record<string, unknown> }> {
  const own = [...(await verifyPack(pack, { contextSince: contextEras(keys), mlDsaSince: mlDsaEras(keys) })), checkOrigin(pack, keys)];
  const failed = own.filter((c) => !c.passed);
  const checks: CheckResult[] = [
    { name: "The organisation's pack verifies", passed: failed.length === 0, detail: failed.length === 0 ? `${own.length} checks hold.` : `Fails: ${failed.map((c) => c.name).join("; ")}.` },
  ];
  const r = (pack?.nodata_evidence_pack?.receipts ?? []).find((x) => x.id === receiptId);
  if (!r) return { checks: [...checks, { name: "The release receipt is in the pack", passed: false, detail: `No receipt ${receiptId} in this pack.` }] };
  const p = (r.payload ?? {}) as { data?: Record<string, unknown> } & Record<string, unknown>;
  return { checks, r, data: (p.data && typeof p.data === "object" ? p.data : p) as Record<string, unknown> };
}

/** A release receipt in a verified pack, against what the agent received. */
export async function verifyReleasedInPack(pack: EvidencePack, receiptId: string, received: unknown, keys: PinnedKeys): Promise<CheckResult[]> {
  const { checks, r, data } = await receiptInVerifiedPack(pack, receiptId, keys);
  if (!r || !data) return checks;
  const committed = typeof data.released_sha256 === "string" ? data.released_sha256.toLowerCase() : null;
  const digests = releasedDigests(releasedValue(received));
  const got = committed !== null && digests.includes(committed) ? committed : digests[0];
  checks.push({
    name: "What the agent received is what the receipt released",
    passed: committed !== null && committed === got,
    detail: committed === null
      ? `Receipt ${receiptId} carries no released_sha256, so what was received cannot be tied to it.`
      : committed === got
        ? `sha256 ${got.slice(0, 16)}… equals the signed released_sha256 (receipt #${r.chain_index}, ${r.created_at}).`
        : `sha256 of what you hold is ${got.slice(0, 16)}…; the receipt released ${committed.slice(0, 16)}….`,
  });
  const named = WITHHELD_FIELDS.filter((f) => Array.isArray(data[f]) && (data[f] as unknown[]).length > 0).map((f) => `${f}: ${(data[f] as unknown[]).join(", ")}`);
  const counted = WITHHELD_COUNTS.filter((f) => typeof data[f] === "number" && (data[f] as number) > 0).map((f) => `${f}: ${data[f]}`);
  const states = WITHHELD_FIELDS.some((f) => Array.isArray(data[f])) || WITHHELD_COUNTS.some((f) => typeof data[f] === "number");
  checks.push({
    name: "The same signed receipt states what was withheld",
    passed: states,
    detail: !states
      ? "This receipt names nothing withheld, so what the agent did not receive is not stated by it."
      : named.length + counted.length === 0
        ? "Nothing was withheld from this release."
        : [...named, ...counted].join(" · "),
  });
  return checks;
}


// ── Signed redaction (FABRIC-RECEIPT-FORMAT.md §5) ───────────────────────────
// A redacted copy (the "view") and its manifest recompute one RFC 6962 root over
// the original's segments. Re-implemented from the spec with node:crypto only;
// the product's own implementation is held to the same answers by its tests.

export const DISCLOSURE_SCHEME = "nodata.disclosure/v1";
export type DisclosedSegment = { k: string; salt: string; len: number } | { k: string; c: string };
export interface Disclosure { scheme: string; root: string; segments: DisclosedSegment[] }
/** The three promises a signed redaction makes, each checked on its own (FABRIC-RECEIPT-FORMAT.md §5). */
export interface DisclosurePromise { ok: boolean; detail: string }
export interface DisclosurePromises { fidelity: DisclosurePromise; nothing_added: DisclosurePromise; placement: DisclosurePromise }
export type DisclosureVerdict =
  | { ok: true; root: string; spans_revealed: number; spans_withheld: number; withheld_types: string[]; promises: DisclosurePromises }
  | { ok: false; error: string; promises?: DisclosurePromises };

function rfc6962Root(leaves: string[]): string {
  if (!leaves.length) return "0".repeat(64);
  let level: Buffer[] = leaves.map((h) => sha(Buffer.concat([Buffer.from([0x00]), Buffer.from(h, "hex")])));
  while (level.length > 1) {
    const next: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(level[i + 1] ? sha(Buffer.concat([Buffer.from([0x01]), level[i], level[i + 1]])) : level[i]);
    level = next;
  }
  return level[0].toString("hex");
}
const disclosureLeaf = (i: number, k: string, c: string) => sha(`nodata.disclosure.leaf.v1|${i}|${k}|${c}`).toString("hex");
const disclosureContent = (salt: string, content: Buffer) => sha(Buffer.concat([Buffer.from(`nodata.disclosure.content.v1|${salt}|`, "utf8"), content])).toString("hex");

/**
 * Recompute the root from a copy's bytes and its manifest, promise by promise:
 *   fidelity       every shown word is in the original, unchanged (the root recomputes);
 *   nothing_added  every byte of the copy is accounted for, no more and no less;
 *   placement      every withheld area is marked where it was, with its type.
 * Trusts nothing but the manifest's shape. Fidelity is decided only over a copy of the right shape.
 */
export function verifyDisclosure(view: Buffer, disclosure: unknown): DisclosureVerdict {
  const d = disclosure as Partial<Disclosure> | null;
  if (!d || d.scheme !== DISCLOSURE_SCHEME || typeof d.root !== "string" || !HEX64.test(d.root) || !Array.isArray(d.segments) || d.segments.length > 200_000) {
    return { ok: false, error: `not a ${DISCLOSURE_SCHEME} manifest` };
  }
  const leaves: string[] = [];
  const types = new Set<string>();
  const misplaced: string[] = [];
  let short = false, at = 0, revealed = 0, withheld = 0;
  for (let i = 0; i < d.segments.length; i++) {
    const s = d.segments[i] as Record<string, unknown>;
    const k = s?.k;
    if (typeof k !== "string" || !(k === "text" || /^span:[A-Za-z0-9_.-]{1,64}$/.test(k))) return { ok: false, error: `segment ${i}: bad kind` };
    if (typeof s.salt === "string") {
      const len = s.len as number;
      if (!HEX64.test(s.salt) || !Number.isInteger(len) || len < 0) return { ok: false, error: `segment ${i}: bad revealed segment` };
      if (at + len > view.length) short = true;
      leaves.push(disclosureLeaf(i, k, disclosureContent(s.salt, view.subarray(at, at + len))));
      at += len;
      if (k !== "text") revealed++;
    } else if (typeof s.c === "string" && HEX64.test(s.c) && k !== "text") {
      const type = k.slice(5);
      const ph = Buffer.from(`[${type}]`, "utf8");
      if (!view.subarray(at, at + ph.length).equals(ph)) misplaced.push(`[${type}] at segment ${i}`);
      leaves.push(disclosureLeaf(i, k, s.c));
      at += ph.length;
      withheld++;
      types.add(type);
    } else {
      return { ok: false, error: `segment ${i}: neither revealed nor withheld` };
    }
  }
  const placement: DisclosurePromise = misplaced.length
    ? { ok: false, detail: `not marked where it was withheld: ${misplaced.slice(0, 5).join(", ")}${misplaced.length > 5 ? ` (+${misplaced.length - 5})` : ""}` }
    : { ok: true, detail: withheld ? `${withheld} withheld area(s), each marked in place with its type (${[...types].sort().join(", ")})` : "nothing was withheld" };
  const extra = view.length - at;
  const nothingAdded: DisclosurePromise = short || extra < 0
    ? { ok: false, detail: `the copy is ${Math.max(at - view.length, 1)} byte(s) shorter than the manifest accounts for: content is missing` }
    : extra > 0
      ? { ok: false, detail: `the copy has ${extra} byte(s) the original did not have` }
      : { ok: true, detail: "every byte of the copy is accounted for by the manifest" };
  const whole = !short && extra === 0;
  const root = whole ? rfc6962Root(leaves) : null;
  const fidelity: DisclosurePromise = !whole
    ? { ok: false, detail: "not decided: the copy does not have the shape the manifest describes" }
    : root === d.root
      ? { ok: true, detail: `every shown word is in the original under root ${d.root.slice(0, 16)}…, unchanged` }
      : { ok: false, detail: "a shown word differs from the original: the recomputed root is not the manifest's" };
  const promises: DisclosurePromises = { fidelity, nothing_added: nothingAdded, placement };
  if (!fidelity.ok || !nothingAdded.ok || !placement.ok) {
    return { ok: false, error: `broken: ${(Object.keys(promises) as Array<keyof DisclosurePromises>).filter((x) => !promises[x].ok).join(", ")}`, promises };
  }
  return { ok: true, root: root as string, spans_revealed: revealed, spans_withheld: withheld, withheld_types: [...types].sort(), promises };
}

/** An opening of one withheld segment (the organisation's, from its kept seed). */
export interface DisclosureOpening { scheme: string; root: string; i: number; k: string; salt: string; content: string; to?: string; receipt_id?: string }

/** The recipient as the organisation's receipt hashes it: trimmed, case-folded, inner spaces collapsed. */
export const openingRecipientSha256 = (to: string) => sha(to.trim().toLowerCase().replace(/\s+/g, " ")).toString("hex");

/** The receipt that recorded an opening: which span of which original, in which delivery, for whom, by whose authority. */
function openingReceiptChecks(pack: EvidencePack, opening: DisclosureOpening, releaseReceiptId: string, viewSha256: string): CheckResult {
  const name = "The opening was recorded by the organisation, for this delivery and this recipient";
  if (!opening.receipt_id || !opening.to) return { name, passed: false, detail: "This opening names no receipt or no recipient, so nothing ties it to a recorded opening." };
  const r = (pack?.nodata_evidence_pack?.receipts ?? []).find((x) => x.id === opening.receipt_id);
  if (!r) return { name, passed: false, detail: `No receipt ${opening.receipt_id} in this pack.` };
  const p = (r.payload ?? {}) as { data?: Record<string, unknown> } & Record<string, unknown>;
  const d = (p.data && typeof p.data === "object" ? p.data : p) as Record<string, unknown>;
  const wrong: string[] = [];
  if (d.kind !== "redaction_span_opened") wrong.push("it is not an opening receipt");
  if (d.source_root !== opening.root) wrong.push("another root");
  // Every copy of one original shares its root: the opening is bound to this delivery too.
  if (d.release_receipt_id !== releaseReceiptId) wrong.push(`another release (${String(d.release_receipt_id)})`);
  if (d.view_sha256 !== viewSha256) wrong.push("another copy");
  if (d.segment !== opening.i) wrong.push(`segment ${String(d.segment)}, not ${opening.i}`);
  if (d.span_kind !== opening.k) wrong.push(`kind ${String(d.span_kind)}, not ${opening.k}`);
  if (d.recipient_sha256 !== openingRecipientSha256(opening.to)) wrong.push("another recipient");
  const authority = d.authority && typeof d.authority === "object" ? (d.authority as { role?: unknown }).role : undefined;
  return wrong.length
    ? { name, passed: false, detail: `Receipt ${opening.receipt_id} records ${wrong.join(", ")}.` }
    : { name, passed: true, detail: `Receipt #${r.chain_index} (${r.created_at}) records opening segment ${opening.i} (${opening.k.slice(5)}) of this original, in this release of this copy, for this recipient${typeof authority === "string" ? `, by a ${authority}` : ""}; it names the recipient only by fingerprint.` };
}
export const OPENING_SCHEME = "nodata.disclosure.opening/v1";

/** Does the opening match the withheld commitment at its index, in this manifest? */
export function disclosureOpeningHolds(disclosure: Disclosure, opening: unknown): { ok: boolean; detail: string } {
  const o = opening as Partial<DisclosureOpening> | null;
  if (!o || o.scheme !== OPENING_SCHEME || typeof o.content !== "string" || typeof o.salt !== "string" || !HEX64.test(o.salt) || !Number.isInteger(o.i) || typeof o.k !== "string") {
    return { ok: false, detail: `not a ${OPENING_SCHEME} opening` };
  }
  if (o.root !== disclosure.root) return { ok: false, detail: "the opening names another root than this manifest" };
  const s = disclosure.segments[o.i as number] as Record<string, unknown> | undefined;
  if (!s || typeof s.c !== "string") return { ok: false, detail: `segment ${o.i} is not withheld in this copy` };
  if (s.k !== o.k) return { ok: false, detail: `segment ${o.i} is ${String(s.k)}, the opening says ${o.k}` };
  const ok = disclosureContent(o.salt, Buffer.from(o.content, "utf8")) === s.c;
  return { ok, detail: ok ? `segment ${o.i} (${o.k.slice(5)}, ${Buffer.byteLength(o.content, "utf8")} bytes) is exactly what the copy withheld there.` : `the opened content does not match segment ${o.i}'s commitment` };
}

/** The receipt's signed root and view for this copy: a document's, or one file's of a folder. */
function signedFor(data: Record<string, unknown>, root: string | null): { root: string | null; view: string | null } {
  const low = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : null);
  if (Array.isArray(data.disclosures)) {
    const hit = (data.disclosures as Array<Record<string, unknown>>).find((d) => low(d?.source_root) === root);
    if (hit) return { root: low(hit.source_root), view: low(hit.view_sha256) };
  }
  return { root: low(data.source_root), view: low(data.view_sha256) };
}

/** A redacted copy and its manifest, against the organisation's signed release receipt. */
export async function verifyDisclosureInPack(pack: EvidencePack, receiptId: string, view: Buffer, disclosure: unknown, keys: PinnedKeys, opening?: unknown): Promise<CheckResult[]> {
  const v = verifyDisclosure(view, disclosure);
  const { checks, r, data } = await receiptInVerifiedPack(pack, receiptId, keys);
  // The three promises, each its own line (a malformed manifest is one line saying so).
  if (!v.promises) {
    checks.push({ name: "The manifest is a signed-redaction manifest", passed: false, detail: v.ok ? "" : v.error });
  } else {
    checks.push({ name: "Fidelity: every shown word is in the original, unchanged", passed: v.promises.fidelity.ok, detail: v.promises.fidelity.detail });
    checks.push({ name: "Nothing added: no content the original did not have", passed: v.promises.nothing_added.ok, detail: v.promises.nothing_added.detail });
    checks.push({ name: "Placement: every withheld area is marked where it was, with its type", passed: v.promises.placement.ok, detail: v.promises.placement.detail });
  }
  if (opening !== undefined) {
    const o = v.ok ? disclosureOpeningHolds(disclosure as Disclosure, opening) : { ok: false, detail: "the copy does not verify, so no opening can be tied to it" };
    checks.push({ name: "The opened span is the one the copy withheld", passed: o.ok, detail: o.ok ? `${o.detail} Only this span is opened: every other withheld area stays a salted commitment whose salt this opening does not give.` : o.detail });
    if (opening && typeof opening === "object") checks.push(openingReceiptChecks(pack, opening as DisclosureOpening, receiptId, createHash("sha256").update(view).digest("hex")));
  }
  if (!r || !data) return checks;
  const signed = signedFor(data, v.ok ? v.root : null);
  const signedRoot = signed.root;
  checks.push({
    name: "The signed receipt names that root",
    passed: v.ok && signedRoot === v.root,
    detail: signedRoot === null
      ? `Receipt ${receiptId} carries no source_root, so the copy cannot be tied to it.`
      : v.ok && signedRoot === v.root
        ? `source_root equals the recomputed root (receipt #${r.chain_index}, ${r.created_at}).`
        : `The receipt signs ${signedRoot.slice(0, 16)}…, not this copy's root.`,
  });
  const signedView = signed.view;
  const got = createHash("sha256").update(view).digest("hex");
  checks.push({
    name: "The signed receipt released this copy",
    passed: signedView === got,
    detail: signedView === null
      ? `Receipt ${receiptId} carries no view_sha256.`
      : signedView === got ? `sha256 ${got.slice(0, 16)}… equals the signed view_sha256.` : `sha256 of this copy is ${got.slice(0, 16)}…; the receipt released ${signedView.slice(0, 16)}….`,
  });
  return checks;
}
