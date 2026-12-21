# Changelog

## 0.14.3

- An interrupted cleanup can be finished. Each scan counts, in the database itself, what the saved durations say should already be gone. If that is a noticeable amount, a notice says so, the preview shows the smaller database, and Apply offers "Finish the last cleanup". Before, the panel assumed the database already matched the saved settings and offered nothing to apply.

## 0.14.2

- Fast delete goes through the database file once, in order, and removes everything due on the way (orphaned data in one pass, older history of all durations in one pass). Before, it deleted entity by entity, and because the entries of one entity are spread over the whole file, almost every entry meant another spot on the disk. It also uses a larger SQLite cache while it runs.

## 0.14.1

- While deleting, the window shows how much data is gone so far (GB with three decimals, estimated from the entries) and a small live log below: which entities lost how many entries (fast delete), or how many entries Home Assistant deleted since the last look.

## 0.14.0

- Deleting no longer stops after an hour. Keepwise waits as long as rows keep disappearing and gives up only after about 10 minutes without progress.
- Apply deletes everything first (orphaned data, older history and long-term values) and shrinks only afterwards. If deleting is not complete, shrinking is skipped instead of failing.
- New "Fast delete" switch in the window (off by default): deletes orphaned data and older history in large batches with Keepwise's own recorder task instead of Home Assistant's slow rounds. The nightly cleanup always uses Home Assistant's own way.
- Progress is weighted by the amount of data per step, shows two decimals and how many entries are left, and the time left appears only after a few minutes and moves smoothly.
- Window: "Save settings" no longer mentions purge_keep_days, "Set nightly cleanup" has a gear, delete steps a trash can, the no-backup row has the checkbox on the left and is yellow, and a "Good to know" box explains that it runs in the background.
- Restart is the last step, highlighted as yours, with "Restart now" and "Later". After the restart Keepwise checks the value and says the settings are active (notification and panel).
- A status line shows the last nightly cleanup with its result and its log.
- While scanning, a banner explains what Keepwise is doing, and the ring says "Reading your database…".
- A failed cleanup is no longer shown as "The scan failed".
- Without shrink, the window and the log explain that the file keeps its size because SQLite reuses the freed space.

## 0.13.2

- Fix: Keepwise now takes over the recorder section when `configuration.yaml` also has packages. A top-level `recorder:` after an empty line was mistaken for one inside a package, so purge_keep_days was never set.
- Window after Apply: a progress bar with percent and time left, and "Save settings" as the first step (it says when a restart is needed). Reopened windows name every step the same way.
- The bar shows a spinner and the progress while a cleanup runs, and says that a notification follows. Afterwards it shows the result or the error, with "Show log".
- "Show log" (also in the ⋯ menu) lists what the last cleanup did, step by step, including history the recorder is still deleting in the background.
- One notification when a cleanup started in the panel ends, and at night only when it fails. The old "leftover data deleted" notification is gone.

## 0.13.1

- Orphaned data can be cleaned up while some integrations are not loaded (for example because their server is switched off). Their entities stay in the entity registry, so they never count as orphaned and are never deleted.
- An error found before the start shows at the step it belongs to.
- "What to clean up": every switch can be off, so orphaned data is picked by hand only.
- Exceptions: a ✕ in the selection bar clears the selection.
- Advanced view: tiny parts of the disk no longer sit under the next one; the orphaned part of the database has straight edges; "Rest" is now "Home Assistant"; a little more room above the disk and less below.
- The slider bubble shows "Home Assistant default" in the slider's colour with white text. Lighter lines in the ⋯ menu.

## 0.13.0

- Advanced view: the free space shows only above Apply, not in the disk bar; every part of the disk is at least 15 px wide; the switches line up with the bottom of Apply.
- "What to clean up" starts with "All orphaned data" switched on. "View and pick · 1,418 entities ›" with the same hover underline as "Add +". Switching on "Clean up" lights up only the edge of the card, from top to bottom.
- One switch size and five font sizes across the whole panel.
- ⋯ menu in groups: nightly cleanup; discard changes and "Set to Home Assistant defaults"; scan again, database details, simple/advanced view; documentation, report a problem, version.
- "Set history retention" above the bars, "Where do my 27 GB come from?" in the header, "Your database" centred over the ring.
- Adding exceptions: sort and filter next to the search; new exceptions start at Global, without a duration picker.
- Window after Apply without a backup: the warning is a step with a checkbox that has to be ticked before starting.
- README: text and the three pictures mixed by topic.

## 0.12.4

