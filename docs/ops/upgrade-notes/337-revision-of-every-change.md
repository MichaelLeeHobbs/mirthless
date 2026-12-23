# Every change to a channel keeps a revision (#337)

- **Migration 0041** makes a channel's revision number unique in `channel_revisions`. The old server could keep one revision twice when two people saved a channel at almost the same moment; the migration removes the older of the two rows. No other row is touched.
- **A change is refused with a 500 when its revision cannot be kept** (D-626), and nothing of it is saved. Before, it was saved and only the server log told.
- **`channel_revisions` grows faster:** creating, cloning, importing, enabling and disabling a channel each keep a whole copy of it, as an edit already did. An import that changes nothing keeps one too, and nothing removes them.
