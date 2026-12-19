"""Constants for Keepwise. The version lives only in manifest.json."""

DOMAIN = "keepwise"

PANEL_URL_PATH = "keepwise"
PANEL_ICON = "keepwise:logo"  # from frontend/icons.js
PANEL_ELEMENT = "keepwise-panel"
STATIC_URL = "/keepwise_static"

STORAGE_KEY = f"{DOMAIN}.analysis"
STORAGE_VERSION = 1

# Seconds to wait for the recorder while deleting before calculating again.
DELETE_TIMEOUT = 3600
# Deleting needs a calculation that is at most this old (seconds).
ANALYSIS_MAX_AGE = 24 * 3600

STATE_KEY = f"{DOMAIN}.state"
# Nightly cleanup, after Home Assistant's own purge at 4:12.
NIGHTLY_HOUR = 4
NIGHTLY_MINUTE = 30
