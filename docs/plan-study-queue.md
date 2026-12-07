# Study queue

2026-12-07. Six subjects with about 80 dated steps, nearly all overdue, made
Study read as a debt. The big first steps (Rails above all) were the ones
avoided. Study now shows one small thing a day.

## Shape

- `Study/Queue.md` is one checklist, read top to bottom, mixing subjects. An
  item is about 30 minutes and has no due date. It carries the usual
  `est::` / `first::` / `part::` sub-bullets, and its first tag names its area.
- The first open item is today's. Ticking it from Study stamps the Tasks
  plugin's `✅ <day>`. Once an item is done today, Study and Today say "done
  for today", and the next shows only after **One more**. A missed day leaves
  the same item on top; nothing piles up.
- **Copy prompt for Claude** fills the tutor prompt (`shared/tutor.ts`) for
  the item, plus the next two items. Paste it into Claude Code opened where
  the work is, such as the company repo, which this app cannot see.
- The journal template has one study line, `- [ ] Study Today Task` (plain
  `Study` works too). Once today's note exists, prosoche fills it with the
  item: `- [ ] Study Today Task: <item>`. From then on the line and the queue
  item tick together, whether you tick in Obsidian, Today or Study, and
  untick together on the same day. Only today's note is touched. Per-subject
  lines such as `Study Tagalog` are left alone.
- `parked: true` in a subject's file takes it out of the sidebar and folds
  it under Parked on the Study index.
- A subject's `Goals.md` dates never count as overdue on Today. Goals stay as
  the long-range map; the queue is the daily path.

## Interfaces considered

1. **A queue file (chosen).** One note, written by hand or by Claude, that
   reads in Obsidian as a list. It holds no state beyond the checkboxes.
2. **Derive the day's item from the goals**, by rotating subjects and
   splitting steps. Rejected: the steps are too big to split automatically,
   and the order should be the user's to edit in one place.
