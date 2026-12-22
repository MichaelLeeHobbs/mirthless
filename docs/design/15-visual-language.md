# 15 — Visual Language

GalvaniGraph looks like a calm, precise clinical instrument panel. Operators watch it all day, so the UI favours legibility under pressure: hairline borders over heavy shadows, tabular numerals for every metric, and five status colours that mean the same thing on every page. Light and dark modes are equally finished, because many hospital IT shops run light.

This doc is the rulebook. The values live in code; the rules below say how to use them. The `create-ui` skill (`.claude/skills/create-ui/SKILL.md`) is the workflow that points agents here.

## Where it lives

| What | File | Notes |
|---|---|---|
| Tokens: colours per mode, radius, fonts, tag colours | `packages/web/src/styles/tokens.ts` | The only file with colour literals (plus `theme.ts`). |
| MUI theme: palette, type scale, component overrides | `packages/web/src/styles/theme.ts` | Overrides make pages consistent without per-page styling. |
| Status meaning | `packages/web/src/lib/status.ts` | Maps channel states and message statuses to a level. |
| Shared page parts | `packages/web/src/components/common/` | `PageHeader`, `StatusChip`/`StatusDot`/`ChannelStateChip`/`MessageStatusChip`, `ConfirmDialog`, `UnsavedChangesBar`, `states/` (`EmptyState`, `ErrorState`, `TableSkeleton`, `LoadingBlock`). |
| Screenshot check | `scripts/shots/` (`pnpm shots`) | Renders pages against a fake API in light, dark and phone sizes. |
| Lint guards | `eslint.config.js` (visual language block) | Blocks hex/rgb colours, inline font stacks and browser popups in `packages/web/src`. |

## Rules

### Colour

- **Colours come from the theme.** In `sx`, use palette paths: `'text.secondary'`, `'divider'`, `'surfaceSunken'`, `'status.critical'`. In code that needs a value, use `useTheme()`. Never write a hex, `rgb()` or `hsl()` literal in `packages/web/src` outside `styles/`; lint fails it.
- **Need a new colour?** Add it to `tokens.ts` for both modes, then use it through the theme. If only one page would use it, it probably isn't needed.
- **Status colours are reserved.** `palette.status` has five levels, and they are never used as decoration:

  | Level | Means | Channel state | Message status |
  |---|---|---|---|
  | `healthy` | Nominal | STARTED | SENT |
  | `warning` | Needs attention, not failed | PAUSED | QUEUED |
  | `critical` | Action required | STOPPED | ERROR |
  | `info` | In flight, informational | | RECEIVED, TRANSFORMED, FILTERED |
  | `neutral` | Inert, no signal | UNDEPLOYED | anything else |

  Decide the level with `lib/status.ts`, then render it with `StatusChip`, `StatusDot`, `ChannelStateChip` or `MessageStatusChip`. Don't map a status to a colour by hand on a page.
- **Meaning never depends on colour alone.** A status chip carries its label; a dot carries a `title`. Error counts are numbers, not just red.
- **Tag colours are user data.** Render them with `TagChips` (or `contrastText()` for the label colour) so the text stays readable on any tag colour. A new tag starts at `TAG_COLOR.default`.

### Type

- **One sans stack** (`FONT_FAMILY_SANS`, self-hosted Inter Variable) set by the theme. Use `Typography` variants from the theme's compact scale; don't set `fontSize` to invent new heading sizes.
- **Monospace for machine text:** IDs, message content, HL7, code, keys and log lines use `FONT_FAMILY_MONO` from `styles/tokens.ts`. Never write a font stack inline; lint fails it.
- **Numbers are tabular.** Tables and chips already set `tabular-nums`. Metric tiles do too; keep it when adding new number displays.
- **Overline** (uppercase, 0.08em tracking) is for section labels and table heads, which the theme already applies.

### Surfaces and shape

