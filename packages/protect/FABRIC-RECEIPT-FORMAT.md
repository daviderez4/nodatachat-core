# Mycelium receipts: what they prove and how to check them

NoData Mycelium connects two organisations. Every command that crosses between them leaves two kinds of evidence, and this package checks both offline: no network, no NoData server, no secret.

## 1. The relay receipt

NoData signs one on every envelope it carries. The sender gets it in the answer to its send. The recipient gets it with the envelope when it opens it.

```json
{
  "payload": {
    "schema": "nodata.shield-relay-receipt/v1",
    "blob_id": "<envelope id>",
    "sender_kid": "<16 hex>",
    "recipient_kid": "<16 hex>",
    "route_taken": "capsule",
    "ciphertext_sha256_hex": "<sha256 of the ciphertext the relay stored>",
    "size_bytes": 1234,
    "ttl_at": "<ISO time>",
    "max_fetches": 1,
    "created_at": "<ISO time>",
    "released_sha256": "<sha256 of what the sender sealed, when it filed one>"
  },
  "signature_hex": "<Ed25519 over canonical(payload)>",
  "signing_pubkey_hex": "<hint only>",
  "signing_kid": "<hint only>"
}
```

`canonical` sorts object keys at every depth and keeps array order. It is the same rule as the evidence pack (EVIDENCE-PACK-FORMAT.md).

```
npx @nodatachat/protect@3 verify-relay-receipt receipt.json [--opened command.json]
```

| Check | What it proves |
|---|---|
| Shape | It is a v1 relay receipt for one envelope, sender address and recipient address. |
| Signed by NoData's published keys | A key pinned in `NODATA-KEYS.json` signed this payload. The key the receipt names is never trusted on its own. |
| What you opened is what the sender committed to (with `--opened`) | The sha256 of the bytes you opened equals the sender's `released_sha256`. For a command, those bytes are its canonical JSON. |

## 2. The decision on both chains

Before the relay stores or hands over anything, the decision is written as a signed receipt on each organisation's own chain:
- `surface: "fabric.send"`;
- `subject.blob_id`: the envelope;
- `data.side`: `"sender"` or `"recipient"`, or `"both"` inside one organisation.

A refusal is written the same way, with `decision: "deny"`.

Each organisation exports its own evidence pack: `GET /api/v1/proofs?format=pack&surface=fabric.send&blob=<envelope id>`, with its own key or console session. It contains only that organisation's decision scope. Then:

```
npx @nodatachat/protect@3 verify-both-sides sender-pack.json recipient-pack.json --blob <envelope id>
```

| Check | What it proves |
|---|---|
| Each pack verifies | All the evidence-pack checks hold on both packs, and both were signed by the pinned keys. That covers the payload hashes, signatures, chain links, external clock and inclusion. |
| On both chains | The first pack holds the sender's side for this envelope and the second holds the recipient's side, or the other way round. |
| Same decision | Both sides record the same decision (`allow` or `deny`). |

## 3. A file from a connection folder

When a partner's computer serves a file from a folder it exposed, the receiver has approved a projection of that folder: one Merkle root over one leaf per file (RFC 6962: leaf `sha256(0x00 | leaf)`, node `sha256(0x01 | left | right)`, an odd node promoted, never duplicated). The door checks the file against that root before carrying it. Since 2026-11-08 the evidence of that check travels in the relay receipt, signed:

```json
"folder": {
  "root": "<the approved root>",
  "leaf": { "v": 1, "ph": "<salted path hash>", "h": "<sha256 of the approved file>", "n": 1234, "mh": "<hash of the scan verdict>" },
  "proof": [ { "sibling": "<hex>", "sibling_is_right": true } ]
}
```

The leaf hash is `sha256("nodata.folder.leaf.v1|" + ph + "|" + h + "|" + n + "|" + mh)`. A clean copy also carries `source_sha256`, the original it was made from: the projection names originals.

```
npx @nodatachat/protect@3 verify-relay-receipt receipt.json --approval receiver-pack.json
```

| Check | What it proves |
|---|---|
| A member of the folder the receiver approved | The leaf climbs the proof to the root. |
| The approved file is the one released | The leaf's `h` is the released file, or for a clean copy its `source_sha256`. |
| The receiver approved this root (with `--approval`) | The receiver's own evidence pack verifies and holds its signed `fabric.grant` receipt for `folder_approve` naming this root. Export it with `GET /api/v1/proofs?format=pack&surface=fabric.grant`. |

The leaf holds the SENDER's scan verdict (`mh`). Membership proves the file is one of those the receiver approved. It does not prove the scan was right, which is why the receiving computer scans on arrival.

