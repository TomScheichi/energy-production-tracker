/* ===========================================================================
 * Energy Calculator — shared application logic
 * Pure vanilla JS. State lives in localStorage so every page sees the same data.
 * =========================================================================== */

(function () {
  "use strict";

  const SETTINGS_KEY = "ec.settings.v1";
  const ENTRIES_KEY = "ec.entries.v1";

  // A price period:
  //   { id, startMonth: "YYYY-MM", endMonth: "YYYY-MM", energyPrice, infraFee }
  // The effective price for a month is energyPrice + infraFee of the period
  // whose [startMonth, endMonth] range (inclusive) contains that month.
  const DEFAULT_SETTINGS = {
    currency: "€",
    pricePeriods: [],
    feedPeriods: [], // selling price (feed-in tariff) periods: { id, startMonth, endMonth, price }
    // electric-car charging intervals:
    //   { id, startMonth, endMonth, km, consumption, pricePerKwh, solarPct, gridPct }
    //   km          -> kilometers driven during the interval
    //   consumption -> average EV consumption in kWh per 100 km
    //   pricePerKwh -> charging price per kWh (charging away from home)
    //   solarPct    -> share (0-100) of charging covered by own solar energy
    //   gridPct     -> share (0-100) charged at home from the grid (priced at the
    //                  home electricity price). solarPct + gridPct is the home
    //                  share; the rest is charged away.
    carPeriods: [],
    // when true, EV home-charging savings count toward the PV/battery amortization
    evInAmortization: false,
    theme: "dark", // "dark" | "light"
    language: "en", // "en" | "de"
    pvCost: 0, // one-off cost of the PV system
    batteryCost: 0, // one-off cost of the battery
    purchaseYear: null, // year the system was bought
    // input granularity for BOTH consumption and solar:
    //   "monthly" -> per-month values; "yearly" -> one value per year
    inputMode: "monthly",
  };

  const MONTHS = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
  ];

  const MONTHS_DE = [
    "Januar", "Februar", "März", "April", "Mai", "Juni",
    "Juli", "August", "September", "Oktober", "November", "Dezember",
  ];

  /* ---- storage helpers ---------------------------------------------------- */

  // Parsed-settings cache so hot paths (formatMoney/getLang/yearStats) don't
  // re-parse localStorage on every call. Invalidated on save and cross-tab edit.
  let settingsCache = null;

  function loadSettings() {
    if (settingsCache) return settingsCache;
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (!raw) return { ...DEFAULT_SETTINGS };
      const parsed = JSON.parse(raw);
      const settings = { ...DEFAULT_SETTINGS, ...parsed };
      // migrate a legacy single price into one price period spanning existing data
      if (!Array.isArray(settings.pricePeriods)) settings.pricePeriods = [];
      if (!Array.isArray(settings.feedPeriods)) settings.feedPeriods = [];
      if (!Array.isArray(settings.carPeriods)) settings.carPeriods = [];
      // legacy solarMode -> inputMode
      if (parsed.inputMode == null && parsed.solarMode != null) {
        settings.inputMode = parsed.solarMode === "monthly" ? "monthly" : "yearly";
      }
      delete settings.solarMode;
      if (
        settings.pricePeriods.length === 0 &&
        (Number(parsed.energyPrice) > 0 || Number(parsed.infraFee) > 0)
      ) {
        const span = dataMonthSpan();
        settings.pricePeriods = [
          {
            id: newId(),
            startMonth: keyToYM(span.start),
            endMonth: keyToYM(span.end),
            energyPrice: Number(parsed.energyPrice) || 0,
            infraFee: Number(parsed.infraFee) || 0,
          },
        ];
      }
      delete settings.energyPrice;
      delete settings.infraFee;
      settingsCache = settings;
      return settings;
    } catch (e) {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function newId() {
    return "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  // Escape a string for safe interpolation into innerHTML / attribute values.
  const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
  }

  // Write to localStorage without throwing on quota / private-mode errors.
  function setItemSafe(key, value) {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch (e) {
      console.warn("Energy Calculator: could not write to localStorage", e);
      return false;
    }
  }

  // Merge patch over current settings so partial saves (e.g. only theme) never
  // drop other fields like pricePeriods or language.
  function saveSettings(patch) {
    const current = loadSettings();
    const next = { ...current, ...patch };
    settingsCache = null; // force a fresh parse next read
    setItemSafe(SETTINGS_KEY, JSON.stringify(next));
  }

  // keep the caches correct when another tab edits settings/entries/clears storage
  if (typeof window !== "undefined") {
    window.addEventListener("storage", (e) => {
      if (e.key === SETTINGS_KEY || e.key === null) settingsCache = null;
      if (e.key === ENTRIES_KEY || e.key === null) entriesCache = null;
    });
  }

  // entries shape: { "2026": { "0": 123.4, "1": 98, ... }, ... }
  //   outer key = year, inner key = month index (0-11), value = kWh consumed
  // entries are read many times per render (yearStats × every year), so cache
  // the parsed object and invalidate it on write / cross-tab change.
  let entriesCache = null;

  function loadEntries() {
    if (entriesCache) return entriesCache;
    try {
      const raw = localStorage.getItem(ENTRIES_KEY);
      entriesCache = raw ? JSON.parse(raw) : {};
      return entriesCache;
    } catch (e) {
      return {};
    }
  }

  function saveEntries(entries) {
    entriesCache = entries;
    setItemSafe(ENTRIES_KEY, JSON.stringify(entries));
  }

  /* ---- import sanitization ------------------------------------------------ */

  function sanitizeNumber(v) {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  }

  function sanitizeYear(v) {
    const n = parseInt(v, 10);
    return Number.isInteger(n) && n >= 1900 && n <= 2200 ? n : null;
  }

  function isYM(v) {
    return typeof v === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
  }

  function sanitizePeriods(arr, withInfra) {
    if (!Array.isArray(arr)) return [];
    return arr.slice(0, 500).map((p) => {
      p = p && typeof p === "object" ? p : {};
      const out = {
        id: newId(),
        startMonth: isYM(p.startMonth) ? p.startMonth : "",
        endMonth: isYM(p.endMonth) ? p.endMonth : "",
      };
      if (withInfra) {
        out.energyPrice = sanitizeNumber(p.energyPrice);
        out.infraFee = sanitizeNumber(p.infraFee);
      } else {
        out.price = sanitizeNumber(p.price);
      }
      return out;
    });
  }

  function sanitizeCarPeriods(arr) {
    if (!Array.isArray(arr)) return [];
    return arr.slice(0, 500).map((p) => {
      p = p && typeof p === "object" ? p : {};
      return {
        id: newId(),
        startMonth: isYM(p.startMonth) ? p.startMonth : "",
        endMonth: isYM(p.endMonth) ? p.endMonth : "",
        km: sanitizeNumber(p.km),
        consumption: sanitizeNumber(p.consumption),
        pricePerKwh: sanitizeNumber(p.pricePerKwh),
        solarPct: Math.min(100, sanitizeNumber(p.solarPct)),
        gridPct: Math.min(100, sanitizeNumber(p.gridPct)),
      };
    });
  }

  function sanitizeEntries(entries) {
    const out = {};
    if (!entries || typeof entries !== "object") return out;
    Object.keys(entries).forEach((y) => {
      if (!/^\d{4}$/.test(y)) return;
      const yd = entries[y];
      if (!yd || typeof yd !== "object") return;
      const clean = {};
      for (let i = 0; i < 12; i++) {
        const v = yd[String(i)];
        if (v != null && Number.isFinite(Number(v))) clean[String(i)] = Number(v);
      }
      ["solarProduction", "solarToGrid", "consumptionYear"].forEach((k) => {
        if (yd[k] != null && Number.isFinite(Number(yd[k]))) clean[k] = Number(yd[k]);
      });
      ["solarProdMonthly", "solarGridMonthly"].forEach((k) => {
        const src = yd[k];
        if (!src || typeof src !== "object") return;
        const obj = {};
        for (let i = 0; i < 12; i++) {
          const v = src[String(i)];
          if (v != null && Number.isFinite(Number(v))) obj[String(i)] = Number(v);
        }
        if (Object.keys(obj).length) clean[k] = obj;
      });
      out[y] = clean;
    });
    return out;
  }

  // Turn an untrusted parsed backup into a strictly-typed { settings, entries }.
  // Strings are length/format-checked, numbers coerced, ids regenerated.
  function sanitizeImport(data) {
    const result = {};
    if (data && typeof data === "object" && data.settings && typeof data.settings === "object") {
      const s = data.settings;
      const clean = { ...DEFAULT_SETTINGS };
      if (typeof s.currency === "string") {
        clean.currency = s.currency.replace(/[<>"'&]/g, "").trim().slice(0, 4) || "€";
      }
      clean.theme = s.theme === "light" ? "light" : "dark";
      clean.language = s.language === "de" ? "de" : "en";
      clean.pvCost = sanitizeNumber(s.pvCost);
      clean.batteryCost = sanitizeNumber(s.batteryCost);
      clean.purchaseYear = sanitizeYear(s.purchaseYear);
      clean.pricePeriods = sanitizePeriods(s.pricePeriods, true);
      clean.feedPeriods = sanitizePeriods(s.feedPeriods, false);
      clean.carPeriods = sanitizeCarPeriods(s.carPeriods);
      clean.evInAmortization = !!s.evInAmortization;
      clean.inputMode =
        s.inputMode === "yearly" || s.solarMode === "yearly" ? "yearly" : "monthly";
      result.settings = clean;
    }
    if (data && typeof data === "object" && data.entries) {
      result.entries = sanitizeEntries(data.entries);
    }
    return result;
  }

  function getYearData(year) {
    const entries = loadEntries();
    return entries[String(year)] || {};
  }

  function setMonthValue(year, monthIndex, kwh) {
    const entries = loadEntries();
    const y = String(year);
    if (!entries[y]) entries[y] = {};
    if (kwh === null || kwh === "" || Number.isNaN(kwh)) {
      delete entries[y][String(monthIndex)];
    } else {
      entries[y][String(monthIndex)] = kwh;
    }
    saveEntries(entries);
  }

  // Solar figures are full-year values stored alongside the monthly readings
  // under reserved keys, so the month loop (indices 0-11) ignores them.
  function getSolar(year) {
    const data = getYearData(year);
    return {
      production: data.solarProduction != null ? Number(data.solarProduction) : null,
      toGrid: data.solarToGrid != null ? Number(data.solarToGrid) : null,
    };
  }

  function setSolar(year, field, value) {
    const entries = loadEntries();
    const y = String(year);
    if (!entries[y]) entries[y] = {};
    const key = field === "production" ? "solarProduction" : "solarToGrid";
    if (value === null || value === "" || Number.isNaN(value)) {
      delete entries[y][key];
    } else {
      entries[y][key] = value;
    }
    saveEntries(entries);
  }

  function inputMode() {
    return loadSettings().inputMode === "yearly" ? "yearly" : "monthly";
  }

  // Yearly consumption value (used in "yearly" input mode), stored alongside
  // the monthly readings so both granularities survive a mode switch.
  function getYearlyConsumption(year) {
    const data = getYearData(year);
    return data.consumptionYear != null ? Number(data.consumptionYear) : null;
  }

  function setYearlyConsumption(year, value) {
    const entries = loadEntries();
    const y = String(year);
    if (!entries[y]) entries[y] = {};
    if (value == null || value === "" || Number.isNaN(value)) {
      delete entries[y].consumptionYear;
    } else {
      entries[y].consumptionYear = value;
    }
    saveEntries(entries);
  }

  // Per-month solar figures (used in "monthly" mode). Stored under reserved
  // object keys so they never collide with the 0-11 consumption keys, and so
  // switching modes preserves both yearly and monthly data.
  function getMonthlySolar(year) {
    const data = getYearData(year);
    return {
      prod: data.solarProdMonthly || {},
      grid: data.solarGridMonthly || {},
    };
  }

  function setMonthlySolar(year, monthIndex, field, value) {
    const entries = loadEntries();
    const y = String(year);
    if (!entries[y]) entries[y] = {};
    const key = field === "prod" ? "solarProdMonthly" : "solarGridMonthly";
    if (!entries[y][key]) entries[y][key] = {};
    if (value === null || value === "" || Number.isNaN(value)) {
      delete entries[y][key][String(monthIndex)];
      if (Object.keys(entries[y][key]).length === 0) delete entries[y][key];
    } else {
      entries[y][key][String(monthIndex)] = value;
    }
    saveEntries(entries);
  }

  // Earliest year you can record consumption for.
  const MIN_YEAR = 2024;

  // Continuous list of selectable years: from MIN_YEAR (or earlier) up to the
  // current system year (or later). The range also grows to cover any year that
  // has data OR is covered by a price / feed-in period — so a price you set for
  // a year always makes that year selectable in Input and Statistics. The
  // current year is always included, keeping the app future proof.
  function availableYears() {
    const entries = loadEntries();
    const settings = loadSettings();
    const now = new Date().getFullYear();
    const candidates = [MIN_YEAR, now];

    Object.keys(entries).forEach((y) => {
      const n = Number(y);
      if (Number.isFinite(n)) candidates.push(n);
    });

    (settings.pricePeriods || []).concat(settings.feedPeriods || []).forEach((p) => {
      [p && p.startMonth, p && p.endMonth].forEach((ym) => {
        if (/^\d{4}-\d{2}$/.test(ym)) candidates.push(Number(String(ym).slice(0, 4)));
      });
    });

    const start = Math.min(...candidates);
    const end = Math.max(...candidates);
    const years = [];
    for (let y = start; y <= end; y++) years.push(y);
    return years;
  }

  /* ---- price periods ------------------------------------------------------ */

  // month "key" = year * 12 + monthIndex, for easy range comparison
  function ymToKey(ym) {
    const [y, m] = String(ym).split("-").map(Number);
    return y * 12 + (m - 1);
  }

  function keyToYM(key) {
    const y = Math.floor(key / 12);
    const m = (key % 12) + 1;
    return y + "-" + String(m).padStart(2, "0");
  }

  // "YYYY-MM" -> "MM/YYYY" for display
  function ymToLabel(ym) {
    if (!ym) return "—";
    const [y, m] = String(ym).split("-");
    return m + "/" + y;
  }

  function periodRange(p) {
    return { start: ymToKey(p.startMonth), end: ymToKey(p.endMonth) };
  }

  function isPeriodValid(p) {
    return (
      p.startMonth &&
      p.endMonth &&
      ymToKey(p.startMonth) <= ymToKey(p.endMonth)
    );
  }

  function periodPrice(p) {
    return (Number(p.energyPrice) || 0) + (Number(p.infraFee) || 0);
  }

  // Find the price period covering a given month; null if none.
  function periodForMonth(year, monthIndex, settings) {
    const key = year * 12 + monthIndex;
    const periods = (settings || loadSettings()).pricePeriods || [];
    return (
      periods.find(
        (p) => isPeriodValid(p) && periodRange(p).start <= key && key <= periodRange(p).end
      ) || null
    );
  }

  // Every month (across all years) that has a consumption value.
  function getAllDataMonths() {
    const entries = loadEntries();
    const result = [];
    Object.keys(entries).forEach((y) => {
      const yd = entries[y];
      for (let i = 0; i < 12; i++) {
        if (Object.prototype.hasOwnProperty.call(yd, String(i))) {
          result.push({ year: Number(y), monthIndex: i, key: Number(y) * 12 + i });
        }
      }
    });
    return result.sort((a, b) => a.key - b.key);
  }

  function dataMonthSpan() {
    const dm = getAllDataMonths();
    if (dm.length === 0) {
      const now = new Date();
      const start = now.getFullYear() * 12; // January
      return { start, end: start + 11 }; // December
    }
    return { start: dm[0].key, end: dm[dm.length - 1].key };
  }

  // Validate the whole set of price periods against the data.
  //   overlaps        -> hard error (two periods cover the same month)
  //   invalid         -> hard error (missing/reversed dates)
  //   unusedPeriods   -> warning (period covers no month that has data)
  //   uncoveredMonths -> warning (months with data that no period covers)
  function validatePrices(settingsArg) {
    const settings = settingsArg || loadSettings();
    const periods = (settings.pricePeriods || []).map((p, idx) => ({
      ...p,
      idx,
      range: isPeriodValid(p) ? periodRange(p) : null,
    }));

    const invalid = periods.filter((p) => !p.range);

    const overlaps = [];
    for (let a = 0; a < periods.length; a++) {
      for (let b = a + 1; b < periods.length; b++) {
        const A = periods[a].range;
        const B = periods[b].range;
        if (A && B && A.start <= B.end && B.start <= A.end) {
          overlaps.push([periods[a], periods[b]]);
        }
      }
    }

    const dataMonths = getAllDataMonths();
    const unusedPeriods = periods.filter(
      (p) =>
        p.range &&
        !dataMonths.some((d) => d.key >= p.range.start && d.key <= p.range.end)
    );
    const uncoveredMonths = dataMonths.filter(
      (d) =>
        !periods.some((p) => p.range && d.key >= p.range.start && d.key <= p.range.end)
    );

    return {
      overlaps,
      invalid,
      unusedPeriods,
      uncoveredMonths,
      hasHardError: overlaps.length > 0 || invalid.length > 0,
      hasWarning: unusedPeriods.length > 0 || uncoveredMonths.length > 0,
    };
  }

  // Lighter validation for any list of {startMonth,endMonth} periods (used by
  // the feed-in price list): invalid dates + overlaps only.
  function validatePeriodList(periodsArr) {
    const periods = (periodsArr || []).map((p, idx) => ({
      ...p,
      idx,
      range: isPeriodValid(p) ? periodRange(p) : null,
    }));
    const invalid = periods.filter((p) => !p.range);
    const overlaps = [];
    for (let a = 0; a < periods.length; a++) {
      for (let b = a + 1; b < periods.length; b++) {
        const A = periods[a].range;
        const B = periods[b].range;
        if (A && B && A.start <= B.end && B.start <= A.end) {
          overlaps.push([periods[a], periods[b]]);
        }
      }
    }
    return { invalid, overlaps, hasHardError: invalid.length > 0 || overlaps.length > 0 };
  }

  /* ---- feed-in (selling) price -------------------------------------------- */

  function feedPeriodForMonth(year, monthIndex, settings) {
    const key = year * 12 + monthIndex;
    const periods = (settings || loadSettings()).feedPeriods || [];
    return (
      periods.find(
        (p) => isPeriodValid(p) && periodRange(p).start <= key && key <= periodRange(p).end
      ) || null
    );
  }

  // Average feed-in price across the months of a year that have a covering
  // period (feed-in totals are annual, so we use a representative yearly rate).
  function feedRateForYear(year, settings) {
    const s = settings || loadSettings();
    let sum = 0;
    let count = 0;
    for (let i = 0; i < 12; i++) {
      const p = feedPeriodForMonth(year, i, s);
      if (p) {
        sum += Number(p.price) || 0;
        count++;
      }
    }
    return count ? sum / count : null;
  }

  // Representative consumption price for a whole year (avg of the covering
  // periods over the 12 months) — used in "yearly" input mode.
  function avgPriceForYear(year, settings) {
    const s = settings || loadSettings();
    let sum = 0;
    let count = 0;
    for (let i = 0; i < 12; i++) {
      const p = periodForMonth(year, i, s);
      if (p) {
        sum += periodPrice(p);
        count++;
      }
    }
    return count ? sum / count : null;
  }

  // Average consumption (grid) price across an inclusive month-key range.
  // Used to price electric-car charging done at home from the grid.
  function avgGridPriceForKeyRange(startKey, endKey, settings) {
    const s = settings || loadSettings();
    let sum = 0;
    let count = 0;
    for (let key = startKey; key <= endKey; key++) {
      const p = periodForMonth(Math.floor(key / 12), key % 12, s);
      if (p) {
        sum += periodPrice(p);
        count++;
      }
    }
    return count ? sum / count : null;
  }

  /* ---- calculation -------------------------------------------------------- */

  // Returns rich stats for a given year.
  function yearStats(year) {
    const settings = loadSettings();
    const data = getYearData(year);
    const mode = settings.inputMode === "yearly" ? "yearly" : "monthly";
    const mProd = mode === "monthly" ? data.solarProdMonthly || {} : {};
    const mGrid = mode === "monthly" ? data.solarGridMonthly || {} : {};

    const months = MONTHS.map((name, i) => {
      const hasValue = Object.prototype.hasOwnProperty.call(data, String(i));
      const kwh = hasValue ? Number(data[String(i)]) : null;
      const period = periodForMonth(year, i, settings);
      const perKwh = period ? periodPrice(period) : null;
      const hasPrice = period != null;
      const k = String(i);
      const solarProd = Object.prototype.hasOwnProperty.call(mProd, k) ? Number(mProd[k]) : null;
      const solarGrid = Object.prototype.hasOwnProperty.call(mGrid, k) ? Number(mGrid[k]) : null;
      // monthly solar benefit in money: self-use savings + feed-in income
      let solarValue = null;
      let savings = null;
      let feedIncome = null;
      if (mode === "monthly" && (solarProd != null || solarGrid != null)) {
        const selfM = solarProd != null ? Math.max(0, solarProd - (solarGrid || 0)) : 0;
        const savM = perKwh != null ? selfM * perKwh : 0;
        const fp = feedPeriodForMonth(year, i, settings);
        const feedM = solarGrid != null && fp ? solarGrid * (Number(fp.price) || 0) : 0;
        savings = savM;
        feedIncome = feedM;
        solarValue = savM + feedM;
      }
      return {
        index: i,
        name,
        hasValue,
        kwh,
        perKwh,
        hasPrice,
        // a month with consumption but no covering price -> needs attention
        missingPrice: hasValue && !hasPrice,
        cost: hasValue && hasPrice ? kwh * perKwh : null,
        solarProd,
        solarGrid,
        solarValue,
        savings,
        feedIncome,
      };
    });

    let totalKwh, totalCost, pricedKwh, monthsWithData, monthsPriced, monthsMissingPrice, avgRate;
    if (mode === "monthly") {
      const filled = months.filter((m) => m.hasValue);
      const priced = filled.filter((m) => m.hasPrice);
      totalKwh = filled.reduce((s, m) => s + m.kwh, 0);
      totalCost = priced.reduce((s, m) => s + m.cost, 0);
      pricedKwh = priced.reduce((s, m) => s + m.kwh, 0);
      monthsWithData = filled.length;
      monthsPriced = priced.length;
      monthsMissingPrice = filled.length - priced.length;
      avgRate = pricedKwh > 0 ? totalCost / pricedKwh : null;
    } else {
      // yearly mode: one consumption value, priced at the year's average rate.
      // A year with data counts as 12 months so per-month averages stay valid.
      const consY = data.consumptionYear != null ? Number(data.consumptionYear) : null;
      const priceY = avgPriceForYear(year, settings);
      const hasCons = consY != null;
      const isPriced = hasCons && priceY != null;
      totalKwh = hasCons ? consY : 0;
      totalCost = isPriced ? consY * priceY : 0;
      pricedKwh = isPriced ? consY : 0;
      monthsWithData = hasCons ? 12 : 0;
      monthsPriced = isPriced ? 12 : 0;
      monthsMissingPrice = hasCons && !isPriced ? 12 : 0;
      avgRate = isPriced ? priceY : null;
    }

    // ---- solar ----
    // In monthly mode, production/feed-in are the sums of the per-month entries;
    // in yearly mode they come from the single yearly total. Both data sets are
    // kept in storage, so toggling the mode never loses anything.
    let production;
    let toGrid;
    if (mode === "monthly") {
      const prodKeys = Object.keys(mProd);
      const gridKeys = Object.keys(mGrid);
      production = prodKeys.length ? prodKeys.reduce((s, k) => s + (Number(mProd[k]) || 0), 0) : null;
      toGrid = gridKeys.length ? gridKeys.reduce((s, k) => s + (Number(mGrid[k]) || 0), 0) : null;
    } else {
      const solar = getSolar(year);
      production = solar.production;
      toGrid = solar.toGrid;
    }
    const hasSolar = production != null && production > 0;
    // self-consumed = produced but not fed to grid (clamped to [0, production])
    const selfUse =
      hasSolar && toGrid != null
        ? Math.min(production, Math.max(0, production - toGrid))
        : null;
    const fedToGrid = hasSolar && toGrid != null ? Math.min(production, Math.max(0, toGrid)) : null;
    const selfUseRate = selfUse != null ? selfUse / production : null; // 0..1
    const toGridRate = fedToGrid != null ? fedToGrid / production : null; // 0..1
    // money saved by consuming PV instead of buying it from the grid
    const savings = selfUse != null && avgRate != null ? selfUse * avgRate : null;
    // money earned by selling PV to the grid (feed-in tariff)
    const feedRate = feedRateForYear(year, settings);
    const feedIncome =
      fedToGrid != null && feedRate != null ? fedToGrid * feedRate : null;

    return {
      year,
      months,
      totalKwh,
      totalCost,
      monthsWithData,
      monthsPriced,
      monthsMissingPrice,
      pricedKwh,
      avgRate,
      avgMonthlyKwh: monthsWithData ? totalKwh / monthsWithData : 0,
      avgMonthlyCost: monthsPriced ? totalCost / monthsPriced : 0,
      inputMode: mode,
      solar: {
        hasData: hasSolar && toGrid != null,
        mode,
        production,
        toGrid: fedToGrid,
        selfUse,
        selfUseRate,
        toGridRate,
        savings,
        savingsRate: savings != null ? avgRate : null,
        feedRate,
        feedIncome,
      },
    };
  }

  // Cumulative stats across every year that has data. Same shape as yearStats
  // (so the Statistics page can use it interchangeably), plus a perYear array
  // for the chart and an `all` flag.
  function allYearsStats() {
    const entries = loadEntries();
    const yearKeys = Object.keys(entries)
      .map(Number)
      .sort((a, b) => a - b);

    let totalKwh = 0;
    let totalCost = 0;
    let monthsWithData = 0;
    let monthsPriced = 0;
    let monthsMissingPrice = 0;
    let prod = 0;
    let toGrid = 0;
    let selfUse = 0;
    let savings = 0;
    let feedIncome = 0;
    let hasSolar = false;
    const perYear = [];

    yearKeys.forEach((y) => {
      const s = yearStats(y);
      totalKwh += s.totalKwh;
      totalCost += s.totalCost;
      monthsWithData += s.monthsWithData;
      monthsPriced += s.monthsPriced;
      monthsMissingPrice += s.monthsMissingPrice;
      if (s.solar.hasData) {
        hasSolar = true;
        prod += s.solar.production;
        toGrid += s.solar.toGrid;
        selfUse += s.solar.selfUse;
        // each year valued at its own effective / feed-in rate
        if (s.solar.savings != null) savings += s.solar.savings;
        if (s.solar.feedIncome != null) feedIncome += s.solar.feedIncome;
      }
      perYear.push({
        year: y,
        totalKwh: s.totalKwh,
        totalCost: s.totalCost,
        production: s.solar.production,
        toGrid: s.solar.toGrid,
        solarValue: s.solar.hasData
          ? (s.solar.savings || 0) + (s.solar.feedIncome || 0)
          : null,
        hasData: s.monthsWithData > 0 || s.solar.hasData,
      });
    });

    return {
      all: true,
      perYear,
      totalKwh,
      totalCost,
      monthsWithData,
      monthsPriced,
      monthsMissingPrice,
      yearsWithData: yearKeys.length,
      avgMonthlyKwh: monthsWithData ? totalKwh / monthsWithData : 0,
      avgMonthlyCost: monthsPriced ? totalCost / monthsPriced : 0,
      solar: {
        hasData: hasSolar,
        production: hasSolar ? prod : null,
        toGrid: hasSolar ? toGrid : null,
        selfUse: hasSolar ? selfUse : null,
        selfUseRate: hasSolar && prod > 0 ? selfUse / prod : null,
        toGridRate: hasSolar && prod > 0 ? toGrid / prod : null,
        savings: hasSolar ? savings : null,
        savingsRate: hasSolar && selfUse > 0 ? savings / selfUse : null,
        feedIncome: hasSolar ? feedIncome : null,
        feedRate: hasSolar && toGrid > 0 ? feedIncome / toGrid : null,
      },
    };
  }

  // Payback / amortization of the PV + battery investment, based on the yearly
  // PV benefit (self-use savings + feed-in income) across all years with data.
  function amortization() {
    const s = loadSettings();
    const pvCost = Number(s.pvCost) || 0;
    const batteryCost = Number(s.batteryCost) || 0;
    const investment = pvCost + batteryCost;
    const purchaseYear = s.purchaseYear ? Number(s.purchaseYear) : null;
    const includeEv = !!s.evInAmortization;

    const entries = loadEntries();

    // ---- PV benefit (self-use savings + feed-in income) ----
    // Averaged over the years that actually produced a PV benefit, so partial /
    // missing years never dilute the annual rate.
    const solarYears = Object.keys(entries).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
    let totalSavings = 0;
    let totalFeed = 0;
    let solarCount = 0; // years with a PV benefit
    let solarSincePurchase = 0;
    solarYears.forEach((y) => {
      const sol = yearStats(y).solar;
      const sv = sol.savings || 0;
      const fi = sol.feedIncome || 0;
      const benefit = sv + fi;
      if (benefit > 0) {
        totalSavings += sv;
        totalFeed += fi;
        solarCount++;
        if (purchaseYear == null || y >= purchaseYear) solarSincePurchase += benefit;
      }
    });

    // ---- EV benefit (home charging with own solar) ----
    // Averaged over the years that touch a charging interval, INDEPENDENTLY of
    // the PV years. Adding this on top of the PV rate can only raise the total
    // annual benefit, so enabling the EV can never lengthen the payback.
    let totalEv = 0;
    let evCount = 0; // years with an EV benefit
    let evSincePurchase = 0;
    if (includeEv) {
      const evYearSet = new Set();
      (s.carPeriods || []).forEach((p) => {
        if (!isPeriodValid(p)) return;
        const sy = Number(String(p.startMonth).slice(0, 4));
        const ey = Number(String(p.endMonth).slice(0, 4));
        for (let y = sy; y <= ey; y++) evYearSet.add(y);
      });
      [...evYearSet].sort((a, b) => a - b).forEach((y) => {
        const ev = evStats(y).savedHome || 0;
        if (ev > 0) {
          totalEv += ev;
          evCount++;
          if (purchaseYear == null || y >= purchaseYear) evSincePurchase += ev;
        }
      });
    }

    const avgAnnualSavings = solarCount ? totalSavings / solarCount : 0;
    const avgAnnualFeed = solarCount ? totalFeed / solarCount : 0;
    const avgAnnualEv = evCount ? totalEv / evCount : null;
    const hasBenefit = solarCount > 0 || evCount > 0;
    const avgAnnualBenefit = hasBenefit
      ? avgAnnualSavings + avgAnnualFeed + (avgAnnualEv || 0)
      : null;

    const benefitSincePurchase = solarSincePurchase + evSincePurchase;
    const amortYears =
      investment > 0 && avgAnnualBenefit > 0 ? investment / avgAnnualBenefit : null;
    const remaining = Math.max(0, investment - benefitSincePurchase);
    const yearsRemaining = avgAnnualBenefit > 0 ? remaining / avgAnnualBenefit : null;
    const progress = investment > 0 ? Math.min(1, benefitSincePurchase / investment) : null;
    const paybackYear =
      purchaseYear != null && amortYears != null ? purchaseYear + amortYears : null;

    return {
      pvCost,
      batteryCost,
      investment,
      purchaseYear,
      avgAnnualBenefit,
      avgAnnualSavings,
      avgAnnualFeed,
      avgAnnualEv,
      evIncluded: includeEv,
      amortYears,
      savedSincePurchase: benefitSincePurchase,
      remaining,
      yearsRemaining,
      progress,
      paybackYear,
      hasInvestment: investment > 0,
      hasBenefit,
    };
  }

  /* ---- electric car ------------------------------------------------------- */

  // Electric-car charging KPIs derived from the settings.carPeriods intervals.
  //   year = a calendar year to restrict to, or null / "all" for every interval.
  // Each interval stores a total km over its month span; when a year is given we
  // allocate that km proportionally to the months of the interval that fall in
  // the year. Energy = km/100 × consumption (kWh/100km). The energy of each
  // interval is split three ways: solarPct → home solar (saved), gridPct → home
  // grid (paid at the home electricity price), the rest → charged away (paid at
  // the charging price).
  function evStats(year) {
    const settings = loadSettings();
    const periods = settings.carPeriods || [];
    const restrict = year != null && year !== "all";
    const yStart = restrict ? Number(year) * 12 : null;
    const yEnd = restrict ? Number(year) * 12 + 11 : null;

    let km = 0;
    let energy = 0;
    let homeEnergy = 0; // solar charged at home
    let gridHomeEnergy = 0; // grid charged at home
    let outsideEnergy = 0;
    let costOutside = 0; // money paid for charging away from home
    let costHomeGrid = 0; // money paid for charging at home from the grid
    let savedHome = 0; // money saved by charging at home with own solar

    periods.forEach((p) => {
      if (!isPeriodValid(p)) return;
      const s = ymToKey(p.startMonth);
      const e = ymToKey(p.endMonth);
      const totalMonths = e - s + 1;
      let fraction = 1;
      if (restrict) {
        const overlap = Math.min(e, yEnd) - Math.max(s, yStart) + 1;
        if (overlap <= 0) return;
        fraction = overlap / totalMonths;
      }
      const kmPart = (Number(p.km) || 0) * fraction;
      const energyPart = (kmPart / 100) * (Number(p.consumption) || 0);
      const solar = Math.min(100, Math.max(0, Number(p.solarPct) || 0)) / 100;
      // grid-at-home share can't exceed what's left after the solar share
      const grid = Math.min(
        Math.max(0, 1 - solar),
        Math.min(100, Math.max(0, Number(p.gridPct) || 0)) / 100
      );
      const price = Number(p.pricePerKwh) || 0;
      // grid charging is priced at the home electricity price over the months
      // of this interval that fall inside the requested window
      const a = restrict ? Math.max(s, yStart) : s;
      const b = restrict ? Math.min(e, yEnd) : e;
      const gridPrice = avgGridPriceForKeyRange(a, b, settings) || 0;
      const home = energyPart * solar;
      const gridHome = energyPart * grid;
      const outside = energyPart * Math.max(0, 1 - solar - grid);
      km += kmPart;
      energy += energyPart;
      homeEnergy += home;
      gridHomeEnergy += gridHome;
      outsideEnergy += outside;
      costOutside += outside * price;
      costHomeGrid += gridHome * gridPrice;
      savedHome += home * price;
    });

    return {
      hasData: km > 0 || energy > 0,
      km,
      energy,
      homeEnergy,
      gridHomeEnergy,
      outsideEnergy,
      costOutside,
      costHomeGrid,
      savedHome,
      outsideRatio: energy > 0 ? outsideEnergy / energy : null,
      homeRatio: energy > 0 ? homeEnergy / energy : null,
      gridHomeRatio: energy > 0 ? gridHomeEnergy / energy : null,
    };
  }

  /* ---- i18n --------------------------------------------------------------- */

  function getLang() {
    return loadSettings().language === "de" ? "de" : "en";
  }

  function monthName(i) {
    if (i == null || Number.isNaN(i) || i < 0 || i > 11) return "";
    return getLang() === "de" ? MONTHS_DE[i] : MONTHS[i];
  }

  function monthShort(i) {
    return monthName(i).slice(0, 3);
  }

  const I18N = {
    en: {
      "nav.brand": "Electricity Cost & Generation Calculator",
      "nav.input": "Input",
      "nav.stats": "Statistics",
      "nav.settings": "Settings",
      "common.year": "Year",
      "common.show": "Show",
      "common.manage": "manage",
      "common.inputPage": "Input page",

      "title.input": "Electricity Cost & Generation Calculator — Input",
      "title.stats": "Electricity Cost & Generation Calculator — Statistics",
      "title.settings": "Electricity Cost & Generation Calculator — Settings",

      "input.h1": "Monthly Consumption",
      "input.h1Yearly": "Annual consumption",
      "input.lead":
        "Enter your energy consumption (kWh) for each month. Costs update instantly and can be edited any time during the month.",
      "input.yearH2": "Yearly values",
      "input.yearDesc": "One value per year for {year}.",
      "input.yearConsumption": "Total consumption (kWh / year)",
      "input.yearCostLabel": "Yearly cost:",
      "input.solarProdLabel": "Total solar production (kWh / year)",
      "input.solarGridLabel": "Solar power fed to grid (kWh / year)",
      "input.selfConsumed": "Self-consumed:",
      "input.noPrice": "⚠ no price",
      "input.solarProdCol": "PV power produced (kWh)",
      "input.solarGridCol": "To grid (kWh)",
      "input.incomeCol": "Income",
      "input.savingsCol": "Savings",
      "input.hConsumption": "Electricity bought from the grid this month (your meter reading).",
      "input.hProd": "Solar energy your panels produced this month.",
      "input.hGrid": "Solar energy fed into the grid this month.",
      "input.hIncome": "Income = feed-in (kWh) × the month's feed-in tariff.",
      "input.hSavings": "Savings = self-used solar (production − feed-in) × the month's electricity price.",
      "input.hCost": "Cost = consumption (kWh) × the month's effective price (energy + infrastructure).",
      "input.costNote":
        "Cost = monthly consumption (kWh) × effective price per kWh (energy price + infrastructure fee) of the price period that covers the month. Set prices under Settings → Price periods.",
      "input.tip":
        "Tip: leave a month empty if you have no reading yet — empty months are excluded from averages.",
      "input.priceNoneLink": "No prices set yet — add a price period in Settings",
      "input.priceDefined": "{n} price period(s) defined",

      "table.month": "Month",
      "table.consumption": "Consumption (kWh)",
      "table.cost": "Cost",
      "table.total": "Total",

      "stats.h1": "Statistics",
      "stats.lead":
        "Yearly totals and monthly averages, based on your inputs and prices.",
      "stats.viewEnergy": "Energy",
      "stats.viewCost": "Costs",
      "stats.viewAutarky": "Self-sufficiency",
      "stats.sAutarky": "Self-sufficiency",
      "stats.chartMonthlyAut": "Monthly self-sufficiency",
      "stats.chartYearlyAut": "Yearly self-sufficiency",
      "stats.sConsumption": "Consumption",
      "stats.sProduction": "Production",
      "stats.sFeedin": "Feed-in",
      "stats.sEnergyCost": "Energy cost",
      "stats.sSolarYield": "Solar yield",
      "stats.allYears": "All years",
      "stats.absCostYear": "Absolute cost / year",
      "stats.totalCostAll": "Total cost (all years)",
      "stats.avgCostMonth": "Average cost / month",
      "stats.incomeYear": "Income / year",
      "stats.incomeAll": "Total income (all years)",
      "stats.incomeMonth": "Avg. income / month",
      "stats.savingsYear": "Total savings / year",
      "stats.savingsAll": "Total savings (all years)",
      "stats.savingsMonth": "Avg. savings / month",
      "stats.monthsWithData": "Recorded months",
      "stats.fiktivLabel": "Notional income / month",
      "stats.fiktivInfo":
        "Notional income = average monthly savings (self-use) + average monthly feed-in income. It shows roughly what the PV system is worth per month on average. The grey value is the matching average kWh (self-used + fed to grid) per month.",
      "stats.totalSuffix": "total",
      "stats.avgSuffix": "avg",
      "stats.monthsPriced": "{n} month(s) priced",
      "stats.yearsData": "{n} year(s) of data",
      "stats.monthsNoPrice": "⚠ {n} month(s) without a price",
      "stats.chartMonthlyCost": "Monthly costs",
      "stats.chartYearlyCost": "Yearly costs",
      "stats.chartMonthlyEnergy": "Monthly energy",
      "stats.chartYearlyEnergy": "Yearly energy",
      "stats.emptyAll": "No data yet. Add consumption on the {link}.",
      "stats.emptyYear": "No data for {year} yet. Add consumption on the {link}.",
      "stats.noDataTip": "no data",

      "solar.h2": "Photovoltaics: self-use vs. feed-in",
      "solar.totalProd": "Total production",
      "solar.selfConsumed": "Self-consumed",
      "solar.fedGrid": "Fed to grid",
      "solar.saved": "Saved by self-use",
      "solar.savedNoRate": "set a price to calculate",
      "solar.splitSelf": "Self",
      "solar.splitGrid": "Grid",
      "solar.empty":
        "Enter total solar production and power fed to grid on the {link} to see your self-use ratio.",

      "feed.h2": "Photovoltaics: feed-in income",
      "feed.fedGrid": "Fed to grid",
      "feed.rate": "Feed-in rate",
      "feed.income": "Income",
      "feed.empty":
        "Add a selling price period in {link} and solar feed-in on the Input page to see your income.",

      "consume.h2": "Electricity consumption",
      "consume.total": "Total consumption",
      "consume.avgMonth": "Avg. consumption / month",
      "consume.autarky": "Self-sufficiency",
      "consume.selfUse": "Self-use (PV)",
      "consume.grid": "Grid purchase",
      "consume.nonPv": "Consumption (excl. PV)",
      "consume.nonPvMonth": "Avg. consumption (excl. PV) / month",
      "consume.totalSub": "grid + PV self-use",
      "consume.note":
        "Total consumption = grid purchase (your metered/billed kWh) + PV self-use (solar used directly, never bought from the grid). Self-sufficiency is the share of the total covered by your own PV.",
      "consume.empty": "Add consumption on the {link} to see your usage.",

      "ev.h2": "Electric car",
      "ev.distance": "Distance driven",
      "ev.costOutside": "Charging cost (away)",
      "ev.costHomeGrid": "Charging cost (home grid)",
      "ev.savedHome": "Saved by home charging",
      "ev.outsideShare": "{pct} of energy charged away",
      "ev.homeShare": "{pct} of energy charged at home (solar)",
      "ev.gridHomeShare": "{pct} of energy charged at home (grid)",
      "ev.splitHome": "Home solar",
      "ev.splitGridHome": "Home grid",
      "ev.splitOutside": "Away",
      "ev.note":
        "Energy = distance × consumption (kWh/100 km). The own-solar share of each interval is charged at home (a saving); the home-grid share is charged at home from the grid and paid at your home electricity price; the rest is charged away and paid at the charging price.",
      "ev.emptyYear": "No electric-car data for {year}.",

      "amort.h2": "PV system & home battery amortization",
      "amort.investment": "Total investment",
      "amort.investmentSub": "PV {pv} + battery {bat}",
      "amort.avgBenefit": "Avg. benefit / year",
      "amort.benefitSub": "savings {sav} + feed-in {feed}",
      "amort.benefitSubEv": "savings {sav} + feed-in {feed} + EV {ev}",
      "amort.time": "Amortization time",
      "amort.years": "{n} years",
      "amort.paidBack": "Paid back",
      "amort.remainingSub": "{remaining} to go",
      "amort.payback": "Expected in year",
      "amort.needCost":
        "Enter PV and battery cost in {link} to calculate amortization.",
      "amort.needSavings":
        "No PV benefit yet — add solar production with a price or feed-in tariff.",
      "amort.settingsLink": "Settings",
      "amort.estimate":
        "Estimate based on the years you have entered — partial years skew the yearly average.",

      "settings.h1": "Settings",
      "settings.lead":
        "Define one or more price periods. Each has a validity range (from / to, month & year) and drives the cost of every month it covers.",
      "settings.autosave": "All changes are saved automatically.",
      "settings.pricePeriods": "Price periods",
      "settings.pricePeriodsDesc":
        "Effective price for a month = energy price + infrastructure fee of the period that covers it.",
      "settings.feedPeriods": "Feed-in price periods (selling)",
      "settings.feedPeriodsDesc":
        "Price you receive per kWh fed into the grid, by validity range.",
      "settings.feedPrice": "Feed-in price /kWh",
      "settings.carParams": "Electric car parameters",
      "settings.carParamsDesc":
        "Charging intervals for your electric car. Each has a validity range (from / to), the kilometers driven, the charging price per kWh, the share covered by your own solar energy and the share charged at home from the grid.",
      "settings.carKm": "Kilometers driven",
      "settings.carConsumption": "Consumption (kWh/100km)",
      "settings.carPricePerKwh": "Charging price ({cur}/kWh)",
      "settings.carPriceHint":
        "Enter the charging price as {cur} per kWh — a number like 0.30 (= 0.30 {cur}/kWh).",
      "settings.carSolarPct": "Own solar used %",
      "settings.carGridPct": "Home grid share %",
      "settings.carExtGridPct": "External grid %",
      "settings.addCarInterval": "+ Add interval",
      "settings.noCarPeriods":
        "No charging intervals yet. Add one to track your electric car.",
      "settings.evAmortLabel": "Include electric car in amortization",
      "settings.evAmortHint":
        "On: the money saved by charging at home with your own solar is added as a yearly benefit to the PV & battery amortization. Off: the EV is shown only in its own statistics and never affects the amortization.",
      "settings.pickMonth": "Pick month",
      "settings.clearDate": "Clear",
      "settings.validFrom": "Valid from",
      "settings.validTo": "Valid to",
      "settings.energyPriceKwh": "Energy price /kWh",
      "settings.infraKwh": "Infrastructure /kWh",
      "settings.effectiveKwh": "Effective /kWh",
      "settings.addPeriod": "+ Add price period",
      "settings.noPeriods":
        "No price periods yet. Add one to start calculating costs.",
      "settings.removeTitle": "Remove",
      "settings.appearance": "Appearance & language",
      "settings.theme": "Theme",
      "settings.themeDark": "Dark",
      "settings.themeLight": "Light",
      "settings.language": "Language",
      "settings.langEn": "English",
      "settings.langDe": "German",
      "settings.investment": "PV & battery investment",
      "settings.investmentDesc":
        "One-off costs and purchase year, used for the amortization statistic.",
      "settings.pvCost": "PV cost",
      "settings.batteryCost": "Battery cost",
      "settings.purchaseYear": "Year of purchase",
      "settings.solarInput": "Data entry",
      "settings.solarModeLabel": "Enter data per month",
      "settings.solarModeHint":
        "On: enter consumption and solar per month. Off: enter a single yearly value per year (consumption, production, feed-in). Switching keeps both sets of data.",
      "settings.currency": "Currency",
      "settings.currencySymbol": "Currency symbol",
      "settings.data": "Data",
      "settings.dataDesc":
        "Your readings and prices are stored locally in this browser. Export a backup or import it on another device.",
      "settings.export": "Export data (JSON)",
      "settings.import": "Import data",
      "settings.clear": "Clear all data",

      "val.invalidTitle": "Incomplete or reversed dates",
      "val.invalidBody":
        "{n} period(s) have a missing date or an end before the start. Fix these to save.",
      "val.overlapTitle": "Overlapping price periods",
      "val.overlapBody":
        "Two periods cover the same month, so the price would be ambiguous:",
      "val.overlapJoin": "overlaps",
      "val.pctOverTitle": "Charging split over 100%",
      "val.pctOverBody":
        "{n} interval(s) have own-solar % + home-grid % above 100%. Lower them so the shares add up to at most 100%.",
      "val.uncoveredTitle": "Consumption without a price",
      "val.uncoveredBody":
        "These months have consumption but no price period covers them — their cost is not counted: {ranges}",
      "val.unusedTitle": "Price period with no effect",
      "val.unusedBody":
        "These periods don't cover any month that has consumption data, so they don't affect current statistics:",
      "val.okTitle": "All good",
      "val.okBody": "No overlaps, every reading has a price.",

      "toast.saved": "Settings saved ✓",
      "toast.imported": "Data imported ✓",
      "toast.invalidFile": "Invalid file",
      "toast.cleared": "All data cleared",
      "confirm.clear":
        "Delete ALL readings and settings? This cannot be undone.",
    },

    de: {
      "nav.brand": "Stromkosten und Erzeugungsrechner",
      "nav.input": "Eingabe",
      "nav.stats": "Statistik",
      "nav.settings": "Einstellungen",
      "common.year": "Jahr",
      "common.show": "Anzeige",
      "common.manage": "verwalten",
      "common.inputPage": "Eingabe-Seite",

      "title.input": "Stromkosten und Erzeugungsrechner — Eingabe",
      "title.stats": "Stromkosten und Erzeugungsrechner — Statistik",
      "title.settings": "Stromkosten und Erzeugungsrechner — Einstellungen",

      "input.h1": "Monatsverbrauch",
      "input.h1Yearly": "Jahresverbrauch",
      "input.lead":
        "Erfasse deinen Energieverbrauch (kWh) für jeden Monat. Die Kosten werden sofort berechnet und können jederzeit im Monat angepasst werden.",
      "input.yearH2": "Jahreswerte",
      "input.yearDesc": "Ein Wert pro Jahr für {year}.",
      "input.yearConsumption": "Gesamtverbrauch (kWh / Jahr)",
      "input.yearCostLabel": "Jahreskosten:",
      "input.solarProdLabel": "Gesamte Solarproduktion (kWh / Jahr)",
      "input.solarGridLabel": "Ins Netz eingespeister Solarstrom (kWh / Jahr)",
      "input.selfConsumed": "Eigenverbrauch:",
      "input.noPrice": "⚠ kein Preis",
      "input.solarProdCol": "PV-Strom erzeugt (kWh)",
      "input.solarGridCol": "Einspeisung (kWh)",
      "input.incomeCol": "Einnahme",
      "input.savingsCol": "Ersparnis",
      "input.hConsumption": "Aus dem Netz bezogener Strom in diesem Monat (Zählerstand).",
      "input.hProd": "Von der PV-Anlage erzeugte Energie in diesem Monat.",
      "input.hGrid": "Ins Netz eingespeiste Solarenergie in diesem Monat.",
      "input.hIncome": "Einnahme = Einspeisung (kWh) × Einspeisetarif des Monats.",
      "input.hSavings": "Ersparnis = selbst genutzter Solarstrom (Produktion − Einspeisung) × Effektivpreis des Monats.",
      "input.hCost": "Kosten = Verbrauch (kWh) × Effektivpreis des Monats (Energie + Infrastruktur).",
      "input.costNote":
        "Kosten = Monatsverbrauch (kWh) × Effektivpreis pro kWh (Energiepreis + Infrastrukturentgelt) des für den Monat gültigen Preiszeitraums. Preise unter Einstellungen → Preiszeiträume festlegen.",
      "input.tip":
        "Tipp: Lass einen Monat leer, wenn noch kein Wert vorliegt — leere Monate werden bei Durchschnitten nicht berücksichtigt.",
      "input.priceNoneLink":
        "Noch keine Preise — Preiszeitraum in den Einstellungen anlegen",
      "input.priceDefined": "{n} Preiszeitraum/-zeiträume definiert",

      "table.month": "Monat",
      "table.consumption": "Verbrauch (kWh)",
      "table.cost": "Kosten",
      "table.total": "Gesamt",

      "stats.h1": "Statistik",
      "stats.lead":
        "Jahressummen und Monatsdurchschnitte, basierend auf deinen Eingaben und Preisen.",
      "stats.viewEnergy": "Energie",
      "stats.viewCost": "Kosten",
      "stats.viewAutarky": "Autarkie",
      "stats.sAutarky": "Autarkiegrad",
      "stats.chartMonthlyAut": "Monatlicher Autarkiegrad",
      "stats.chartYearlyAut": "Jährlicher Autarkiegrad",
      "stats.sConsumption": "Verbrauch",
      "stats.sProduction": "Produktion",
      "stats.sFeedin": "Einspeisung",
      "stats.sEnergyCost": "Energiekosten",
      "stats.sSolarYield": "PV-Strom-Ertrag",
      "stats.allYears": "Alle Jahre",
      "stats.absCostYear": "Absolute Kosten / Jahr",
      "stats.totalCostAll": "Gesamtkosten (alle Jahre)",
      "stats.avgCostMonth": "Durchschnittskosten / Monat",
      "stats.incomeYear": "Einnahmen / Jahr",
      "stats.incomeAll": "Einnahmen gesamt (alle Jahre)",
      "stats.incomeMonth": "Ø Einnahmen / Monat",
      "stats.savingsYear": "Gesamtersparnis / Jahr",
      "stats.savingsAll": "Ersparnis gesamt (alle Jahre)",
      "stats.savingsMonth": "Ø Ersparnis / Monat",
      "stats.monthsWithData": "Anzahl erfasste Monate",
      "stats.fiktivLabel": "Fiktive Einnahme / Monat",
      "stats.fiktivInfo":
        "Fiktive Einnahme = durchschnittliche monatliche Ersparnis (Eigenverbrauch) + durchschnittliche monatliche Einspeisevergütung. Sie zeigt, was die PV-Anlage im Schnitt pro Monat ungefähr wert ist. Der graue Wert ist die zugehörige durchschnittliche kWh-Menge (Eigenverbrauch + Einspeisung) pro Monat.",
      "stats.totalSuffix": "gesamt",
      "stats.avgSuffix": "Ø",
      "stats.monthsPriced": "{n} Monat(e) mit Preis",
      "stats.yearsData": "{n} Jahr(e) mit Daten",
      "stats.monthsNoPrice": "⚠ {n} Monat(e) ohne Preis",
      "stats.chartMonthlyCost": "Monatliche Kosten",
      "stats.chartYearlyCost": "Jährliche Kosten",
      "stats.chartMonthlyEnergy": "Monatliche Energie",
      "stats.chartYearlyEnergy": "Jährliche Energie",
      "stats.emptyAll":
        "Noch keine Daten. Erfasse Verbrauch auf der {link}.",
      "stats.emptyYear":
        "Noch keine Daten für {year}. Erfasse Verbrauch auf der {link}.",
      "stats.noDataTip": "keine Daten",

      "solar.h2": "Photovoltaik: Eigenverbrauch vs. Netzeinspeisung",
      "solar.totalProd": "Gesamtproduktion",
      "solar.selfConsumed": "Eigenverbrauch",
      "solar.fedGrid": "Einspeisung",
      "solar.saved": "Ersparnis durch Eigenverbrauch",
      "solar.savedNoRate": "Preis festlegen zum Berechnen",
      "solar.splitSelf": "Eigen",
      "solar.splitGrid": "Netz",
      "solar.empty":
        "Gib die Gesamtproduktion und die Einspeisung auf der {link} ein, um deinen Eigenverbrauchsanteil zu sehen.",

      "feed.h2": "Photovoltaik: Einspeisevergütung",
      "feed.fedGrid": "Einspeisung",
      "feed.rate": "Einspeisetarif",
      "feed.income": "Ertrag",
      "feed.empty":
        "Lege einen Verkaufspreis-Zeitraum in den {link} an und erfasse die Einspeisung auf der Eingabe-Seite, um deinen Ertrag zu sehen.",

      "consume.h2": "Stromverbrauch",
      "consume.total": "Gesamtverbrauch",
      "consume.avgMonth": "Ø Verbrauch / Monat",
      "consume.autarky": "Autarkiegrad",
      "consume.selfUse": "Eigenverbrauch (PV)",
      "consume.grid": "Netzbezug",
      "consume.nonPv": "Verbrauch (ohne PV)",
      "consume.nonPvMonth": "Ø Verbrauch (ohne PV) / Monat",
      "consume.totalSub": "Netzbezug + PV-Eigenverbrauch",
      "consume.note":
        "Gesamtverbrauch = Netzbezug (deine abgerechneten kWh laut Zähler) + PV-Eigenverbrauch (direkt selbst genutzter Solarstrom, nie aus dem Netz bezogen). Der Autarkiegrad ist der Anteil des Gesamtverbrauchs, der durch die eigene PV gedeckt wird.",
      "consume.empty": "Erfasse Verbrauch auf der {link}, um deinen Verbrauch zu sehen.",

      "ev.h2": "Elektroauto",
      "ev.distance": "Gefahrene Strecke",
      "ev.costOutside": "Ladekosten (auswärts)",
      "ev.costHomeGrid": "Ladekosten (Netzstrom zu Hause)",
      "ev.savedHome": "Ersparnis durch Heimladen",
      "ev.outsideShare": "{pct} der Energie auswärts geladen",
      "ev.homeShare": "{pct} der Energie zu Hause geladen (Solar)",
      "ev.gridHomeShare": "{pct} der Energie zu Hause geladen (Netz)",
      "ev.splitHome": "Zuhause Solar",
      "ev.splitGridHome": "Zuhause Netz",
      "ev.splitOutside": "Auswärts",
      "ev.note":
        "Energie = Strecke × Verbrauch (kWh/100 km). Der Eigen-Solar-Anteil jedes Intervalls wird zu Hause geladen (Ersparnis); der Netzstrom-Anteil wird zu Hause aus dem Netz geladen und zum heimischen Strompreis bezahlt; der Rest wird auswärts zum Ladepreis bezahlt.",
      "ev.emptyYear": "Keine Elektroauto-Daten für {year}.",

      "amort.h2": "Amortisierungsrechnung PV-Anlage und Hausakku",
      "amort.investment": "Gesamtinvestition",
      "amort.investmentSub": "PV {pv} + Batterie {bat}",
      "amort.avgBenefit": "Ø Ertrag / Jahr",
      "amort.benefitSub": "Ersparnis {sav} + Einspeisung {feed}",
      "amort.benefitSubEv": "Ersparnis {sav} + Einspeisung {feed} + EV {ev}",
      "amort.time": "Amortisationszeit",
      "amort.years": "{n} Jahre",
      "amort.paidBack": "Bereits amortisiert",
      "amort.remainingSub": "noch {remaining}",
      "amort.payback": "Voraussichtlich im Jahr",
      "amort.needCost":
        "Gib die PV- und Batteriekosten in den {link} ein, um die Amortisation zu berechnen.",
      "amort.needSavings":
        "Noch kein PV-Ertrag — erfasse Solarproduktion mit einem Preis oder Einspeisetarif.",
      "amort.settingsLink": "Einstellungen",
      "amort.estimate":
        "Schätzung auf Basis der erfassten Jahre — unvollständige Jahre verzerren den Jahresdurchschnitt.",

      "settings.h1": "Einstellungen",
      "settings.lead":
        "Lege einen oder mehrere Preiszeiträume fest. Jeder hat einen Gültigkeitsbereich (von / bis, Monat & Jahr) und bestimmt die Kosten jedes abgedeckten Monats.",
      "settings.autosave": "Alle Änderungen werden automatisch gespeichert.",
      "settings.pricePeriods": "Preiszeiträume",
      "settings.pricePeriodsDesc":
        "Effektivpreis eines Monats = Energiepreis + Infrastrukturentgelt des abdeckenden Zeitraums.",
      "settings.feedPeriods": "Einspeise-Preiszeiträume (Verkauf)",
      "settings.feedPeriodsDesc":
        "Vergütung pro ins Netz eingespeister kWh, nach Gültigkeitszeitraum.",
      "settings.feedPrice": "Einspeisetarif /kWh",
      "settings.carParams": "Parameter Elektroauto",
      "settings.carParamsDesc":
        "Ladeintervalle für dein Elektroauto. Jedes hat einen Gültigkeitsbereich (von / bis), die gefahrenen Kilometer, den Ladepreis pro kWh, den Anteil, der durch eigenen Solarstrom gedeckt wird, und den Anteil Netzstrom zu Hause.",
      "settings.carKm": "Gefahrene Kilometer",
      "settings.carConsumption": "Verbrauch (kWh/100km)",
      "settings.carPricePerKwh": "Ladepreis ({cur}/kWh)",
      "settings.carPriceHint":
        "Gib den Ladepreis als {cur} pro kWh ein — eine Zahl wie 0,30 (= 0,30 {cur}/kWh).",
      "settings.carSolarPct": "Anteil eigener Solarstrom %",
      "settings.carGridPct": "Anteil Netzstrom zu Hause %",
      "settings.carExtGridPct": "Anteil externes Netz %",
      "settings.addCarInterval": "+ Intervall hinzufügen",
      "settings.noCarPeriods":
        "Noch keine Ladeintervalle. Füge eines hinzu, um dein Elektroauto zu erfassen.",
      "settings.evAmortLabel": "Elektroauto in Amortisation einbeziehen",
      "settings.evAmortHint":
        "An: Die durch Laden zu Hause mit eigenem Solarstrom gesparten Kosten werden als jährlicher Ertrag zur Amortisation von PV & Batterie hinzugerechnet. Aus: Das Elektroauto erscheint nur in seiner eigenen Statistik und beeinflusst die Amortisation nicht.",
      "settings.pickMonth": "Monat wählen",
      "settings.clearDate": "Löschen",
      "settings.validFrom": "Gültig von",
      "settings.validTo": "Gültig bis",
      "settings.energyPriceKwh": "Energiepreis /kWh",
      "settings.infraKwh": "Infrastruktur /kWh",
      "settings.effectiveKwh": "Effektiv /kWh",
      "settings.addPeriod": "+ Preiszeitraum hinzufügen",
      "settings.noPeriods":
        "Noch keine Preiszeiträume. Füge einen hinzu, um Kosten zu berechnen.",
      "settings.removeTitle": "Entfernen",
      "settings.appearance": "Darstellung & Sprache",
      "settings.theme": "Design",
      "settings.themeDark": "Dunkel",
      "settings.themeLight": "Hell",
      "settings.language": "Sprache",
      "settings.langEn": "Englisch",
      "settings.langDe": "Deutsch",
      "settings.investment": "Investition PV & Batterie",
      "settings.investmentDesc":
        "Einmalkosten und Kaufjahr, genutzt für die Amortisations-Statistik.",
      "settings.pvCost": "PV-Kosten",
      "settings.batteryCost": "Batteriekosten",
      "settings.purchaseYear": "Kaufjahr",
      "settings.solarInput": "Dateneingabe",
      "settings.solarModeLabel": "Daten pro Monat erfassen",
      "settings.solarModeHint":
        "An: Verbrauch und Solar pro Monat erfassen. Aus: je einen Jahreswert pro Jahr (Verbrauch, Produktion, Einspeisung). Beim Umschalten bleiben beide Datensätze erhalten.",
      "settings.currency": "Währung",
      "settings.currencySymbol": "Währungssymbol",
      "settings.data": "Daten",
      "settings.dataDesc":
        "Deine Werte und Preise werden lokal in diesem Browser gespeichert. Exportiere ein Backup oder importiere es auf einem anderen Gerät.",
      "settings.export": "Daten exportieren (JSON)",
      "settings.import": "Daten importieren",
      "settings.clear": "Alle Daten löschen",

      "val.invalidTitle": "Unvollständige oder vertauschte Daten",
      "val.invalidBody":
        "{n} Zeitraum/Zeiträume haben ein fehlendes Datum oder ein Ende vor dem Beginn. Bitte korrigieren, um zu speichern.",
      "val.overlapTitle": "Überlappende Preiszeiträume",
      "val.overlapBody":
        "Zwei Zeiträume decken denselben Monat ab, der Preis wäre mehrdeutig:",
      "val.overlapJoin": "überschneidet sich mit",
      "val.pctOverTitle": "Ladeverteilung über 100%",
      "val.pctOverBody":
        "{n} Intervall(e) haben Eigen-Solar-% + Netzstrom-zu-Hause-% über 100%. Bitte reduzieren, sodass die Anteile zusammen höchstens 100% ergeben.",
      "val.uncoveredTitle": "Verbrauch ohne Preis",
      "val.uncoveredBody":
        "Diese Monate haben Verbrauch, aber kein Preiszeitraum deckt sie ab — ihre Kosten werden nicht gezählt: {ranges}",
      "val.unusedTitle": "Preiszeitraum ohne Wirkung",
      "val.unusedBody":
        "Diese Zeiträume decken keinen Monat mit Verbrauchsdaten ab und beeinflussen die aktuelle Statistik nicht:",
      "val.okTitle": "Alles in Ordnung",
      "val.okBody": "Keine Überlappungen, jeder Wert hat einen Preis.",

      "toast.saved": "Einstellungen gespeichert ✓",
      "toast.imported": "Daten importiert ✓",
      "toast.invalidFile": "Ungültige Datei",
      "toast.cleared": "Alle Daten gelöscht",
      "confirm.clear":
        "ALLE Werte und Einstellungen löschen? Dies kann nicht rückgängig gemacht werden.",
    },
  };

  function t(key, vars) {
    const lang = getLang();
    let str = (I18N[lang] && I18N[lang][key]) || I18N.en[key] || key;
    if (vars) {
      Object.keys(vars).forEach((k) => {
        str = str.split("{" + k + "}").join(String(vars[k]));
      });
    }
    return str;
  }

  /* ---- theme + language application ---------------------------------------- */

  function applyPrefs() {
    const s = loadSettings();
    document.documentElement.setAttribute(
      "data-theme",
      s.theme === "light" ? "light" : "dark"
    );
    document.documentElement.setAttribute("lang", getLang());
    translateDOM();
  }

  // Translate any element carrying data-i18n / data-i18n-ph / data-i18n-title.
  function translateDOM(root) {
    const scope = root || document;
    scope.querySelectorAll("[data-i18n]").forEach((el) => {
      el.textContent = t(el.getAttribute("data-i18n"));
    });
    scope.querySelectorAll("[data-i18n-ph]").forEach((el) => {
      el.setAttribute("placeholder", t(el.getAttribute("data-i18n-ph")));
    });
    scope.querySelectorAll("[data-i18n-title]").forEach((el) => {
      el.setAttribute("title", t(el.getAttribute("data-i18n-title")));
    });
  }

  /* ---- formatting --------------------------------------------------------- */

  function formatNumber(n) {
    const locale = getLang() === "de" ? "de-DE" : "en-US";
    return new Intl.NumberFormat(locale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(Number(n) || 0);
  }

  function formatMoney(n) {
    // currency is user-provided; escape it since formatMoney output is often
    // interpolated into innerHTML / attribute values.
    return formatNumber(n) + " " + escapeHtml(loadSettings().currency);
  }

  function formatKwh(n) {
    return formatNumber(n) + " kWh";
  }

  /* ---- shared nav --------------------------------------------------------- */

  function renderNav(active) {
    const links = [
      { href: "index.html", label: t("nav.input"), key: "input" },
      { href: "statistics.html", label: t("nav.stats"), key: "stats" },
      { href: "settings.html", label: t("nav.settings"), key: "settings" },
    ];
    const nav = document.getElementById("nav");
    if (!nav) return;
    nav.innerHTML =
      '<div class="brand"><span class="brand-mark">⚡</span> ' +
      t("nav.brand") +
      "</div>" +
      '<div class="nav-links">' +
      links
        .map(
          (l) =>
            `<a href="${l.href}" class="${l.key === active ? "active" : ""}">${l.label}</a>`
        )
        .join("") +
      "</div>";
  }

  /* ---- export ------------------------------------------------------------- */

  window.EC = {
    MONTHS,
    loadSettings,
    saveSettings,
    loadEntries,
    saveEntries,
    getYearData,
    setMonthValue,
    getSolar,
    setSolar,
    inputMode,
    getMonthlySolar,
    setMonthlySolar,
    getYearlyConsumption,
    setYearlyConsumption,
    availableYears,
    newId,
    escapeHtml,
    sanitizeImport,
    keyToYM,
    ymToLabel,
    isPeriodValid,
    periodPrice,
    periodForMonth,
    getAllDataMonths,
    validatePrices,
    validatePeriodList,
    yearStats,
    allYearsStats,
    amortization,
    evStats,
    t,
    getLang,
    monthName,
    monthShort,
    applyPrefs,
    translateDOM,
    formatNumber,
    formatMoney,
    formatKwh,
    renderNav,
  };
})();