- **Paper and Card** are flat (`elevation 0`) with a 1px `divider` border and `RADIUS.lg` (12px). Don't add `boxShadow` to make something stand out; menus and popovers are the only floating surfaces.
- **Radius scale:** `RADIUS.sm` 6 (chips, tooltips), `md` 8 (buttons, inputs, list items), `lg` 12 (panels), `pill` 999.
- **Raised and sunken:** `surfaceRaised` for nested panels and menus, `surfaceSunken` for table heads, code blocks and log consoles. Both follow the mode.

### Layout and page anatomy

- **Every page starts with `PageHeader`**: title, one line saying what the page is for, primary actions on the right. One primary (contained) button per page; the rest are outlined.
- **States are not blank space.** Loading uses `TableSkeleton` or `LoadingBlock`, empty uses `EmptyState` with the next action, and failure uses `ErrorState` with retry. A failed request must never look like "no data": a list that could not be read leaves its empty text and its zeros out, and keeps the rows of an earlier read under the error. After an earlier read that found nothing, only the error stays. A page or section whose list has an empty text has a case in `packages/web/src/pages/__tests__/failed-list.test.tsx` (#625). A form, a comparison, a field or a search that depends on a read says that it failed too, and does not answer from what it starts with; `failed-read.test.tsx` beside it holds those (#631, #636).
- **Admin lists** are a table inside a Paper, with row actions as icon buttons with tooltips. A disabled action's tooltip says which permission it needs.
  - The row's name links to its editor, so opening an item is one click.
  - An "Enabled" column is a small `Switch` (one click, with an `aria-label` naming the row). It is never a coloured "Enabled/Disabled" or "Yes/No" chip.
  - Row icon buttons are neutral, including delete. The red belongs on the confirm button in `ConfirmDialog`.
  - Show `TablePagination` only when the list has more than one page at the smallest page size. A three-row list has no pager.
- **Labels are words, not enums.** Show server identifiers (`CHANNEL_ERROR`, `USER_LOGIN`, `admin`, `STARTED`) through `humanize()` in `lib/format.ts`, so they read "Channel error", "User login", "Admin", "Started". Status chips do this for you.
- **Breadcrumbs** live in the app bar, built from the URL by `lib/breadcrumbs.ts`, so every page has one and pages never render their own. A new top-level page gets its crumb by being in `nav-items.tsx`; a new nested route (a record under a list) needs a case in `breadcrumbsFor`. The breadcrumb is the way back, so don't add a separate "Back to ..." button.
- **Detail pages** put their primary action in `PageHeader`'s `actions`. A record with a live state (a channel) shows it in the header too, with a link to what is failing, so the failure is visible while editing. Put that state in `PageHeader`'s `meta` line, not among the actions. Page tabs are flat underline tabs (`borderBottom: 1, borderColor: 'divider'`), not tabs inside a `Paper`.
- **Monitoring pages lead with what needs attention.** The dashboard's Needs attention panel lists stopped and erroring channels, worst first, each with a labelled link to its failed messages, and renders nothing when all is well. Secondary page actions (import, export) are text buttons; controls that change a table (columns, grouping, view) sit beside it, not in the header.
- **Header**: logo and breadcrumbs on the left, "Jump to" centred, theme and account on the right. On phones the trail collapses to the current page (tap the ellipsis for the rest) and "Jump to" is an icon on the right.
- **Phones (under 900px, MUI `md`)**: the sidebar is an overlay that starts closed, and pages scroll vertically with no horizontal page scroll. Wide tables scroll inside their own container.
- **Phone lists (under 600px, MUI `sm`)** keep name, status and row actions on screen: put `HIDE_ON_PHONE` from `lib/responsive.ts` on secondary columns (header and body cell), and use icon buttons with tooltips for row actions. Long filter bars show their main search and put the rest behind a "Filters" button. The theme already halves table cell padding, sizes tabs to their labels and hides the pager's rows-per-page picker on phones.
- **Code and message text** use the editors in `components/editors`, never Monaco directly (lint enforces it): `ScriptEditor` for scripts (give it a `label`, the script's `language` and `onLanguageChange`, and a `surface` naming its code template context), `TextEditor` for HL7, JSON or plain text, `CodeDiffEditor` for comparisons. They share one frame, so a host only sizes them. Inside the channel editor, `ScriptDataTypeContext` gives every script editor the channel's data type.

### Interaction

- **Never use the browser's popups.** `window.confirm`, `alert` and `prompt` can't be styled or tested, so lint fails them. Confirm with `ConfirmDialog`. For a destructive action, name the target in the message and use `severity="error"`.
- **Forms save from one place.** A form page with several fields shows `UnsavedChangesBar` at the bottom only while something changed (Discard, Save, Ctrl+S), marks edited fields, blocks saving while a field is invalid, and asks before navigating away with unsaved changes, also while a save runs, because it can still fail.
- **An editor keeps what was typed.** It fills its form from the server only while nothing is unsaved, sends the revision the form was filled from, takes no input while its save runs (`inert` on the fields; a dialog can't be closed then either), and keeps unsaved edits on screen when a later read fails. A field that sets others when it changes does so in its change handler, never in an effect, which also runs when the form is filled (D-441).
- **Fewest clicks.** Anything a user goes to often is one click from its list (the row name links to it) and reachable from the Ctrl+K / ⌘K "Jump to" palette in the header. A new page in `components/layout/nav-items.tsx` appears in the sidebar and the palette together. A new frequent action belongs in the palette's actions (`CommandPalette.tsx`), gated by the same permission as its button.
- **Focus is always visible.** The theme draws a 2px primary outline on `:focus-visible` for every control. Don't remove it; hover-only affordances must also appear on focus.
- **Motion is minimal** and the theme switches it off under `prefers-reduced-motion`.

## Verify a UI change

1. `pnpm build`, then `pnpm lint` (it type-checks tests against the built packages) and the web tests.
2. Start the web dev server (`pnpm dev:web`) and run `pnpm shots` (or `pnpm shots --only dashboard,alerts`). It writes `shots/<page>.<light|dark|phone>.png` and exits 1 if a page threw.
3. **Look at every image** for the pages you touched: both modes, plus the phone size. Check that text is readable, status reads the same as on other pages, and nothing overflows.
4. A page that needs data the fake API doesn't serve gets a branch in `scripts/shots/fixture.mjs`. A new page gets an entry in `PAGES` in `scripts/shots/shots.mjs`. Use synthetic data only, never real PHI.

`pnpm shots` needs a Playwright Chromium. Run `pnpm exec playwright install chromium` once, or set `CHROMIUM_PATH` to an existing Chromium.

## Reference pages

When building something new, copy the closest of these:

| Pattern | Page | Why it's the reference |
|---|---|---|
| Monitoring dashboard | Dashboard (`pages/DashboardPage.tsx`) | Metric tiles with status accents, grouped table, status chips. |
| Admin list and edit | Users (`pages/UsersPage.tsx`), Tags (`pages/TagsPage.tsx`) | `PageHeader`, table in Paper, row actions, dialog editor. |
| Triage worklist | Traffic (`pages/TrafficPage.tsx`) | Summary tiles above a filtered list of what needs attention. |
| Dense detail browser | Message browser (`pages/MessageBrowserPage.tsx`) | Filters, monospace IDs, status per connector. |
| Read-only status | System Info (`pages/SystemInfoPage.tsx`) | Status strip first, then label/value fact panels; sub-views as tabs in the path (`/system/logs`). |
| Long-form editor | Channel editor (`pages/ChannelEditorPage.tsx`) | Tabs, accordions for advanced settings. |
| Settings form | Settings (`pages/SettingsPage.tsx`) | Sections from a catalog, label and help beside each control, save bar only while dirty. |
