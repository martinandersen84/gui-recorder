"""Constants for Keepwise. The version lives only in manifest.json."""

DOMAIN = "keepwise"

PANEL_URL_PATH = "keepwise"
PANEL_ICON = "keepwise:logo"  # from frontend/icons.js
PANEL_ELEMENT = "keepwise-panel"
STATIC_URL = "/keepwise_static"

STORAGE_KEY = f"{DOMAIN}.analysis"
STORAGE_VERSION = 1

# While Home Assistant deletes, Keepwise waits as long as rows keep going away.
# It gives up only when nothing changed for this many seconds.
DELETE_STALL = 600
# How often to count the rows that are left (seconds); counting reads the database.
DELETE_POLL = 20
# Rows per round of fast delete (one recorder task each).
FAST_BATCH = 20000
# Deleting needs a calculation that is at most this old (seconds).
ANALYSIS_MAX_AGE = 24 * 3600

STATE_KEY = f"{DOMAIN}.state"
# Nightly cleanup, after Home Assistant's own purge at 4:12.
NIGHTLY_HOUR = 4
NIGHTLY_MINUTE = 30
