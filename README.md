# EnergyProductionTracker

(App-Anzeigename: „Stromkosten und Erzeugungsrechner")

A small, dependency-free web app to track energy consumption and cost.
No build step, no server, no internet required. Your data is stored locally in
your browser (`localStorage`).

## Pages

- **Input** (`index.html`) — enter consumption (kWh) per month for a chosen year.
  Costs update live and can be edited any time (e.g. refine an estimate at the
  end of the month).
- **Statistics** (`statistics.html`) — absolute cost per year, average cost per
  month, plus a bar chart of monthly cost or consumption.
- **Settings** (`settings.html`) — define one or more **price periods**, each
  with a validity range (from / to, month & year), an energy price per kWh and
  an infrastructure fee per kWh. Also choose a **theme** (dark / light) and
  **language** (English / German), set currency, and export / import / clear
  your data.

## Theme & language

The Settings page offers a **dark/light theme** and an **English/German**
language switch. Both are stored locally and applied across all pages
immediately. In German, numbers also switch to German formatting (`1.234,56`)
and month names are localised.

## Price periods & validation

Each month's price comes from the price period whose validity range covers it.
The Settings page shows a table of all periods and validates them:

- **Overlapping periods** → error (hard stop): two periods cover the same month,
  so the price is ambiguous — you can't save until it's fixed.
- **Incomplete / reversed dates** → error (hard stop).
- **Consumption without a price** → warning: months that have a reading but no
  covering period (also flagged as “⚠ no price” on the Input page and Statistics).
- **Price period with no effect** → warning: a period that covers no month with
  data, so it doesn't change any statistics.

## How costs are calculated

```
effective price per kWh = energy price + infrastructure fee (of the covering period)
monthly cost            = consumption (kWh) × effective price
yearly cost             = sum of months that have BOTH a reading and a price
average monthly cost    = yearly cost ÷ months that have a reading and a price
```

Empty months, and months without a covering price period, are excluded from cost
totals and averages.

## Run it

Easiest — just double-click `index.html` to open it in your browser.

Or serve it locally (recommended, behaves like a real site):

```sh
cd "/Users/tscheichenstein/Documents/AI Based/Claude Code/EnergyCalculator"
python3 -m http.server 8000
```

Then open http://localhost:8000 in your browser.

## Backup

Use **Settings → Export data** to download a JSON backup, and **Import data** to
restore it (or move it to another browser / device).
