# ClickUp Chat

Talk to your bot from ClickUp Chat: DM it, or mention it in a channel. Serra serves ClickUp beside Slack, Telegram and
Discord: the same jobs, knowledge and agent, answered where you asked. ClickUp's chat API has no push (no webhooks, no
socket), so Serra checks for new messages every 10 seconds, over outbound HTTPS only: nothing listens on your Mac and
no server is needed.

## Connect

ClickUp has no bot users. Serra talks as an ordinary ClickUp member that you make for it, and everything it posts shows
as that member.

1. **Make a member for Serra** in your workspace, for example "Serra", with its own email address. ClickUp may charge a
   seat for it. It **can't be your own account**: Serra skips its own member's messages, so yours would never reach it,
   and its replies would look like yours.
2. Sign in to ClickUp as that member, open **Settings › Apps**, and generate its **API token** (`pk_…`).
3. Add the member to the channels you want to reach Serra in. It reads only the channels it follows, and DMs.
4. In Serra, **Settings › Channels** › ClickUp › **Connect**, and paste the token. Serra checks it with ClickUp and keeps
   it in the Keychain. A 1Password reference (`op://vault/item/field`) works too, and on Linux it's the way. If the
   member is in several workspaces, Connect asks which one's chat to read.
5. Signed in as **you**, DM Serra's member the code Settings › Channels shows (good for a day). That makes you its
   owner: anyone could paste a token, so Serra doesn't guess who the owner is.

Connecting restarts the bot when it's running. Right after Serra updates, the bot may still run the older version for
a while (it updates once no job is running): Connect then asks you to update the bot first, in **Settings › Updates**.
If you roll the bot back to a version without ClickUp, ClickUp shows **Paused** and comes back, still connected, when
the bot is updated. **Disconnect** forgets the member and its owner; the Keychain item stays until you connect again. Connecting again
(or connecting another member or workspace) starts reading from then on: nothing said meanwhile is taken as a request.
To revoke the token itself, regenerate it in the member's **Settings › Apps**.

## Using it

- **DM:** write to Serra's member. Each message starts a job, and Serra answers in that message's thread. Reply in the
  thread to follow up.
- **Channel:** mention the member (`@Serra …`). Serra answers in your message's thread; reply there to follow up, no
  mention needed.
- A channel counts as outside your team, so its jobs only get knowledge you share with everyone. Your DM with Serra's
  member is yours alone.
- 👀 means Serra has your message; ⏳ means it waits for an update to finish.
- **Questions and approvals** list their answers: reply in the thread with the number or the label. Tool approvals are
  yours alone. Files the agent names are mentioned in the reply instead of attached.
- **Approvals follow you:** when an agent working on your own request in another chat asks to run a tool, a copy comes
  to your DM with Serra's member here. Reply to the copy with the number or the label: the first answer anywhere
  counts, and every copy then says it's done.

## Limits (alpha)

- ClickUp's chat API is marked experimental by ClickUp: it may change without notice.
- If the bot was off for more than a day, it starts reading from when it comes back, so it doesn't answer a day of old
  messages. A shorter gap is caught up on, oldest first.
- Messages take a few seconds to arrive (Serra checks every 10 seconds), and a thread quiet for a while is checked less
  often. Serra keeps its polling within ClickUp's rate limit (100 requests a minute on most plans), and waits when
  ClickUp says it is over.
- No buttons, no typing indicator, and no files in either direction: ClickUp's chat API has none.
- Serra reads the first 300 channels and DMs its member follows. If the member follows more, the rest are never read, so
  keep it in the channels you use it in.
- A message has no link Serra can give, so a copy of an approval and the agent's brief don't link back to it.
- Owner only: on ClickUp, Serra takes requests from you, not from the people allowed in Slack. Anyone else gets a short
  refusal.
- A long reply is cut at ClickUp's 40,000 characters; the full one is in T3 and Jobs.
- If ClickUp refuses the token, ClickUp stays down until you connect again in Settings › Channels and the bot restarts.
  The log says so. Your other chats keep working.
