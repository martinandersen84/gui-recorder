# Keepwise

**Free Up Space, Not Your Graphs**

Keepwise is a Home Assistant integration that shows how long Home Assistant keeps history and statistics, how much space that takes, and how small your database could be. Then it keeps the database at that size, without losing the graphs you care about.

> [!NOTE]
> **Early version.** Everything below works, but test it on a copy or with a fresh backup first.

## What it does

Keepwise is one page with one **Apply** button. Set how long Home Assistant keeps its history, make exceptions where it matters, clear out what is left of old devices, and apply it all in a way that fits on your disk.

### Set how long history stays

The top of the page shows your database as a ring and three bars below "Set history retention". Drag a handle and see the new size right away.

![History settings made simple: the ring shows your database, bars set how long full detail, long-term statistics and orphaned data stay](https://raw.githubusercontent.com/mooonbooot/keepwise-home-assistant/main/docs/screenshots/keepwise-history.jpg)

- **Set history retention:** three bars, one each for full detail (every single change), long-term statistics (one value per hour) and orphaned data (history of entities that no longer exist). Drag a handle to change how long data is kept. **Tap a handle to type your own duration**, for example 45 days. Stops go up to 5 and 10 years and forever. Long-term statistics start at 7 days and are never kept shorter than full detail: the two handles pull each other along. Keep in mind that history graphs and the logbook show full detail; further back they only have the hourly long-term values. The ring and the sizes next to the bars show right away what the database will be: a smaller size shows the old one struck through, a larger one shows how much is added.

### Exceptions and orphaned data

Not every sensor needs the same history. Give single entities or whole devices their own times, and decide which leftovers of removed devices go.

![Exceptions and a clean house: own durations for single entities or devices, and a card to choose which orphaned data goes](https://raw.githubusercontent.com/mooonbooot/keepwise-home-assistant/main/docs/screenshots/keepwise-exceptions.jpg)

- **Exceptions:** keep single entities or devices longer or shorter than the bars. **Add +** opens a list you can search, sort (largest first, by name, by entity ID, devices first) and filter (only entities, only devices). New exceptions start at *Global*; pick their own times in the table. Tick several rows to set the same times or remove them together.
- **Orphaned data:** switch on "Clean up" on the third bar and the card "What to clean up" opens with **All orphaned data** switched on. You can also keep entities that still had data in the last 30 days or appear on a dashboard. The total shows how many go. "View and pick" lists every entity to pick single ones. Data used by the Energy dashboard is never offered. Entities you deliberately keep are remembered.

### Apply the way that fits

Before anything is deleted, Keepwise checks the free space on your disk: for a backup, for shrinking the file, and for the history that grows when you keep more.

![Apply the way that fits: the simple view offers ready-made ways, the advanced view shows the whole disk](https://raw.githubusercontent.com/mooonbooot/keepwise-home-assistant/main/docs/screenshots/keepwise-apply.jpg)

- **The bar at the bottom** answers one question: how do you want to apply your new settings? It only offers ways that fit on your disk, as cards: for example "Back up database" or "Back up database, Shrink database", each with the free space afterwards. Only if a backup and a shrink do not fit together, it also offers ways that lose something: without a backup, or deleting all old backups. Nothing happens until you press **Apply** and **Start now**.
- **Advanced** (button in the bar; back to the simple view in the ⋯ menu) shows your whole disk to scale: the rest, old backups, the new backup, the database, its empty part and the room a shrink needs for a moment. Switch **Delete old backups** (pick which ones), **Database backup first** (on this disk or on another disk) and **Shrink database** yourself. If something does not fit, the part that sticks out is red and a suggestion such as "Delete 6 GB to fit" fixes it with one click.
- **The window after Apply** lists the steps in the order they run: delete old backups, back up, change history and delete orphaned data, shrink. They tick off one by one. You can close the window; it keeps running and the bar shows the current step. If a step fails, everything after it is skipped; if the backup fails, nothing is deleted. Without a backup, the list ends with a warning you have to tick before the orange button starts.

### And also

- **Clean up every night** (04:30, in the ⋯ menu): applies your settings. As soon as anything differs from Home Assistant's defaults (10 days of full detail, long-term forever, no exceptions), it is required and stays on. At night Keepwise only deletes; the file is shrunk only when you choose it with Apply. The ⋯ menu also has "Discard changes" and "Set to Home Assistant defaults" (takes effect with Apply).
- **Scanning:** while Keepwise scans the database (on the first start or with "Scan again"), the page shows the progress and some cards about where the data comes from. Home Assistant sends a notification when the scan is done. The ⋯ menu has the database details, "Scan again", the documentation and the version.
- Follows Home Assistant's light and dark theme and works on phones. Keepwise adds its own icon to the sidebar.

The panel is in English. A German version follows.

## Common tasks

### Keep detailed history for longer

You open a history graph and it stops after 10 days, or it turns into a smoother hourly line. That is Home Assistant's default: full detail for 10 days, then only the hourly long-term statistics.

- **Easiest:** drag the **Full detail statistics** handle further right, for example to 1 month or 1 year. Keep in mind that full detail is by far the biggest part of the database: the size next to the bar shows how much it adds.
- **Smaller:** leave the global value as it is and add an **exception** (Add +) for the few entities or devices you really want in full detail, for example your outdoor temperature.

### Free up space: where to start

1. **Clean up orphaned data first.** Most databases still hold the history of devices and sensors that no longer exist. Switch on **Clean up** on the third bar. We recommend keeping **Keep if on a dashboard** on, so nothing you still look at disappears.
2. Data used by the **Energy dashboard** is never deleted, whatever you choose.
3. Then shorten **Full detail statistics** if you like, and add exceptions for what you want to keep longer.
4. Press **Apply** and choose a way with **Shrink database**, so the freed space goes back to the disk.

### Not enough disk space to shrink

Shrinking writes a compact copy of what is left after the cleanup and then writes it back, so for a moment it needs up to twice that much free space. If it does not fit, the bar offers no card with **Shrink database**, or Advanced shows the part that sticks out in red. Then:

1. Delete old backups that are stored on this disk (Advanced → **Delete old backups**). Backups that also exist in another location are marked.
2. Lower **Full detail statistics** for now, switch on **Clean up** for orphaned data and add exceptions for the data you definitely want to keep. Data that gets deleted is gone, so set the exceptions first. The less is left, the less room the shrink needs.
3. Apply with **Shrink database**. Afterwards you can set **Full detail statistics** higher again. From then on the database grows back slowly to the new size, and the nightly cleanup keeps it there.

### Not enough space for a backup

If the bar says "No room for a backup on this disk":

1. **Best:** add a network storage (NAS) or a second disk as a backup location: **Settings → System → Storage → Add network storage**, usage **Backup**. Then choose it in Advanced under **Database backup first → Another disk**. Home Assistant writes the backup straight there, so it takes no room on this disk. Cloud locations (Home Assistant Cloud, Google Drive and others) do not help here: Home Assistant writes the backup to this disk first and uploads it afterwards.
2. Or delete old backups that are stored on this disk (Advanced → **Delete old backups**).
3. If you have a backup another way (for example a snapshot of the whole machine), choose a way without a backup. The window then warns that you cannot undo it.
4. Even if nothing fits, cleaning up without a shrink still works: the file does not get smaller, but it stops growing for a long time, because new data fills the freed room inside it.

Your regular automatic backups most likely fail for the same reason, so it is worth fixing either way.

## Privacy

Keepwise runs completely locally. It sends nothing anywhere: no telemetry, no error reports.

## Installation

### Via the Marketplace (custom repository)

1. In Home Assistant, open the **Marketplace** → menu (⋮) → **Custom repositories**.
2. Add `https://github.com/mooonbooot/keepwise-home-assistant` with type **Integration**.
3. Search for **Keepwise**, download it and restart Home Assistant.
4. Go to **Settings → Devices & services → Add integration** and add **Keepwise**.

Keepwise then appears in the sidebar (admins only). The first scan starts once Home Assistant has finished starting. The panel shows the progress and the remaining time. You can close the page meanwhile: the scan runs in Home Assistant, which sends a notification when it is done.

### Manual

Copy `custom_components/keepwise` into the `custom_components` folder of your Home Assistant configuration, restart Home Assistant and add the integration as above.

## Requirements

- Home Assistant with the built-in SQLite database (MariaDB and PostgreSQL are not supported yet).

## How the numbers are calculated

Keepwise opens the database file read-only.

- **Sizes per table** are counted from the file structure: SQLite stores each table as a tree, and only the tree's inner pages (under 1 % of the file) are read. Very large single rows and changes not yet written from the `-wal` file are left out, which hardly matters. "Measure exactly" in the details uses SQLite's `dbstat`, which reads the whole file. If neither works, sizes are estimated from row counts.
- **Sizes per entity** are estimated from the number of entries.
- **Preview:** full detail of each entity is scaled from the days it covers today to the days you choose; long-term values are cut by the share older than the duration you choose.
- **Settings** are stored in Home Assistant's `.storage/keepwise.settings`.

### Deleting orphaned data

Keepwise uses Home Assistant's own tools: `recorder.purge_entities` for raw values and the recorder's clear statistics function for long-term values. Before anything is deleted, Keepwise checks that:

- Home Assistant has finished starting and no database migration is running,
- no integration failed to load (its entities could look unused for the moment),
- the calculation is at most 24 hours old,
- each entity still exists neither in the entity registry nor as a state,
- data used by the Energy dashboard is never deleted.

What was deleted is listed in a notification and in the log.

### Backups

When a way with a backup is chosen, Keepwise asks Home Assistant for a backup of **Home Assistant itself with its database** (no apps, no folders) and waits for it. It goes to this disk or to the network storage or disk you choose, with the password of your automatic backup settings. If the backup fails, nothing is deleted.

Keepwise can also delete old backups from this disk. It lists every backup stored here, newest first, and nothing is selected until you pick it. Only the copy on this disk is deleted; copies in other locations stay.

The room needed is estimated on the safe side:

- **Backup:** half the size of the database file (backups are compressed).
- **Shrink:** up to twice the size of what is left after the cleanup, for a moment.
- **More history:** when you keep more, the database grows over time to its new size, and Keepwise counts that size. With full detail forever it counts one year of growth.

### Applying durations

- **Raw values:** Home Assistant keeps all raw values for `purge_keep_days`. Keepwise sets it to the longest raw duration (the global value or the longest exception), so Home Assistant's own purge never deletes what an exception keeps longer. Entities with a shorter duration are cleaned up by Keepwise every night with the recorder's purge.
- **Long-term values:** Home Assistant keeps them forever and has no setting for it. If you choose a duration, Keepwise deletes older long-term values every night with a task inside the recorder, in small batches.

### The recorder settings file

Home Assistant reads `purge_keep_days` only from YAML. On its first start Keepwise moves the `recorder:` section of `configuration.yaml` into its own file and replaces it with one line:

```yaml
recorder: !include keepwise_recorder.yaml
```

All your recorder options, comments and `!secret` references are moved over unchanged. This also works when the section is an `!include` of another app's file (for example GUI Recorder's `gui_recorder.yaml`) or when there is no section yet. Before changing anything Keepwise saves `configuration.yaml.keepwise-backup` and runs Home Assistant's configuration check afterwards; if the check fails, it puts the old file back. Packages and other unusual setups are left alone; the panel then shows the line to set yourself.

From then on Keepwise only changes the `purge_keep_days` line. Home Assistant reads it at startup, so after a change the panel and Repairs ask for a restart. If you used GUI Recorder before, you can uninstall it afterwards.

### Removing Keepwise

When you remove the integration, Keepwise puts the recorder settings back into `configuration.yaml` (the include line is replaced by the section itself) and deletes its stored data. After a restart Home Assistant cleans up by itself again with the last `purge_keep_days`.

## Feedback

Found a problem or have an idea? [Open an issue](https://github.com/mooonbooot/keepwise-home-assistant/issues/new/choose). For problems, please attach the diagnostics file: **Settings → Devices & services → Keepwise → ⋮ → Download diagnostics**. It contains settings and sizes, no entity names.

## Translations

All texts live in [`translations/keepwise.csv`](translations/keepwise.csv) (one row per text, one column per language). After a change, run:

```bash
python3 tools/build_translations.py
```

## Development

```bash
python -m pytest            # integration and analysis tests (needs pytest-homeassistant-custom-component)
node --test tests/js/*.test.mjs   # panel helper tests
```

## Credits

Keepwise started as a fork of [GUI Recorder](https://github.com/martinandersen84/gui-recorder) (copyright ideaalab), released under the MIT License. Thank you!

## License

MIT, see [LICENSE](LICENSE).
