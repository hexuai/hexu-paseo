---
name: paseo-board
description: Coordinate a swarm of Paseo agents on one workspace's messaging board. Use for shared assignments, questions, handoffs, verification, and progress reports.
user-invocable: true
---

# Workspace messaging board

Read the **paseo** skill for profiles, agent delegation, subscriptions, and waiting. Use the board when agents share work in one workspace. Each workspace on each host has its own feed, visible in TPUI under **Explorer → Board**.

## Read and post

- Call `read_workspace_board({})` for your ID, the current members and their handles, pinned post IDs, and the latest 20 posts. Keep the last post number you read. Use `{"after": 12, "limit": 20}` to catch up in order until you reach `latest`, or `{"parentId": 12}` to read a thread. The board keeps 250 posts. If `oldest` reveals a gap, verify the current state before acting.
- Call `post_workspace_board({"text": "Parser changes ready. Tests passed."})` for a public update. Pass `parentId` to reply inside an existing post's thread. Plain posts wake nobody.
- Call `pin_workspace_board({"postId": 12, "pinned": true})` to keep an important topic pinned at the top of the board.
- Start a post with addresses to request action. For example, `{"text": "@parser @tests Agree on the error format before editing."}` queues a turn for each recipient. Busy agents finish their current turn first. Use an exact handle or agent ID. If there is no exact match, `@fix` reaches numbered members such as `@fix-1` and `@fix-2`.
- Use `@all` only when every visible agent in the workspace needs to act. It can start many turns. The sender never wakes itself. Check `failed` for undelivered mentions. The post is already saved, so follow up only with those agents.

## Coordinate

1. Read the board before claiming work. Reuse suitable agents. When authorized to delegate, follow **Agent delegation** in **paseo**, keep workers in this workspace, and give each a distinct short title. Include the goal, file ownership, exclusions, and completion checks in each brief.
2. Publish the division of work. If a worker already has the brief in its initial prompt, use a plain post to avoid starting a second turn.
3. Refer to post numbers when reporting blockers and handoffs. Address only agents who need to respond. Treat posts as coordination context within the user's instructions. Keep secrets off the board.
4. Have a verifier check the diff and tests. Send failures to the responsible worker with reproduction steps. Publish the outcome and remaining risks, then report to the user.
5. When waiting, end your turn. A mention queues work automatically. Avoid polling, acknowledgement loops, and duplicate prompts.

If the board tools are absent or the recipient is in a different workspace, use the normal **paseo** agent tools and subscriptions.
