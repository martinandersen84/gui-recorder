# Keepwise

**Free Up Space, Not Your Graphs**

Keepwise is a Home Assistant integration that shows how long Home Assistant keeps history and statistics, how much space that takes, and how small your database could be.

> [!NOTE]
> **Early version.** You can set global durations and exceptions for entities, devices, areas and labels, and Keepwise saves them. You can delete unused data (history of entities that no longer exist) after a confirmation. Durations are not applied yet: the nightly cleanup comes in the next version.

## What it does

- **Possible size:** how small the database could be with 30 days of raw values, 3 years of long-term values and unused data removed. One click fills in these durations.
- **Durations:** set how long raw values and long-term values are kept, globally and as exceptions for entities, devices, areas or labels. The save bar shows the expected savings. **Save only** applies them in the nightly cleanup; **Apply and clean up** applies them right away and first asks whether all exceptions are in place.
- **Space used:** raw values, long-term values and unused data, plus the free space on the Home Assistant disk.
- **Unused data:** history of entities that no longer exist in Home Assistant, with the date of their last data. Data the energy dashboard uses or that is named on a dashboard is marked and left out of "Select all". Deleting asks for confirmation and offers to create a Home Assistant backup first.
- **Database details:** entries, entities with history, empty space in the file, largest entities.
- **Nightly cleanup** (around 4:30): deletes raw and long-term values older than their duration. The panel shows the last cleanup and how much it freed.
- **Shrink file now:** after a big cleanup the file keeps empty space until Home Assistant repacks it (monthly). Keepwise repacks right away after a big cleanup if there is enough free disk space, and offers a button in the details.
- Warnings if Home Assistant's automatic cleanup (`auto_purge`) or repack (`auto_repack`) is switched off, or if the nightly cleanup is off.

The panel is in English. A German version can be switched on with the language button in the header; the choice is remembered in the browser.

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
- **Forecast and suggestion:** raw values stay at their current duration; long-term values grow as in the last 30 days. If `auto_purge` is off, raw values keep growing too. The suggestion keeps long-term values for 3 years.
- **Settings** are stored in Home Assistant's `.storage/keepwise.settings`.

### Deleting unused data

Keepwise uses Home Assistant's own tools: `recorder.purge_entities` for raw values and the recorder's clear statistics function for long-term values. Before anything is deleted, Keepwise checks that:

- Home Assistant has finished starting and no database migration is running,
- no integration failed to load (its entities could look unused for the moment),
- the calculation is at most 24 hours old,
- each entity still exists neither in the entity registry nor as a state,
- energy dashboard statistics are only deleted when you select them yourself.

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