- Fixed: the chevron after "View and pick" was large and sat on its own line.
- README: three new pictures with callouts (history settings, exceptions and cleanup, applying) instead of one screenshot.

## 0.12.3

- "Connect another disk" opens the storage settings in a new window, with the usual external-link icon.
- "View and pick" ends with a chevron instead of an arrow.
- The lists for old backups and for the backup location have a help button in the top right corner and more room around their content.

## 0.12.2

- "Delete old backups" no longer opens the list right away; "Select" opens it.
- Hovering a switch only highlights its area and its part of the disk. A new backup or the room for a shrink appears on the disk once the switch is on.

## 0.12.1

- Advanced view follows the design more closely: the disk takes three quarters of the width, so what does not fit runs past its edge in red, and the other disk sits next to it.
- The database block shows long-term statistics and orphaned data as thin stripes; "Free afterwards" marks the room a shrink gives back.
- Hovering a switch lights up its area and its part of the disk, and shows the part as a preview while the switch is off.
- The free space sits above Apply on the right; smaller switches, "Select ^" chips and suggestions with a pointer, as in the design.

## 0.12.0

- New bar at the bottom. The simple view offers only the ways that fit on your disk, as cards with the free space afterwards ("Back up database", "Back up database, Shrink database", and only when needed: without a backup, or deleting old backups). The first card is chosen already unless it loses something.
- Advanced view: the whole disk to scale (rest, old backups, new backup, database, empty part, room a shrink needs), switches for "Delete old backups" (pick which), "Database backup first" (this disk or another disk such as a network storage) and "Shrink database", red overflow and one-click suggestions ("Delete 6 GB to fit").
- The window after Apply lists the steps in order and ticks them off; it can be closed while it runs. If a step fails, the rest is skipped and "Try again" runs it once more. Without a backup, the button is orange.
- Old backups on this disk can be deleted before the cleanup; copies in other locations stay.
- The backup before a cleanup contains Home Assistant with its database only (no apps, no folders).
- Room estimates: backup 50 % of the database file, shrink up to twice what is left.
- "Clean up every night", "Discard changes" and the switch back to the simple view moved to the ⋯ menu. At night Keepwise only deletes; it shrinks only when chosen with Apply.
- Phones: a small bar with the free space, the chosen way and Apply; cards, Advanced and the window open from the bottom.
- Removing Keepwise puts the recorder settings back into configuration.yaml.
- README: "Marketplace" instead of HACS, new bar, backups and space.

## 0.11.0

- "Orphaned data" instead of "Removed entities"; the card is called "What to clean up", with a new help text and "Total data removed".
- "View and pick" and "Add +" sit at the bottom edge of their cards.
- Ring: title centred, the growth factor ("2.0× today") in the pill on the ring, laps with a clear shadow.
- Exceptions: ↑/↓ for long-term too, ↗/↘ in the size column, "+X / month" instead of "grows" for forever.
- README with one screenshot.

## 0.10.0

- Full detail and long-term pull each other along: long-term shorter than full detail takes full detail with it.
- "Forever" shows today's size and the growth per month, for both bars.
- Ring: growth beyond today is drawn lap by lap, with a "3.8×" label.
- "Discard changes" under the save button and "Reset to Home Assistant defaults" in the ⋯ menu (with confirmation, applies on save).
- Removed entities card: as tall as the exceptions card, a short yellow glow when cleanup is switched on, entity counts only, "View and pick".
- Exceptions: clearer bulk menus ("Set full detail", "Set long-term"), long-term highlight in its own colour.

## 0.9.0

- Back up first: the backup always includes the database (with the locations and password of the automatic backup settings). Keepwise estimates whether it fits on the Home Assistant disk and says so under the switch and in the confirmation.
- Confirmation: a required checkbox before anything is deleted.
- Save bar in the order things happen: back up, disk, shrink, nightly cleanup. The disk bar shows the space for the backup and the shrink; the expected size moves under the save button; every entry has two lines.
- Ring: when the database grows, today's size is one full circle and the growth runs on as extra laps ("3.8× today").
- Fixed: tooltips in the save bar ran out of their box.
- Smaller: "Your database", aligned titles, bold sizes, light arrows on the handles, smoother handles, optically centred button text, full-width empty text for exceptions.
- README: common tasks, including what to do when there is not enough space for a backup or a shrink.

## 0.8.0