## 4. What an AI agent received

The same commitment rides every release to an agent, not only the Mycelium: the agent read (`v1.decrypt`, event `dal_key_release`, since 2026-11-24) and `access/retrieve` (table, document, folder) sign `data.released_sha256` over what the agent received in the response body: `sha256(canonical(rows))` for a read, `sha256(canonical(context))` for a table retrieve and `sha256(canonical(documents))` for a folder; for a document, `sha256` of the chunks' `text` joined by a blank line (`\n\n`). A document projected on the holder's side (`computed_by: holder`) commits the same way: the server signs the hashes and never receives the text. The read response returns it as `audit.released_sha256` beside `audit.release_receipt_id`. The same signed receipt names what was withheld: `columns_withheld`, `columns_requested_not_granted`, `keys_never_derived`, `rows_withheld_by_policy` (names and counts, never values).

```
npx @nodatachat/protect@3 verify-released org-pack.json --receipt <release_receipt_id> --received response.json
```

`response.json` is the response body the agent kept (`rows`, `context` or `documents`), or the bare array. The organisation exports the pack with `GET /api/v1/proofs?format=pack`.

| Check | What it proves |
|---|---|
| The organisation's pack verifies | Every evidence-pack check, and that NoData's pinned keys signed it. |
| What the agent received is what the receipt released | The hash of what you hold, in the form above, equals the signed `released_sha256`. |
| The same signed receipt states what was withheld | Lists the withheld columns, never-derived keys and held-back row counts the receipt signs. |

This proves what was released through the door. It does not prove what a model absorbed by another path (a cache, another tool, a copy already held in the clear): that bypass is closed only where the data is sealed at rest.

## 5. A redacted copy: what was shown is the original, minus exactly what it marks

Section 4 proves that what an agent received is what the receipt released. It does not prove, on its own, that the released text is the original with parts removed rather than something else: that tie (`source_sha256` to `released_sha256`) is NoData's signature, or the holder's word when the holder projected. A signed redaction makes it a computation anyone can run, without the original.

The original is cut at the sensitive spans the projection detected, into an ordered list of segments: the text between spans (`text`), and each span with its type (`span:<type>`, for example `span:id_number`). Each segment is one leaf, and the leaves one root, by the RFC 6962 tree of §3:

```
salt_i  = HMAC-SHA256(seed, "nodata.disclosure.salt.v1|" + i)                      hex
c_i     = sha256("nodata.disclosure.content.v1|" + salt_i + "|" ‖ UTF-8 bytes of the segment)   hex
leaf_i  = sha256("nodata.disclosure.leaf.v1|" + i + "|" + kind_i + "|" + c_i)        hex
root    = RFC 6962 over leaf_0 … leaf_n-1, in order (leaf sha256(0x00 | leaf), node sha256(0x01 | l | r), an odd node promoted)
```

The root (`source_root`) depends on the original and the seed only, so every redacted copy of the same original has the same root. It is signed on the release receipt beside `view_sha256`, the sha256 of the whole redacted copy (the "view"): the original with each withheld span replaced by `[<type>]`.

The copy travels with its manifest:

```json
{
  "scheme": "nodata.disclosure/v1",
  "root": "<source_root>",
  "segments": [
    { "k": "text", "salt": "<salt_0>", "len": 7 },
    { "k": "span:full_name", "salt": "<salt_1>", "len": 9 },
    { "k": "span:id_number", "c": "<c_2>" }
  ]
}
```

A revealed segment gives its salt and its length in UTF-8 bytes: the verifier reads that many bytes of the copy and computes `c_i` itself. A withheld segment gives only `c_i`: the copy must show exactly `[<type>]` at that point.

A signed redaction makes three promises, and the verifier checks each on its own, so a failure says which one broke:

