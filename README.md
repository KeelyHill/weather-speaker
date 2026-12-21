A "radio" that reads aloud the Area Forecast Discussion from your local National Weather Service office.

https://keelyhill.com/weather/

# Serve

```
python3 tools/serve.py --cert .tmp/cert.pem --key .tmp/key.pem
```

# Tests

Run `serve.py`, then open:

- **/tests/** — automated suite. `dialog.test.js` (text cleanup) and `app.test.js` (app).
  Fixtures: `python3 tests/download_fixtures.py`.
- **/tests/listen.html** — listen by ear to tricky phrases in a chosen voice.
  Grey is NWS text, green is what's spoken. Add cases to `CASES` in `listen.js`.
