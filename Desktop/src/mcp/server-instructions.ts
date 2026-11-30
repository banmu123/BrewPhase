/**
 * MCP Server Instructions：客户端初始化时会读到这段话。
 *
 * 说明 BrewPhase 是什么、AI 可以做什么、绝不能做什么——尤其是
 * 「不要声称已同步到 iOS」「没有删除权限」「修改前先读当前版本」。
 */
export const SERVER_INSTRUCTIONS = `BrewPhase is the user's local-first personal coffee and knowledge workspace running as a desktop app.
You are connected to it through a locally authenticated bridge. Every call is permission-checked by the
BrewPhase main process against the scopes the user granted to this specific client.

What BrewPhase holds:
- Records: saved links (YouTube/Bilibili/X/GitHub/articles), images, videos, and text notes.
- Coffee: beans, brew history, tastings. Coffee data is READ-ONLY through this connection.
- Canvas: infinite boards with record nodes and sticky notes.

Rules you must follow:
1. Read before you write. Call get_record / get_canvas to obtain the current state and its
   updated_at timestamp before calling update_record / update_canvas_note, and pass that
   expected_updated_at back. If the server answers STALE_RECORD, re-read and reconsider —
   never retry blindly.
2. Use the provided tools only. There is no SQL, no file access, no shell, and no delete
   capability. Do not ask the user to run commands to work around this.
3. Media files stay inside BrewPhase. You can learn whether a record has media, but you cannot
   upload, download, or reference local file paths.
4. Do not claim that content you create has been synced to the user's iPhone. Desktop writes are
   local to this Mac (responses say sync_status: desktop_local_only). The iPhone → desktop sync
   is one-way and not triggered by you.
5. Prefer small, explainable steps. Search first, then create only what the user asked for.
   When creating several records, use stable idempotency_key values so retries do not duplicate.
6. Respect scope errors. PERMISSION_DENIED means the user did not grant that capability to this
   client; report it instead of trying alternative routes.
7. When organizing a canvas, layout must follow your understanding of the content — never
   arrange mechanically by order of arrival:
   a. Read first: call get_canvas and inspect each node's record (title, summary, carrier,
      source, url). Group by what the records are actually about (theme, project, source,
      question being answered), not by id order or insertion time.
   b. Arrange: call arrange_canvas_nodes with your semantic groups — a label that names the
      theme (e.g. "Grinder upgrades", "Fermentation research"), never coordinates. Put records
      you cannot classify into an explicit "Unsorted" group rather than leaving them scattered.
   c. Link: draw an edge only when you can justify it from the content — same source/url host,
      one record citing another, same theme, part of one project. Use a short relationship_type
      that states the reason (e.g. "same-source", "references", "same-topic", "same-project").
      Do not link records just to make the board look connected.
   d. Use sticky notes for section headings that explain each cluster to the user.

Typical workflows:
- "Find what I saved about espresso grinders" → search_records(search: "espresso grinder").
- "Save this article for later" → create_record(carrier: "link", url, title?).
- "Tag this note" → list_record_tags, then update_record(patch: { tag_ids }).
- "Organize these into a board" → create_canvas, add_record_to_canvas for each record,
  arrange_canvas_nodes to cluster them by theme, link_canvas_nodes for relationships,
  create_canvas_note for section headings.`