1. **Fidelity.** Every word shown in the copy is in the original, unchanged: the root recomputed over the copy's bytes equals the manifest's (and the receipt's). It is decided only over a copy of the right shape.
2. **Nothing added.** The copy holds no content the original did not have: the walk accounts for every byte of the copy, no more and no less.
3. **Placement.** Every withheld area is marked where it was, with the type of what it held: each withheld segment's `[<type>]` stands at its position.

```
npx @nodatachat/protect@3 verify-disclosure org-pack.json --receipt <release_receipt_id> --manifest response.json
npx @nodatachat/protect@3 verify-disclosure org-pack.json --receipt <id> --manifest manifest.json --view copy.txt
```

`response.json` is the retrieve response that carried `disclosure: { view, manifest }`; or give the manifest and the copy as two files.

| Check | What it proves |
|---|---|
| The organisation's pack verifies | Every evidence-pack check, and that NoData's pinned keys signed it. |
| Fidelity: every shown word is in the original, unchanged | The recomputed root is the manifest's: every shown byte is verbatim from the original that root names. |
| Nothing added: no content the original did not have | Every byte of the copy is accounted for by the manifest. |
| Placement: every withheld area is marked where it was, with its type | Each withheld segment's `[<type>]` stands at its position in the copy. |
| The signed receipt names that root | `source_root` on the receipt equals the recomputed root. |
| The signed receipt released this copy | `view_sha256` on the receipt equals the sha256 of the copy. |

**Why salted.** A withheld identity number has few possible values; an unsalted hash of it is found by trying them all. Each salt comes from the seed and the segment's index, so a revealed segment's salt says nothing about any other segment.

**A folder.** A folder release carries one manifest per file (`disclosures: [{ ref, view, manifest }]` in the response, `disclosures: [{ ref, source_root, view_sha256 }]` on the receipt). The checks are the same; the receipt's entry is found by the recomputed root. Pick a file of a saved folder response with `--ref doc:N`.

**Who keeps the seed.** The receipt says it in one word, `seed_custody`, and never carries the seed: `organisation` (sealed to the organisation's own key and kept apart from the receipts; only the organisation's recovery words open it), `caller` (the caller kept its own seed), or `nobody` (no one can ever open a withheld span; the copy is still proven).

**Opening one withheld span for an auditor.** Whoever keeps the seed, and holds the original, can open one withheld segment and nothing else. An opening is proven at the same level as the copy: which span, for whom, recorded by whom. Before the organisation's seed is handed out for an opening, the organisation's chain records a signed receipt (`surface: governance.grant`, `data.kind: redaction_span_opened`) with the root (the exact original, and so its version), the release it is for (`release_receipt_id`, and `view_sha256` of the copy that release delivered: every copy of one original shares its root, so an opening is bound to one delivery), the segment's index and kind, the role of the administrator who opened it, and the recipient as `recipient_sha256` (the sha256 of the recipient as written, trimmed, case-folded, inner spaces collapsed; a name never rides in a receipt). The opening names that receipt and the recipient:

```json
{ "scheme": "nodata.disclosure.opening/v1", "root": "<source_root>", "i": 2, "k": "span:id_number", "salt": "<salt_2>", "content": "<the span>",
  "to": "<the recipient, as written>", "receipt_id": "<the opening's receipt>" }
```

The auditor recomputes `c_i` from the salt and the content and compares it with the manifest's commitment at index `i`, and finds the opening's receipt in the organisation's pack:

```
npx @nodatachat/protect@3 verify-disclosure org-pack.json --receipt <id> --manifest response.json --open opening.json
```

| Check | What it proves |
|---|---|
| The opened span is the one the copy withheld | The content is exactly what the copy withheld at that position, of that type, under that root. Only that span: every other withheld segment stays a commitment whose salt this opening does not give. |
| The opening was recorded by the organisation, for this delivery and this recipient | The receipt the opening names is in the pack, is an opening receipt, and records this root, this release (the `--receipt` you check) and this copy, this index and kind, and this recipient. |

Without a kept seed, the withheld segments can never be opened, by anyone.

**What rests on no one, and what rests on a signer.** The three promises are mathematics over the copy and its manifest: the verifier, this package, runs offline and needs no NoData service, no key and no secret. That the root is the one of *this* release rests on a signature: NoData's (pinned in `NODATA-KEYS.json`) when NoData computed the copy, the holder's commitment counter-signed by NoData when the holder did. The seed that opens a withheld span is sealed to the organisation's own key: NoData stores it and cannot open it.

**What this does not prove.** That the detector found every sensitive span, or that the policy choosing what to withhold was right. A redaction proof is not a detection proof: it proves what the copy is relative to the original, and says nothing about what the original should have hidden. The organisation, which holds the original and its seed, can always disclose more by another path; what the opening check proves is that a valid opening is one the organisation recorded.

## What this does not prove

- **That the content was true or complete.** It proves what was sealed and carried, not that it was right.
- **That no other copy exists.** It covers what passed through the relay. A party can still copy what it opened.
- **The identity behind an address.** The receipt binds sender and recipient addresses. An organisation-signed sender identity is a separate, later step.
- **That every envelope is in your pack.** A pack holds what was exported. Inclusion in the hourly seals, which are anchored outside NoData, shows that a receipt existed at that time. It does not show that nothing was left out of the export.
