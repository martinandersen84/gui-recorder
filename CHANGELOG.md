# Changelog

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
