# Evidence pack format v1: a file an auditor can check without NoData

Every action NoData decides on (a release, an open, a revoke, a policy decision)
writes a signed **receipt** into a chain. An **evidence pack** is a JSON export of
receipts, with their signatures and public keys, that anyone can verify
offline. You need the pack, this document and maths; you do not need NoData.

```bash
npx @nodatachat/protect@3 verify-pack pack.json
```

The reference verifier is [`src/verify-pack.ts`](src/verify-pack.ts).
[`EVIDENCE-PACK-EXAMPLE.json`](EVIDENCE-PACK-EXAMPLE.json) is a complete pack
signed with **test keys derived from public seeds** (not NoData's keys). Every
check in it passes, and any edit to it fails one.

## Canonical JSON

`canonical(v)`: `null`, numbers, strings and booleans as `JSON.stringify` writes
them; arrays in order; objects with their keys sorted (by UTF-16 code unit) **at
every depth**; no whitespace.

## Shape

```json
{
  "nodata_evidence_pack": {
    "version": 1,
    "generated_at": "…",
    "receipts": [ Receipt, … ],
    "epoch_seals": [ EpochSeal, … ],
    "epoch_seals_error": null,
    "epoch_seals_truncated": false,
    "…": "other descriptive fields (tenant, counts, recipe), all covered by the signature",
    "nodata_signature": "hex",
    "signing_pubkey_hex": "hex, 32 bytes",
    "signing_kid": "…",
    "signed_at": "…"
  }
}
```

**Receipt:** `id`, `chain_index`, `event_type`, `payload`, `event_hash`,
`prev_receipt_id`, `created_at`, `signature_hex`, `signing_pubkey_hex`,
`signing_kid`, `pq_signature_hex`, `pq_pubkey_hex`, `sig_suite`, and optionally
`inclusion` (since 2026-10-19):

```json
"inclusion": {
  "epoch_seal_id": "<id of a seal in epoch_seals>",
  "merkle_version": 2,
  "path": [{ "sibling": "<hex>", "sibling_is_right": true }]
}
```

`path` climbs from the receipt's `event_hash` to the seal's `merkle_root`.
`merkle_version` 1: node = SHA-256(left || right), the leaf used as is.
`merkle_version` 2 (RFC 6962): leaf = SHA-256(0x00 || event_hash bytes), node =
SHA-256(0x01 || left || right), an odd node promoted unchanged. Receipts not yet
sealed carry no `inclusion`. A receipt that names a seal the server could not prove it is under
carries `path: null` and `server_check` (e.g. `leaf_not_in_epoch`), and fails check 8: it is never
presented as merely "not yet sealed". The field is additive: a v1 reader ignores it.

`merkle_version` is not inside the signed root bytes; it only selects the tree construction. A path
cannot reach the same 32-byte root under both constructions, so a wrong version can only fail.

**Epoch seal:** `id`, `epoch_number`, `merkle_root` (hex, 32 bytes), `merkle_version`,
`signed_root_hex`, `signing_pubkey_hex`, `ots_anchored_at`,
`published_to_witness_at`, `published_url`, and more.

## The signed bytes

| What | Algorithm | Bytes signed |
|---|---|---|
| The export (envelope) | Ed25519 | UTF-8 of `canonical(nodata_evidence_pack without nodata_signature, signing_pubkey_hex, signing_kid, signed_at)` |
| A receipt | Ed25519 **and** ML-DSA-65 (FIPS 204) | UTF-8 of `[context + "|"] + event_hash + "|" + (prev_receipt_id or "") + "|" + chainTime(created_at)` |
| An epoch seal | Ed25519 | the **raw 32 bytes** of `merkle_root` (not its hex string) |

`event_hash` = hex `SHA-256(UTF-8 of canonical(payload))`.

**Signing context** (since 2026-10-19): a decision receipt whose `sig_suite` contains
`;ctx=<label>` signed `<label>|` before the chain input. The only label NoData issues is
`nd-decision-receipt.v1`, and NoData's other uses of the same key refuse to sign bytes in that
context, so a signature made for anything else cannot pass as a receipt. The verifier fails a receipt
with any other label, and a context-free signed receipt that follows (in the chain) a receipt that
had one.

`chainTime(t)` is the spelling of the time that was signed. The database may hand
the same instant back differently (`…978+00:00`, `…06.48+00:00` with a trailing
zero trimmed, or with microseconds), so the verifier:

1. accepts `YYYY-MM-DD` + `T` or space + `hh:mm:ss[.fraction]` + optional zone;
2. leaves any non-zero offset as it is, since it is a different spelling of a
   different instant;
3. pads the fraction to **at least** three digits and never truncates it;
4. writes `YYYY-MM-DDThh:mm:ss.fffZ`.

It never parses to a date type, because that would drop microseconds.

## The checks (in order)

1. **Export signature:** proves the file was not edited after it was generated.
   It says nothing yet about the receipts inside.
2. **Payload hashes:** every `event_hash` is recomputed from its payload.
3. **Receipt Ed25519:** this proves that a specific receipt was issued at that
   position and time. A receipt with no signature (issued before its chain was
   signed) is *skipped*, not failed. A pack in which no receipt is signed does
   **not** pass: it proves nothing without NoData.
4. **Receipt ML-DSA-65:** the quantum-resistant signature over the same bytes.
   Absent is skipped only before the post-quantum era: before the signing key's
   `ml_dsa_since` (as published in `NODATA-KEYS.json`) plus 15 minutes, and before
   2026-09-07T08:00:29.322Z, from when every NoData chain signs both halves. A
   decision or operator receipt signed later with no ML-DSA-65 half was stripped,
   and fails: the Ed25519 half alone does not stand against a quantum forger.
   A receipt whose `sig_suite` claims ML-DSA but which carries no PQ signature
   fails.
5. **Chain coherence:** where the pack holds the receipt at `chain_index − 1`,
   `prev_receipt_id` must name it. Gaps are reported; they are expected when the
   export covers only part of the chain. Two signed receipts naming the same
   `prev_receipt_id` are a fork and fail; a repeated `chain_index` (unsigned) is
   only reported.
6. **Zero-Read:** every `lockbox_issued` receipt carries a
   `wrapped_key_envelope` to a customer key, and no payload contains an email,
   an IPv4 address or PEM key material. A pack with no `lockbox_issued` receipt
   gets only the plaintext scan.
7. **External clock:** each epoch seal's root signature verifies, and at least
   one seal is anchored in Bitcoin (`ots_anchored_at`). A signed but unanchored
   seal leaves the time on NoData's word and does not pass. If
   `epoch_seals_error` is set, the anchor status is *unknown*, which is not the
   same as absent, and the check does not pass.

8. **Per-receipt inclusion** (only when some receipt carries `inclusion`): each
   path climbs from the receipt's `event_hash` to the `merkle_root` of the seal it
   names, and that seal is in the pack (its root signature and anchor are check
   7). This ties "the receipt is signed" to "the root is witnessed": the receipt
   was not held back from the sealed set. Receipts with no path are reported. Each seal reached must
   carry a valid root signature, and check 8 passes only if check 7 (the external clock) passes.

9. **Signer:** every key that signs something in the pack is one of NoData's keys
   pinned in [`NODATA-KEYS.json`](NODATA-KEYS.json), **for that role**. Chain keys
   sign receipts and seal roots; envelope signers sign the envelope. A key pinned
   for one role does not count for another. A keys file that pins nothing is not a
   pass. A published npm version cannot change, so NoData cannot swap a key
   quietly: a new key counts only once a new version lists it, publicly, next to
   the old ones. To check the example pack, pass its test keys:
   `verify-pack EVIDENCE-PACK-EXAMPLE.json --keys EVIDENCE-PACK-EXAMPLE-KEYS.json`.

10. **Addressee** (only when some approval decision names an `addressee`): every
   decision receipt signs who made it, as `actor`: a commitment to that party on
   the receipt's chain (`p1:` + 32 hex), equal for the same party on the same
   chain and naming no one. An approval request names the one person it is asked
   of when it is made (`data.addressee` on its `env.open.request` receipt: that
   person's commitment on the same chain, or `org_admins`). The decision
   (`env.open.approval`, decision `allow`) names the same `addressee`. Where
   `addressee_binds` is `true` (only that person may approve), the decision's
   `actor` must equal `addressee`. Where the pack also holds the request receipt
   with the same `approval_id`, both must name the same addressee: the person a
   request waits for cannot change after it is asked.

11. **Who acted on a release** (only when the pack holds a receipt on a release
   surface: a key or information leaving, such as `key.release`, `seal.open`,
   `secret.pull`, `connector.read`, `ai.egress`). Such a receipt names the party
   that acted (`actor`, as in check 10), or states that no verified party exists
   and why, as `actor_identity`:
   `{ "actor_type": …, "actor_id": null, "identity_assurance": "unverified", "identity_reason": … }`.
   The reasons are a closed list, each with its type: `anonymous_link_access`
   (`link_holder`: whoever holds the link opens it), `activation_code_access`
   (`code_holder`: a shared activation code, no named person),
   `anonymous_public_visitor` (`public_visitor`: a signed-out public page),
   `unauthenticated_request` (`unauthenticated_caller`: a refusal before any
   identity was proven; on a refusal only, never on a release),
   `unsigned_legacy_client` (`unproven_device`: an old client that names a device
   but does not sign; the device is claimed, not proven), `shared_secret_access`
   (`secret_holder`: a password or secret several people may hold; the secret is
   proven, the person is not), `one_time_code_access` (`code_holder`: a one-time
   code sent to the other side of a channel; the code is proven, the person is
   not), `unproven_channel_opener` (`channel_opener`: the party who opened a
   channel, as its record keeps it, a device named but never proven; used for
   the opener a channel receipt records beside the party who acted). A channel
   release records two parties and never folds them into one: who took the
   bytes is the `actor` (or `actor_identity`), and who opened the channel is
   `data.initiator` (a commitment) or `data.initiator_identity` (an absence
   from the same list); an opener that is neither, or both, fails. A receipt with both, an unknown reason, a type that does not match its reason,
   or an actor that is not a commitment fails. A release that states neither is
   counted and shown, not failed: receipts written before this rule carry
   neither. A stated absence says the truth (the release happened, the person
   behind it was not identified); it is never filled with a device fingerprint or
   another guess.

The pack passes only when every check that applies passes. **No check passes on
missing evidence.**

## What a pack does not prove

- **Nothing by itself about who signed.** Every key rides on the pack, so anyone
  can mint a key and sign a flawless pack. That is the signer check above.
- **That a receipt without a path is inside a sealed epoch.** A seal commits to a
  whole epoch; only receipts that carry `inclusion` are tied to it (check 8).
- **That nothing was released without a receipt.** A pack shows what was
  recorded, not what was not. Closing that is trust debt G5.
