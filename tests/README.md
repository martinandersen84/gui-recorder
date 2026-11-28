# Tests

Python tests run the integration against a real Home Assistant core:

```
pip install -r requirements_test.txt
pytest
```

`tests/test_end_to_end.py` also sets the integration up from a config entry with
the real recorder writing to a SQLite file. It needs the frontend package that
matches the installed Home Assistant core and is skipped without it:

```
pip install home-assistant-frontend==<version from homeassistant/components/frontend/manifest.json>
```

Frontend tests load the panel in Node (no browser, no dependencies):

```
node --test tests/js/*.test.mjs
```
