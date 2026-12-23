# Reprocess and resend messages

Two things send a stored message again:

- **Reprocess** runs the stored original through the channel as it is deployed now, as a new message, to every destination. Use it after you corrected a script or a filter.
- **Resend** puts what was sent to one destination back on the queue of that destination, unchanged. No script of the source runs, and no other destination is touched. The destination has to queue.

Both can give a destination an order or a result that it has already. Both need `messages:reprocess` on the channel, and each is recorded on the Events page with who did it.

## One message

Open it in the message browser: Reprocess is above the list, Resend is on each destination. The message says which one it was reprocessed from, and lists the later ones made from the same original.

## Many messages: a reprocess job

A job needs `messages:read` on the channel too.

1. In the channel's message browser, filter until the list shows what you want again, for example Errors only and the hours of an outage. Press **Reprocess matching**. For a few messages, tick them and press Reprocess.
2. Choose the whole messages, or only the send to chosen destinations.
3. Press **Show what it would do**. Nothing is sent. You see how many messages there are, from when to when, which destinations get them and how many of them each already has, and what is left out and why.
4. Set how many messages a minute the receiving systems can take. Over 100 messages, type the number.
5. Start it. The message browser shows how far it is, and **Cancel job** stops it before the next message.

The list is fixed when you look. Messages that came in since are not in the job. When one of those you saw was reprocessed or deleted meanwhile, or the channel was deployed again, the start is refused and you look again.

### What is left out

| Left out | Why |
|---|---|
| Still in work | It is being processed, or waits on a queue that will send it. |
| On a queue that nothing sends from | Its destination is switched off or does not queue any more, and would send it when that changes. |
| Reprocessed before | A later message of the same original is there. The original keeps its error, so the same filter finds it again. |
| Delivered already, or perhaps delivered | Only for chosen destinations. |
| With a newer copy in the job | An original and its copies are one message. Only the newest that matches and is still stored is taken. |
| Without stored content | The channel does not keep it, or it was pruned. |

Tick **Also those that were reprocessed before** to have those too. The newest copy of a message counts as a message of its own that was not reprocessed yet, so a filter that finds copies takes them. A resend makes no copy, so a job for whole messages does not see it. The number after each destination in step 3 does: it says how many it would get again.

### While it runs

- One job at a time runs on a channel, one message after the other, oldest first. The next one waits until the channel is through with the one before, but not for a destination's queue.
- A message that a job still has to do cannot be reprocessed or resent by hand.
- A stopped channel makes the job wait. After 24 hours without a message it ends, which is checked when the channel starts and once a day.
- The job goes on after a server restart, and makes each new message once. A send that the restart cut off is made again, as for any message.
- A new deployment, another configuration map, or the channel's deletion ends the job. So does taking the permissions from the person who started it, or disabling their account.
- A message that cannot be reprocessed is listed with the reason, and the job goes on. **Show messages** lists all of them with the new message of each.
- "Ended in error" counts new messages that failed at a destination. The job does not stop for them: watch the number, and cancel when it grows.

The record of a job is deleted 30 days after it ended. The audit log keeps who looked and who started it, and with which filter.

### Channels that pass messages on

When channel A hands its messages to channel B, reprocess them in A. A job in B does not know that B's message was made again by a reprocess in A, so it does not leave it out.
