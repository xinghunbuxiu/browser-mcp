# Page Understanding and Element References

Lixh Browser exposes page semantics through the Browser Runtime. The MCP Server does not parse remote pages itself and does not execute model-supplied JavaScript.

## Accessibility snapshot

MCP tool: `lixh_browser_snapshot`

Runtime endpoint: `GET /v1/sessions/:sessionId/snapshot`

Gateway endpoint: `GET /api/lixh-browser/sessions/:sessionId/snapshot`

The response contains:

- `url`: sanitized page origin and path; query strings and fragments are omitted.
- `title`: page title, limited to 160 characters.
- `snapshot`: Playwright accessibility snapshot of the active tab.
- `truncated`: whether the semantic snapshot exceeded the requested character limit.
- `snapshotId`: identifier for this snapshot.
- `tabId`: active tab identifier.
- `references`: up to 100 visible interactive or explicitly-role-bearing elements, each with `id`, `role`, `name`, and `tag`.

The default snapshot limit is 16,000 characters. The Runtime clamps the limit to 1,000–20,000 characters. The reference list has a separate hard limit of 100 elements.

Element reference metadata deliberately excludes current input values. Names are derived from common accessible-name sources (ARIA labels, labelled-by text, associated labels, alt/title/placeholder, or button/link text). This is a compact targeting aid, not a replacement for the browser's complete accessibility computation.

## Reference actions

MCP tool: `lixh_browser_perform_action`

Two actions can target the latest snapshot's references:

```json
{
  "type": "click_ref",
  "ref_id": "reference UUID",
  "snapshot_id": "snapshot UUID"
}
```

```json
{
  "type": "fill_ref",
  "ref_id": "reference UUID",
  "snapshot_id": "snapshot UUID",
  "value": "text to enter"
}
```

`click_ref` dispatches a real browser mouse click. `fill_ref` is limited to input and textarea elements and uses Playwright's fill operation. Both actions are subject to the same authenticated session ownership and control-scope checks as other browser actions. Arbitrary JavaScript is not accepted.

## Reference lifecycle

References are held only in the owning Runtime process; they are not durable identifiers.

- A new snapshot replaces references for that tab.
- Main-frame navigation invalidates references for that tab and advances its document version.
- Switching tabs invalidates the session's current references.
- Closing a tab removes its references.
- A reference is accepted only when its snapshot ID, active tab, and document version still match.
- If the referenced DOM node is detached or no longer uniquely addressable, the action fails rather than targeting a different node.

Ordinary DOM mutations do not currently advance the document version. A reference can remain usable if the same element remains attached after a mutation. Callers should take a fresh snapshot after meaningful page changes or when a reference action fails.

## Security and limits

The Runtime generates random reference IDs and maps them to attributes on the corresponding DOM elements. The Gateway remains responsible for OAuth scope enforcement, session ownership, and lifecycle-state checks. Browser Runtime remains private behind the Gateway and Egress Proxy.

This feature is not an OS-level browser sandbox and does not make untrusted websites safe. Existing container isolation, HTTPS egress restrictions, URL validation, and network ACLs remain required.

## Navigation timeout recovery

A Playwright navigation timeout does not prove that the browser has stopped navigating. The Runtime therefore marks that tab's navigation state as uncertain whenever a navigation or history-navigation call times out or otherwise throws.

While a tab is marked uncertain, page actions, accessibility snapshots, and screenshots are rejected. A later explicit navigation must complete successfully before the tab becomes interactive again. A late document commit or `DOMContentLoaded` event does not clear the uncertain state by itself. This is deliberately conservative: it prevents queued commands from targeting a document that changed after the original navigation call returned.

A successful history navigation also clears the uncertain state. A history request with no entry does not clear an existing uncertain state. Closing the tab removes its state.
