# Keepwise

**Free Up Space, Not Your Graphs**

Keepwise is a Home Assistant integration that shows how long Home Assistant keeps history and statistics, how much space that takes, and how small your database could be.

> [!NOTE]
> **Early version.** Everything below works, but test it on a copy or with a fresh backup first.

## What it does

Keepwise is one page with one save button.

- **Keep history for:** three bars, one each for full detail (every single change), long-term statistics (one value per hour) and leftover data (history of entities that no longer exist). Drag a handle to change how long data is kept, or tap it to type a value. The ring and the sizes next to the bars show right away what the database will be.
- **Exceptions:** keep single entities or devices longer or shorter than the bars.
- **Leftover data:** switch on "Clean up" to delete it with the next save. By default it keeps entities that still had data in the last 30 days; "View all" lets you pick single ones. Data used by the Energy dashboard is never offered. Entities you deliberately keep are remembered.
- **Clean up every night** (04:30): applies your settings. As soon as anything differs from Home Assistant's defaults (10 days of full detail, long-term forever, no exceptions), it is required and stays on.
- **Shrink file:** after a cleanup, gives the freed space back to the disk (needs free space for a temporary copy).
- **Save and clean up…** appears when something gets shorter or leftover data is included. It lists what changes, shows the age of the last backup and can create one first. If the backup fails, nothing is deleted.
- **First scan:** the page shows the progress and some cards about where the data comes from; Home Assistant sends a notification when it is done. The ⋯ menu has the database details, "Scan again", the documentation and the version.
- Follows Home Assistant's light and dark theme and works on phones.

The panel is in English. A German version follows.

## Privacy

Keepwise runs completely locally. It sends nothing anywhere: no telemetry, no error reports.

## Installation

### Via HACS (custom repository)

1. In Home Assistant, open **HACS** → menu (⋮) → **Custom repositories**.
2. Add `https://github.com/mooonbooot/keepwise-home-assistant` with type **Integration**.
3. Search for **Keepwise**, download it and restart Home Assistant.
4. Go to **Settings → Devices & services → Add integration** and add **Keepwise**.

Keepwise then appears in the sidebar (admins only). The first calculation starts once Home Assistant has finished starting. The panel shows the current step, the percentage and the remaining time. You can close the page meanwhile: the calculation runs in Home Assistant.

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

### Deleting unused data

Keepwise uses Home Assistant's own tools: `recorder.purge_entities` for raw values and the recorder's clear statistics function for long-term values. Before anything is deleted, Keepwise checks that:

- Home Assistant has finished starting and no database migration is running,
- no integration failed to load (its entities could look unused for the moment),
- the calculation is at most 24 hours old,
- each entity still exists neither in the entity registry nor as a state,
- data used by the Energy dashboard is never deleted.

What was deleted is listed in a notification and in the log. If backups are set up, Keepwise checks the age of the last backup that includes the database and can create one first (`backup.create_automatic`).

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
