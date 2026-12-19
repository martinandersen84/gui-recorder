# Keepwise

**Free Up Space, Not Your Graphs**

Keepwise is a Home Assistant integration that shows how long Home Assistant keeps history and statistics, how much space that takes, and how small your database could be. Then it keeps the database at that size, without losing the graphs you care about.

> [!NOTE]
> **Early version.** Everything below works, but test it on a copy or with a fresh backup first.

![Keepwise in the light theme](docs/screenshots/light.png)

## What it does

Keepwise is one page with one save button.

- **How long your database keeps history:** three bars, one each for full detail (every single change), long-term statistics (one value per hour) and removed entities (history of entities that no longer exist). Drag a handle to change how long data is kept. **Tap a handle to type your own duration**, for example 45 days. Stops go up to 5 and 10 years and forever. Long-term statistics start at 7 days and are never kept shorter than full detail: the two handles pull each other along. Keep in mind that history graphs and the logbook show full detail; further back they only have the hourly long-term values. The ring and the sizes next to the bars show right away what the database will be: a smaller size shows the old one struck through, a larger one shows how much is added.
- **Exceptions:** keep single entities or devices longer or shorter than the bars.
- **Removed entities:** switch on "Clean up" on the third bar and the card below opens: clean up all removed entities, or keep those that still had data in the last 30 days or appear on a dashboard. The total shows how many go. "View and pick" lists every entity to pick single ones. Data used by the Energy dashboard is never offered. Entities you deliberately keep are remembered.
- **Clean up every night** (04:30): applies your settings. As soon as anything differs from Home Assistant's defaults (10 days of full detail, long-term forever, no exceptions), it is required and stays on.
- **Save bar,** in the order things happen: **Back up first** (on by default) creates a Home Assistant backup with the database before anything is deleted. The **Home Assistant disk** bar shows the space the backup and the shrink need (hover for details). **Shrink file** gives freed space back to the disk. **Clean up every night** keeps it that way. Under the save button you see the expected size and "Discard changes". The ⋯ menu has "Reset to Home Assistant defaults".
- **Before anything is deleted,** a window lists what changes. You confirm with a checkbox that deleted data can only be brought back from a backup. If the backup fails, nothing is deleted.
- **Scanning:** while Keepwise scans the database (on the first start or with "Scan again"), the page shows the progress and some cards about where the data comes from. Home Assistant sends a notification when the scan is done. The ⋯ menu has the database details, "Scan again", the documentation and the version.
- Follows Home Assistant's light and dark theme and works on phones. Keepwise adds its own icon to the sidebar.

![Keepwise in the dark theme](docs/screenshots/dark.png)

The panel is in English. A German version follows.

## Common tasks

### Keep detailed history for longer

You open a history graph and it stops after 10 days, or it turns into a smoother hourly line. That is Home Assistant's default: full detail for 10 days, then only the hourly long-term statistics.

- **Easiest:** drag the **Full detail statistics** handle further right, for example to 1 month or 1 year. Keep in mind that full detail is by far the biggest part of the database: the size next to the bar shows how much it adds.
- **Smaller:** leave the global value as it is and add an **exception** (Add +) for the few entities or devices you really want in full detail, for example your outdoor temperature.

### Free up space: where to start

1. **Clean up removed entities first.** Most databases still hold the history of devices and sensors that no longer exist. Switch on **Clean up** on the third bar. We recommend keeping **Keep if on a dashboard** on, so nothing you still look at disappears.
2. Data used by the **Energy dashboard** is never deleted, whatever you choose.
3. Then shorten **Full detail statistics** if you like, and add exceptions for what you want to keep longer.
4. Switch on **Shrink file** so the freed space goes back to the disk, and press **Save and clean up**.

### Not enough disk space to shrink

Shrinking writes a temporary copy of the cleaned-up database, so it needs about that much free space. If the disk is too full, the save bar says so under **Shrink file**. Then shrink in two rounds:

1. Lower **Full detail statistics** for now, switch on **Clean up** for removed entities and add exceptions for the data you definitely want to keep. Data that gets deleted is gone, so set the exceptions first.
2. Save and clean up with **Shrink file** on. The database is now small enough to shrink.
3. Afterwards you can set **Full detail statistics** higher again. From then on the database grows back slowly to the new size, and the nightly cleanup keeps it there.

### Not enough space for a backup

If **Back up first** says "Too little room for a backup":

1. **Best:** add a network storage (NAS) as a backup location: **Settings → System → Storage → Add network storage**, usage **Backup**, then select it in **Settings → System → Backups**. Home Assistant then writes the backup there.
2. Or free space on the Home Assistant disk first, for example by deleting old backups that are stored locally.
3. If you have a backup another way (for example a snapshot of the whole machine), you can switch off **Back up first**. Keepwise then asks you to confirm that deleted data cannot be brought back.

Your regular automatic backups most likely fail for the same reason, so it is worth fixing either way.

## Privacy

Keepwise runs completely locally. It sends nothing anywhere: no telemetry, no error reports.

## Installation

### Via HACS (custom repository)

1. In Home Assistant, open **HACS** → menu (⋮) → **Custom repositories**.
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

### Deleting data of removed entities

Keepwise uses Home Assistant's own tools: `recorder.purge_entities` for raw values and the recorder's clear statistics function for long-term values. Before anything is deleted, Keepwise checks that:

- Home Assistant has finished starting and no database migration is running,
- no integration failed to load (its entities could look unused for the moment),
- the calculation is at most 24 hours old,
- each entity still exists neither in the entity registry nor as a state,
- data used by the Energy dashboard is never deleted.

What was deleted is listed in a notification and in the log.

### Backups

With **Back up first** switched on, Keepwise creates a backup before it deletes anything, **always including the database**. It uses the locations, password, apps and folders of your automatic backup settings (Settings → System → Backups), so backups have to be set up there. It shows the age of the last backup that includes the database.

Home Assistant writes a backup to its own disk first, even when it goes to a cloud location, and compresses it. Keepwise estimates the backup at about 40 % of the database file and warns when that does not fit.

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