- Fixed: after an update the browser could keep old panel files (texts showed as keys like `ring.title`). The panel's files now live under a path with the version.
- Fixed: the labels under the bars now line up with the handles.
- Green "Save and clean up" button; switches no longer use the full detail blue.
- Removed entities card stays small until "Clean up" is on; then it shows "All removed entities", the two keep rules and a total.
- Save bar: new order, the disk bar shows what a shrink needs, its details open on hover, the bar no longer wraps.
- Tooltips share one style; the bar tooltip has a coloured head for "Current value" and "Home Assistant default".
- Long-term forever shows an estimate of the growth per year.
- Hover highlights, handles glide into their stops, softer scan spinner, centred ⋯ button, external link icons, "Add +" for exceptions, a title for the story card.

## 0.7.0

- Clearer texts: "How long your database keeps history", a title and help for the database ring, a one-line tagline, and "Removed entities" instead of "Leftover data".
- Bars: stops at 5 and 10 years; long-term statistics are never shorter than full detail and start at 7 days. A longer duration shows "+ size" instead of a struck-through size.
- Back up first: a switch in the save bar (on by default) with the age of the last backup; the confirmation warns when it is off.
- While scanning, only the ring (with a spinner) and the bars are shown. A notification is sent after every scan, not only the first one.
- Design closer to Home Assistant: font sizes, card corners, clearer switches in the dark theme, a stronger save bar and button, colour accents for exceptions and removed entities, a title for the disk bar.
- Removed entities list: the header shows what will be deleted, the rules are on the left, the search is on the right, new column order.
- Add exception dialog: expand groups with the arrow on the left; the list no longer jumps.
- Own sidebar icon and brand images (shown in Home Assistant 2026.3 and later).
- README with screenshots.

## 0.6.0

- New panel: one page with three history bars (drag or tap the handle), a live ring, exceptions, leftover data, nightly cleanup and shrink switches and one save button. Light and dark theme, phone layout, bundled Figtree font.
- One save command: "Save" or "Save and clean up…" with a short list of the changes, the age of the last backup and "Back up, then clean up". A failed backup deletes nothing.
- Leftover data: "Keep if newer than 30 days / on a dashboard" rules, a list to pick single entities, deliberately kept entities are remembered. Energy dashboard data is never offered.
- Exceptions for entities and devices (older area and label exceptions keep working).
- Nightly cleanup is required as soon as the settings differ from Home Assistant's defaults.
- First scan: much faster again. The fast size count failed while Home Assistant was writing (the -wal file was reset under it) and fell back to reading the whole file; it now reads from a fixed snapshot and retries. If it still falls back, the reason is logged and the progress is weighted for the slow method, page by page.
- Progress with two decimals; the remaining time only shows once it can be estimated.
- Notification when the first scan is done.

## 0.5.0

- Durations are applied now:
  - nightly cleanup around 4:30 (can be switched off), or right away with "Apply and clean up";
  - raw values via the recorder's purge, long-term values via a task inside the recorder;
  - before durations get shorter, a check lists the exceptions that are kept longer and offers a backup.
- Keepwise manages `purge_keep_days`: on its first start it moves the `recorder:` section into `keepwise_recorder.yaml` (backup, configuration check, undo on errors) and sets it to the longest raw duration. A restart is offered in the panel and in Repairs.
- Shrink the database file: automatically after a big cleanup (if there is enough free space) and with a button in the details.
- Shows the last cleanup; warnings when the nightly cleanup or `auto_repack` is off.

## 0.4.0

- Set global durations for raw and long-term values, with custom values.
- Exceptions for entities, devices, areas and labels: search with filter and sorting, groups that can be expanded, bulk changes. The inherited value is marked in each list.
- Save bar with the expected savings; settings are stored, durations are not applied yet.
- Delete unused data (history of entities that no longer exist):
  - shows when each entity last had data, and marks data used by the energy dashboard or named on a dashboard;
  - "Select all" and "Fill in suggestion" leave out energy statistics, dashboard entities and data from the last 30 days by default;
  - checks the last Home Assistant backup and can create one first;
  - blocked while integrations fail to load, while Home Assistant starts, or when the calculation is older than 24 hours;
  - lists what was deleted in a notification and the log.
- Much faster calculation: table sizes are counted from the file structure (including changes still in the -wal file) instead of reading the whole file. "Measure exactly" in the details still reads everything.
- The first calculation waits until Home Assistant has started.
- Progress bar with percent, remaining time and start time; it updates smoothly and appears while Home Assistant is still starting.
- Links to the documentation and to report a problem; diagnostics download.

## 0.1.0

- First version: read-only overview of the recorder database.
