# Keepwise

**Free Up Space, Not Your Graphs**

Keepwise is a Home Assistant integration that shows how long Home Assistant keeps history and statistics, how much space that takes, and how small your database could be.

> [!NOTE]
> **Early version.** You can set global durations and exceptions for entities, devices, areas and labels, and Keepwise saves them. You can delete unused data (history of entities that no longer exist) after a confirmation. Durations are not applied yet: the nightly cleanup comes in the next version.

## What it shows

- **Forecast:** how big the database will be in one year if nothing changes.
- **Possible size:** how small it could be with 30 days of raw values and unused data removed.
- **Current durations:** raw values (`purge_keep_days`) and long-term values (forever).
- **Space used:** raw values, long-term values and unused data, plus the free space on the Home Assistant disk.
- **Unused data:** history of entities that no longer exist in Home Assistant.
- **Database details:** entries, entities with history, empty space in the file, largest entities.

The panel is in English. A German version can be switched on with the language button in the header; the choice is remembered in the browser.

## Privacy

Keepwise runs completely locally. It sends nothing anywhere: no telemetry, no error reports.

## Installation

### Via HACS (custom repository)

1. In Home Assistant, open **HACS** → menu (⋮) → **Custom repositories**.
2. Add `https://github.com/mooonbooot/keepwise-home-assistant` with type **Integration**.
3. Search for **Keepwise**, download it and restart Home Assistant.
4. Go to **Settings → Devices & services → Add integration** and add **Keepwise**.

Keepwise then appears in the sidebar (admins only). The first calculation starts right away; on large databases it can take a few minutes. The panel shows a spinner, the current step and the elapsed time. You can close the page meanwhile: the calculation runs in Home Assistant.

### Manual

Copy `custom_components/keepwise` into the `custom_components` folder of your Home Assistant configuration, restart Home Assistant and add the integration as above.

## Requirements

- Home Assistant with the built-in SQLite database (MariaDB and PostgreSQL are not supported yet).

## How the numbers are calculated

Keepwise opens the database file read-only. Sizes per table come from SQLite's `dbstat` (shown as "measured"); if that is not available they are estimated from row counts. Sizes per entity are estimated from the number of entries. The forecast assumes raw values stay at their current duration and long-term values keep growing as in the last 30 days. If `auto_purge` is off, raw values are assumed to keep growing as well. The suggestion keeps long-term values for 3 years. Settings are stored in Home Assistant's `.storage/keepwise.settings`. Unused data is deleted with Home Assistant's own tools: `recorder.purge_entities` for raw values and the recorder's clear statistics function for long-term values. Only entities that exist neither in the entity registry nor as a state are deleted.

## Translations

All texts live in [`translations/keepwise.csv`](translations/keepwise.csv) (one row per text, one column per language). After a change, run:

```bash
python3 tools/build_translations.py
```

## Credits

Keepwise started as a fork of [GUI Recorder](https://github.com/martinandersen84/gui-recorder) (copyright ideaalab), released under the MIT License. Thank you!

## License

MIT, see [LICENSE](LICENSE).
