const XANO_BASE = 'https://xy2f-yrzu-6a37.n7d.xano.io/api:w59maQEh';

// Drug search and pharmacy pricing are proxied through Xano so the RxLogic API
// key stays server-side and the browser never makes a cross-origin call to
// RxLogic directly. The direct browser-to-RxLogic calls were what triggered the
// CORS failures (custom apiKey header forced a preflight on every request, and
// RxLogic had to whitelist our origin). Xano talks to RxLogic server-to-server,
// where CORS does not apply.
const DRUG_SEARCH_URL      = `${XANO_BASE}/drug_search`;
const PHARMACY_PRICING_URL = `${XANO_BASE}/pharmacy_pricing`;

// The pricing group is partner-specific. Webflow renders the partner's groupNum
// (from the CMS collection item) into the page, and we read it here so each
// partner's pricing rules are applied. Falls back to TPD001 if the page doesn't
// supply one. Reads, in order: a window global, then a hidden element's
// data-group-num attribute or its text content.
function getGroupNum() {
    const fromGlobal = (typeof window !== 'undefined' && window.PARTNER_GROUP_NUM) || '';
    const el = document.getElementById('partner-groupnum');
    const fromEl = (el && (el.getAttribute('data-group-num') || el.textContent)) || '';
    const groupNum = String(fromGlobal || fromEl).trim();
    return groupNum || 'TPD001';
}

// ---- Per-micropage behavior, provided inline by the Webflow page ----
// PAGE_TYPE:
//   'group'    (default) — feature the lowest Tier-1 pharmacy per pricing group
//                          (the /s/ general-search behavior)
//   'pharmacy'           — feature the partner's own branded pharmacies, matched
//                          against PARTNER_BRAND_CSV (the /p/ pharmacy behavior)
// ALL_CHAINS_HIDE 'true' drops blanket "ALLCHAINS CASH" rows.
const PAGE_TYPE         = String((typeof window !== 'undefined' && window.PAGE_TYPE) || 'group').toLowerCase();
const PARTNER_BRAND_CSV = String((typeof window !== 'undefined' && window.PARTNER_BRAND_CSV) || '').trim();
const ALL_CHAINS_HIDE   = String((typeof window !== 'undefined' && window.ALL_CHAINS_HIDE) || '').trim().toLowerCase() === 'true';

// FEATURED_FALLBACK 'general' (or 'true') is an opt-in for partner-group pages
// whose group has no pharmacies of its own (an employer or health plan, e.g.
// HealthOne / HO001). When that group returns no Tier-1 row, the featured
// (starred) slots are filled from the general TPD001 list, exactly as on a
// page with no group. Pages that do not set it keep the strict rule: no
// partner Tier-1 in range, no pin. Read at search time so the page can set it
// anywhere before the first search.
function featuredFallbackToGeneral() {
    const v = String((typeof window !== 'undefined' && window.FEATURED_FALLBACK) || '').trim().toLowerCase();
    return v === 'general' || v === 'true';
}

// Does this pharmacy's name contain any of the partner's brand tokens?
function isBrandMatch(pharmacy, brandCsv) {
    const name = (pharmacy?.Pharmacy?.Name || '').toUpperCase();
    if (!name || !brandCsv) return false;
    return brandCsv.split(',').map(s => s.trim().toUpperCase()).filter(Boolean).some(tok => name.includes(tok));
}

const inputField = document.getElementById('inputDrugs');
const suggestionsDiv = document.getElementById('drugSuggestions');
const dosageDropdown = document.getElementById('dosageDropdown');
const formDropdown = document.getElementById('formDropdown');
const pharmacyListDiv = document.getElementById('pharmacyList');
const recentSearchesList = document.getElementById('recentSearchesList');

const isFirstLoading = true;
const resultsDiv = document.getElementById('results-div');

if (isFirstLoading && resultsDiv) {
    resultsDiv.style.display = 'none';
}

let drugData = [];

// Lock dosage/form/quantity/search until a prescription is selected
const quantityField = document.getElementById('quantity');
const searchButton  = document.getElementById('searchButton')
    || document.getElementById('search-button')
    || document.getElementById('searchButton1')
    || document.getElementById('search-btn');
const lockableFields = [dosageDropdown, formDropdown, quantityField, searchButton];

function updateFieldLock() {
    const hasDrug = inputField.value.trim().length > 0 && drugData.length > 0;
    lockableFields.forEach(f => {
        if (!f) return;
        f.disabled = !hasDrug;
    });
}
// Disable on load
lockableFields.forEach(f => { if (f) f.disabled = true; });
// the quantity box is type=number; without step="any" browsers flag 2.4 as invalid
if (quantityField) quantityField.setAttribute('step', 'any');
let currentNDC = '';
let recentSearches = [];
let userZip = null;
let userCity = null;
let userState = null;
let userRadius = null;

// Physical location — button-triggered GPS, IP fallback, never overwritten by manual zip
let ipDetectedZip    = null;
let ipDetectedCity   = null;
let ipDetectedState  = null;
let ipDetectedSource = null; // 'gps', 'ip', 'stored', or 'fallback'

// --- TRACKING STATE ---
let currentSearchRecordId = null;
let hasPrinted = false;
let currentSelectedNpi = null;
let currentSelectedPosition = null;
let currentSelectedIsFeatured = false;
let isRecentSearch = false;
const SESSION_START = new Date();

const DEVICE_TYPE = /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ? 'mobile' : 'desktop';
const BROWSER = (() => {
    const ua = navigator.userAgent;
    if (/Edg/i.test(ua)) return 'Edge';
    if (/Chrome/i.test(ua)) return 'Chrome';
    if (/Safari/i.test(ua) && !/Chrome/i.test(ua)) return 'Safari';
    if (/Firefox/i.test(ua)) return 'Firefox';
    if (/MSIE|Trident/i.test(ua)) return 'Internet Explorer';
    return 'Other';
})();

function getSessionDuration() {
    return Math.round((new Date() - SESSION_START) / 1000);
}

function getOrCreateSessionId() {
    let sessionId = localStorage.getItem('myrxcard_session_id');
    if (!sessionId) {
        sessionId = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
            const r = Math.random() * 16 | 0;
            const v = c === 'x' ? r : (r & 0x3 | 0x8);
            return v.toString(16);
        });
        localStorage.setItem('myrxcard_session_id', sessionId);
    }
    return sessionId;
}

const SESSION_ID = getOrCreateSessionId();
const SOURCE_URL    = window.location.href;
const SOURCE_DOMAIN = window.location.hostname;
const SOURCE_PATH   = window.location.pathname;

async function trackSearch(data) {
    // Every search (incl. radius/pricing re-fires) is its OWN new row; print and
    // card-save later PATCH this row. newRow:true forces a fresh insert.
    if (window.rxTrack) { hasPrinted = false; window.rxTrack.log(data, { newRow: true }); return; }
    // Fallback (rxtrack.js not loaded): legacy one-row-per-search behavior.
    try {
        const response = await fetch(`${XANO_BASE}/search_events`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data)
        });
        const result = await response.json();
        currentSearchRecordId = result.id || result.search_events_id || null;
        hasPrinted = false;
    } catch (e) {}
}

async function updateSearchRecord(data) {
    if (window.rxTrack) { window.rxTrack.log(data); return; }
    if (!currentSearchRecordId) return;
    try {
        await fetch(`${XANO_BASE}/search_events/${currentSearchRecordId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data)
        });
    } catch (e) {}
}

window.addEventListener('beforeunload', () => {
    // With rxTrack the current row id lives there, not in currentSearchRecordId
    // (which only the legacy fallback sets) — read whichever is populated.
    const _rid = (window.rxTrack && window.rxTrack.recordId && window.rxTrack.recordId()) || currentSearchRecordId;
    if (_rid && !hasPrinted) {
        const payload = JSON.stringify({
            session_duration_seconds: getSessionDuration(),
            session_start: SESSION_START.toISOString(),
            abandoned: true
        });
        // NOT sendBeacon: beacons always POST, and POST /search_events/{id} is a
        // 404 in Xano (the row route is PATCH) — so the old beacon never landed.
        // keepalive lets this PATCH finish across the unload.
        try {
            fetch(`${XANO_BASE}/search_events/${_rid}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: payload,
                keepalive: true
            });
        } catch (e) {}
    }
});

document.addEventListener('DOMContentLoaded', () => {
    const printBtn = document.getElementById('print');
    if (printBtn) {
        printBtn.addEventListener('click', () => {
            hasPrinted = true;
            const pharmacyName = document.getElementById('selected-pharmacy-name1')?.textContent || '';
            const price = document.getElementById('selected-price1')?.textContent?.replace('$', '') || '';
            const cardPosition = currentSelectedPosition !== null ? currentSelectedPosition : -1;
            updateSearchRecord({
                printed: true,
                platform: 'physical',
                printed_pharmacy_name: pharmacyName,
                printed_pharmacy_npi: currentSelectedNpi,
                printed_pharmacy_price: parseFloat(price) || null,
                printed_is_featured: currentSelectedIsFeatured,
                printed_card_position: cardPosition,
                session_duration_seconds: getSessionDuration(),
                session_start: SESSION_START.toISOString(),
                printed_timestamp: new Date().toISOString()
            });
        });
    }
});

function saveLocationToLocalStorage(zip, city, state, radius) {
    localStorage.setItem('userZip', zip);
    localStorage.setItem('userCity', city);
    localStorage.setItem('userState', state);
    localStorage.setItem('userRadius', radius);
}

function loadLocationFromLocalStorage() {
    return {
        zip:    localStorage.getItem('userZip'),
        city:   localStorage.getItem('userCity'),
        state:  localStorage.getItem('userState'),
        radius: localStorage.getItem('userRadius')
    };
}

function displayLocation(zip, city, state, radius) {
    const zipEl   = document.getElementById('location-zip');
    const cityEl  = document.getElementById('location-city');
    const stateEl = document.getElementById('location-state');
    const radEl   = document.getElementById('radius');
    if (zipEl)   zipEl.innerText   = zip    || 'N/A';
    if (cityEl)  cityEl.innerText  = city   || 'N/A';
    if (stateEl) stateEl.innerText = state  || 'N/A';
    if (radEl)   radEl.innerText   = radius || '10';
}

// ---- Location detection helpers ----

async function reverseGeocodeToZip(lat, lng) {
    try {
        const url = `https://geocoding.geo.census.gov/geocoder/geographies/coordinates?x=${lng}&y=${lat}&benchmark=Public_AR_Current&vintage=Current_Current&layers=2010+Census+ZIP+Code+Tabulation+Areas&format=json`;
        const data = await (await fetch(url)).json();
        const zip = data?.result?.geographies?.['2010 Census ZIP Code Tabulation Areas']?.[0]?.ZCTA5;
        if (zip) return zip;
    } catch (e) {}
    try {
        const nom = await (await fetch(
            `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=json`,
            { headers: { 'Accept-Language': 'en' } }
        )).json();
        const zip = nom?.address?.postcode?.substring(0, 5);
        if (zip) return zip;
    } catch (e) {}
    return null;
}

async function detectByBrowser() {
    return new Promise((resolve) => {
        if (!navigator.geolocation) { resolve(null); return; }

        // Hard timeout on the whole operation — not just GPS acquisition
        const hardTimeout = setTimeout(() => resolve(null), 10000);

        navigator.geolocation.getCurrentPosition(
            async (pos) => {
                try {
                    const { latitude, longitude } = pos.coords;
                    const zip = await Promise.race([
                        reverseGeocodeToZip(latitude, longitude),
                        new Promise((_, reject) => setTimeout(() => reject(new Error('geocode timeout')), 5000))
                    ]);
                    clearTimeout(hardTimeout);
                    if (!zip) { resolve(null); return; }
                    const zData = await Promise.race([
                        fetch(`https://api.zippopotam.us/us/${zip}`).then(r => r.json()),
                        new Promise((_, reject) => setTimeout(() => reject(new Error('zip timeout')), 4000))
                    ]);
                    resolve({
                        zip,
                        city:   zData?.places?.[0]?.['place name']         || '',
                        state:  zData?.places?.[0]?.['state abbreviation'] || '',
                        source: 'gps'
                    });
                } catch {
                    clearTimeout(hardTimeout);
                    resolve(null);
                }
            },
            () => { clearTimeout(hardTimeout); resolve(null); },
            { timeout: 6000, maximumAge: 300000, enableHighAccuracy: true }
        );
    });
}

// Fetch JSON but never hang: abort after `ms` so a throttled/stalled endpoint
// can't freeze location detection forever.
async function fetchJsonWithTimeout(url, ms) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), ms);
    try {
        const res = await fetch(url, { signal: ctrl.signal });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return await res.json();
    } finally {
        clearTimeout(t);
    }
}

async function detectByIp() {
    // Try providers in order; each capped at 4s. ipapi.co's free tier stalls
    // under load (the old no-timeout call is what hung "Detecting location…"),
    // so ipwho.is is a fallback before we give up to a default ZIP.
    const providers = [
        'https://ipwho.is/',
        'https://ipapi.co/json/'
    ];
    for (const url of providers) {
        try {
            const loc = await fetchJsonWithTimeout(url, 4000);
            const zip = loc.postal || loc.zip;
            if (zip) {
                return {
                    zip,
                    city:  loc.city        || 'Default City',
                    state: loc.region_code || loc.region || 'Default State',
                    source: 'ip'
                };
            }
        } catch (e) { /* try next provider */ }
    }
    return { zip: '00000', city: 'Default City', state: 'Default State', source: 'fallback' };
}

async function detectLocation() {
    // IP only on first load — no GPS prompt on page load
    const result = await detectByIp();

    userZip    = result.zip;
    userCity   = result.city;
    userState  = result.state;
    userRadius = '10';

    ipDetectedZip    = result.zip;
    ipDetectedCity   = result.city;
    ipDetectedState  = result.state;
    ipDetectedSource = result.source;

    saveLocationToLocalStorage(userZip, userCity, userState, userRadius);
    displayLocation(userZip, userCity, userState, userRadius);
}

// ---- Compatibility bridge for the standalone /s/ location widget ----
// That widget is its own Webflow embed that reads and writes location state
// through window._rxState (userZip/… and displayLocation/detectByBrowser/
// saveLocationToLocalStorage/triggerSearch). The old engine defined _rxState;
// main.js keeps location in closures, so without this bridge the widget polls
// _rxState.userZip forever and stays stuck on "Detecting location…". The
// getters/setters bind to main.js's own variables, so both share one source
// of truth (a ZIP the user types in the widget flows into the next search).
window._rxState = window._rxState || {};
Object.defineProperties(window._rxState, {
    userZip:          { get: () => userZip,          set: v => { userZip = v; },          configurable: true },
    userCity:         { get: () => userCity,         set: v => { userCity = v; },         configurable: true },
    userState:        { get: () => userState,        set: v => { userState = v; },        configurable: true },
    userRadius:       { get: () => userRadius,       set: v => { userRadius = v; },       configurable: true },
    ipDetectedZip:    { get: () => ipDetectedZip,    set: v => { ipDetectedZip = v; },    configurable: true },
    ipDetectedCity:   { get: () => ipDetectedCity,   set: v => { ipDetectedCity = v; },   configurable: true },
    ipDetectedState:  { get: () => ipDetectedState,  set: v => { ipDetectedState = v; },  configurable: true },
    ipDetectedSource: { get: () => ipDetectedSource, set: v => { ipDetectedSource = v; }, configurable: true }
});
window._rxState.displayLocation            = displayLocation;
window._rxState.detectByBrowser            = detectByBrowser;
window._rxState.saveLocationToLocalStorage = saveLocationToLocalStorage;
window._rxState.triggerSearch              = triggerSearch;

// ---- Boot ----

document.addEventListener('DOMContentLoaded', function () {
    const storedLocation = loadLocationFromLocalStorage();
    userZip    = storedLocation.zip;
    userCity   = storedLocation.city;
    userState  = storedLocation.state;
    userRadius = storedLocation.radius;

    // Seed ip_ fields from stored location as fallback
    ipDetectedZip    = userZip;
    ipDetectedCity   = userCity;
    ipDetectedState  = userState;
    ipDetectedSource = 'stored';

    if (!userZip || !userCity || !userState || !userRadius) {
        detectLocation(); // IP only — no GPS prompt
    } else {
        displayLocation(userZip, userCity, userState, userRadius);
    }

    // ---- Use My Location button ----
    const locationBtn = document.getElementById('use-my-location');
    if (locationBtn) {
        locationBtn.addEventListener('click', async () => {
            const originalText = locationBtn.innerHTML;
            locationBtn.innerHTML = `
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="animation:spin 1s linear infinite">
                    <path d="M21 12a9 9 0 1 1-6.219-8.56"/>
                </svg>
                Detecting...`;
            locationBtn.disabled = true;

            const result = await detectByBrowser();

            if (result) {
                // Update both search location AND frozen ip fields
                userZip    = result.zip;
                userCity   = result.city;
                userState  = result.state;
                userRadius = userRadius || '10';

                ipDetectedZip    = result.zip;
                ipDetectedCity   = result.city;
                ipDetectedState  = result.state;
                ipDetectedSource = 'gps';

                saveLocationToLocalStorage(userZip, userCity, userState, userRadius);
                displayLocation(userZip, userCity, userState, userRadius);

                // Re-run search with new location if a drug is already selected
                triggerSearch();

                locationBtn.innerHTML = `
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                        <polyline points="20 6 9 17 4 12"/>
                    </svg>
                    Location updated`;
                setTimeout(() => {
                    locationBtn.innerHTML = originalText;
                    locationBtn.disabled = false;
                }, 2500);
            } else {
                locationBtn.innerHTML = `
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                        <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
                    </svg>
                    Could not detect location`;
                setTimeout(() => {
                    locationBtn.innerHTML = originalText;
                    locationBtn.disabled = false;
                }, 2500);
            }
        });
    }

    // Inject spinner keyframe once
    if (!document.getElementById('location-btn-styles')) {
        const s = document.createElement('style');
        s.id = 'location-btn-styles';
        s.textContent = `@keyframes spin { 0%{transform:rotate(0deg)} 100%{transform:rotate(360deg)} }`;
        document.head.appendChild(s);
    }

    // ---- Location form ----
    const form = document.getElementById('update-location-form');
    if (form) {
        form.addEventListener('submit', async function (event) {
            event.preventDefault();
            const zip = document.getElementById('zip').value.trim();
            let radius = document.getElementById('search-radius').value.trim();
            const errorMessage = document.querySelector('.w-form-fail');
            if (!zip) return;
            if (!radius) radius = '10';
            errorMessage.innerText = '';
            errorMessage.style.display = 'none';
            let errors = [];
            if (!zip.match(/^\d{5}(-\d{4})?$/)) errors.push('Invalid ZIP code format. Use 12345 or 12345-6789.');
            const radiusNum = Number(radius);
            if (!/^\d+$/.test(radius) || isNaN(radiusNum) || radiusNum < 1 || radiusNum > 500) errors.push('Invalid radius. Enter a number between 1 and 500.');
            if (errors.length > 0) {
                errorMessage.innerText = errors.join('\n');
                errorMessage.style.display = 'block';
                return;
            }
            try {
                const response = await fetch(`https://api.zippopotam.us/us/${zip}`);
                const data = await response.json();
                // Update search location only — ipDetected fields remain unchanged
                userCity   = data.places[0]['place name'];
                userState  = data.places[0]['state abbreviation'];
                userZip    = zip;
                userRadius = radius;
                saveLocationToLocalStorage(userZip, userCity, userState, userRadius);
                displayLocation(userZip, userCity, userState, userRadius);
            } catch (error) {
                console.error('Error fetching ZIP code data:', error);
                displayLocation('Error', 'Error', 'Error', 'Error');
            }
        });
    }
});

// Normalize whatever the proxy returns into a plain array. Tolerates a bare
// array, a Xano transport envelope ({ response: { result } }), a { result }
// or { Response } wrapper, or an error/empty object — anything non-array
// becomes [] so callers can always safely .forEach/.filter/.map.
function asArray(data) {
    if (Array.isArray(data)) return data;
    if (data && typeof data === 'object') {
        if (Array.isArray(data.result)) return data.result;
        if (Array.isArray(data.Response)) return data.Response;
        if (data.response) return asArray(data.response.result ?? data.response);
    }
    return [];
}

async function fetchDrugs(query) {
    try {
        const response = await fetch(`${DRUG_SEARCH_URL}?name=${encodeURIComponent(query)}`);
        const data = await response.json();
        return asArray(data);
    } catch (error) {
        console.error('Error fetching drugs:', error);
        return [];
    }
}

async function fetchPharmacies(payload) {
    try {
        const response = await fetch(PHARMACY_PRICING_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
        if (!response.ok) {
            const errorText = await response.text();
            { const _ld = document.getElementById('loader'); if (_ld) _ld.style.display = 'none'; }
            console.error('Server Error:', errorText);
            document.getElementById('errorMessage').textContent = 'Server error occurred: ' + errorText;
            return [];
        }
        const data = await response.json();
        { const _ld = document.getElementById('loader'); if (_ld) _ld.style.display = 'none'; }
        // Pricing result is normally { Response: [...] }; unwrap a transport
        // envelope if one slips through, and always hand back an array.
        const result = (data && data.response && data.response.result) ? data.response.result : data;
        return asArray(result?.Response ?? result);
    } catch (error) {
        { const _ld = document.getElementById('loader'); if (_ld) _ld.style.display = 'none'; }
        console.error('Error fetching pharmacies:', error);
        document.getElementById('errorMessage').textContent = 'Failed to fetch pharmacies.';
        return [];
    }
}

inputField.addEventListener('input',       () => { document.getElementById('errorMessage').textContent = ''; });
dosageDropdown.addEventListener('change',  () => { document.getElementById('errorMessage').textContent = ''; });
formDropdown.addEventListener('change',    () => { document.getElementById('errorMessage').textContent = ''; });

function storeAndDisplayRecent5Search(drugName, drugDetails) {
    storeRecentSearch(drugName, drugDetails);
    displayRecentSearches();
}

function storeRecentSearch(drugName, drugDetails) {
    let items = localStorage.getItem('recentSearches');
    recentSearches = items ? JSON.parse(items) : [];
    if (!recentSearches.some(item => item.name === drugName)) {
        recentSearches.unshift({ name: drugName, details: drugDetails });
        if (recentSearches.length > 5) recentSearches.pop();
        localStorage.setItem('recentSearches', JSON.stringify(recentSearches));
    }
}

const recentSearchesDataFetch = async (query, drugDetails) => {
    isRecentSearch = true;
    showLoader();
    try {
        const q = String(query).trim();
        // The stored query is the full drug name (e.g. "Citalopram Hydrobromide").
        // Searching the full multi-word name can return little/nothing, which left
        // the dosage/form dropdowns empty and the fields locked. Search by the first
        // word (ingredient/brand root) — the same result set a typed search gets —
        // then scope to this exact drug so the variants populate and stay editable.
        const broad = q.split(/\s+/)[0];
        let drugs = await fetchDrugs(broad.length >= 3 ? broad : q);
        if (!drugs.length && broad.toLowerCase() !== q.toLowerCase()) drugs = await fetchDrugs(q);

        suggestionsDiv.innerHTML = '';

        const variants = drugs.filter(d => String(d.MedDrugName || '').toLowerCase() === q.toLowerCase());
        const storedSearches = JSON.parse(localStorage.getItem('recentSearches')) || [];
        const storedDrug     = storedSearches.find(s => s.name === query);
        const storedQuantity = storedDrug?.details?.quantity;

        if (variants.length) {
            // Scope drugData to this drug so the dropdowns and the change-filters
            // only show its strengths/forms — and stay fully editable.
            drugData = variants;
            currentNDC = pickBestVariant(variants).Ndc;
            const dosages = new Set(), forms = new Set(), qtys = new Set();
            variants.forEach(d => {
                dosages.add(`${d.MedStrength} ${d.Uom}`);
                forms.add(d.DosageForm);
                if (d.Quantity) qtys.add(d.Quantity);
            });
            renderDropdown(dosageDropdown, [...dosages], drugDetails.dosages?.[0]);
            renderDropdown(formDropdown,   [...forms],   drugDetails.forms?.[0]);
            document.getElementById('quantity').value = storedQuantity || drugDetails.quantity || [...qtys][0] || 30;
        } else {
            // Fallback: couldn't fetch variants — keep the stored selection visible
            // and seed drugData from it so nothing locks up.
            drugData = drugs.length ? drugs : [drugDetails.overallData].filter(Boolean);
            if (drugDetails.dosages?.length) renderDropdown(dosageDropdown, drugDetails.dosages, drugDetails.dosages[0]);
            if (drugDetails.forms?.length)   renderDropdown(formDropdown,   drugDetails.forms,   drugDetails.forms[0]);
            document.getElementById('quantity').value = storedQuantity || drugDetails.quantity || 30;
        }

        updateFieldLock();

        // Run the search from the stored details (handleDrugSearch also falls back to
        // the recentSearches record to resolve the drug).
        await handleDrugSearch(
            drugDetails?.overallData?.MedDrugName,
            drugDetails.dosages?.[0],
            drugDetails.forms?.[0],
            document.getElementById('quantity').value
        );
    } catch (e) {
        console.error('Recent search failed:', e);
        const err = document.getElementById('errorMessage');
        if (err) err.textContent = 'Could not load that recent search.';
    } finally {
        hideLoader();
    }
};

function displayRecentSearches(removeAllOptions = true) {
    recentSearchesList.innerHTML = recentSearches
        .map(s => `<div class="search-item" data-drug="${s.name}" data-details='${JSON.stringify(s.details)}'>${s.name}<div class="clear-search">x</div></div>`)
        .join('');
    document.querySelectorAll('.search-item').forEach(item => item.replaceWith(item.cloneNode(true)));
    const searchItems = document.querySelectorAll('.search-item');
    searchItems.forEach((item) => {
        item.addEventListener('click', (event) => {
            const drugName    = event.target.dataset.drug;
            const drugDetails = JSON.parse(event.target.dataset.details);
            inputField.value  = drugName;
            if (removeAllOptions) {
                dosageDropdown.innerHTML = '<option value=""></option>';
                formDropdown.innerHTML   = '<option value=""></option>';
            }
            const stored      = JSON.parse(localStorage.getItem('recentSearches')) || [];
            const match       = stored.find(s => s.name === drugName);
            const selectedQty = match?.details?.quantity || drugDetails.quantity || 30;
            recentSearchesDataFetch(drugName, { ...drugDetails, quantity: selectedQty });
            const qDisplay = document.getElementById('selected-quantity');
            if (qDisplay) qDisplay.textContent = selectedQty;
        });
    });
    document.querySelectorAll('.clear-search').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const drugName = btn.closest('.search-item').dataset.drug;
            recentSearches = recentSearches.filter(s => s.name !== drugName);
            let stored = JSON.parse(localStorage.getItem('recentSearches')) || [];
            stored = stored.filter(s => s.name !== drugName);
            localStorage.setItem('recentSearches', JSON.stringify(stored));
            displayRecentSearches();
        });
    });
}

function loadRecentSearches() {
    recentSearches = JSON.parse(localStorage.getItem('recentSearches')) || [];
    displayRecentSearches();
}

function debounce(func, delay) {
    let timeoutId;
    return function (...args) { clearTimeout(timeoutId); timeoutId = setTimeout(() => func.apply(this, args), delay); };
}

// ── Manufacturer-first NDC selection ────────────────────────────────────────
// RxLogic's name search mixes real manufacturer rows with repackager and
// delisted NDCs that carry the same drug name but stale pricing data. Brand
// Lipitor 20 MG, for example, comes back as 4 Viatris rows (IsBrand, WAC,
// NADAC all set, AWP ~$24/tab) plus a dozen repackager rows (Preferred
// Pharmaceuticals, PD-Rx, Quality Care…) with none of those fields and an AWP
// of ~$3.64/tab. Pricing the first name/strength/form match sent a repackager
// NDC no pharmacy stocks and showed $289 for a drug that adjudicates at $1,800.
// Rank rows so a real manufacturer NDC always wins; ties keep RxLogic's order.
function variantRank(d) {
    let r = 0;
    if (d?.IsBrand === true || d?.BrandNameCode === 'T') r += 4;
    if (d?.NADAC != null) r += 2;
    if (d?.WAC   != null) r += 1;
    return r;
}

// The highest-ranked rows of a variant list (all of them if none stand out).
function preferredVariants(variants) {
    const rows = (variants || []).filter(Boolean);
    if (!rows.length) return [];
    const top = Math.max(...rows.map(variantRank));
    return rows.filter(d => variantRank(d) === top);
}

// The single row to price from a list of candidates: highest rank, first wins ties.
function pickBestVariant(variants) {
    return preferredVariants(variants)[0] || null;
}

// Pick the best default quantity from a drug's variants.
// Uses the most common MedPackSize across all variants of the same drug,
// so a drug with entries for pack sizes [1, 30, 30, 100] defaults to 30.
// (Deliberately counts every row, repackagers included: manufacturer rows skew
// to bulk bottles, and preferring them here pushed generics to 1000-count.)
function pickBestPackSize(variants) {
    // Pack size is a decimal. Whole-number sizes truncate as before (28.35 g ->
    // 28). A size under 1 is a per-pen/per-vial amount (Mounjaro: 0.5 mL per
    // pen), and parseInt made it 0, dropped it, and fell back to 30 -> 30 mL
    // = 60 pens, $16,900. Scale those by the pens-per-box count instead, so a
    // 4-pen box defaults to 2 mL.
    const sizes = variants.map(d => {
        const n = parseFloat(d.MedPackSize);
        if (!(n > 0)) return 0;
        return n >= 1 ? Math.floor(n) : Math.round(n * (parseFloat(d.PackageQuantity) || 1) * 100) / 100;
    }).filter(s => s > 0);
    if (!sizes.length) return 30;
    // Count frequency of each size
    const freq = new Map();
    for (const s of sizes) freq.set(s, (freq.get(s) || 0) + 1);
    // Return the most common; ties broken by largest size
    return [...freq.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0];
}

// ── Days-supply toggle (30-day / 90-day) ─────────────────────────────────────
// Dispense fees tier by day supply (e.g. Safeway NADAC: ~$12.50 at 30-day, ~$15
// at 90-day), so the claim must carry the right day supply or the price won't
// match the pharmacy. Day supply is its OWN value here — it does NOT change the
// quantity (a 30-day fill isn't always 30 tablets). Quantity stays driven by the
// drug's pack size; this toggle only sets what we send as daysSupply.
let selectedDaysSupply = 30;

function updateDaysSupplyButtons(activeDays) {
    document.querySelectorAll('#days-supply-toggle .ds-opt').forEach(b => {
        const on = activeDays != null && parseInt(b.dataset.days, 10) === activeDays;
        b.style.background  = on ? '#2e6fb5' : '#ffffff';
        b.style.color       = on ? '#ffffff' : '#41526a';
        b.style.borderColor = on ? '#2e6fb5' : '#d6dee7';
    });
}

function setDaysSupplyTier(days) {
    selectedDaysSupply = days;        // day supply only — quantity is untouched
    updateDaysSupplyButtons(days);
}

function injectDaysSupplyToggle() {
    try {
        if (document.getElementById('days-supply-toggle')) return;
        const q = document.getElementById('quantity');
        if (!q) return;

        const wrap = document.createElement('div');
        wrap.id = 'days-supply-toggle';
        wrap.style.cssText = 'display:flex;align-items:center;gap:8px;margin:10px 0 4px;flex-wrap:wrap;font-family:inherit;';
        wrap.innerHTML =
            '<span style="font-size:12px;font-weight:600;color:#5b6b7c;letter-spacing:.02em;">Day supply</span>' +
            '<button type="button" data-days="30" class="ds-opt">30-day</button>' +
            '<button type="button" data-days="90" class="ds-opt">90-day</button>';

        wrap.querySelectorAll('.ds-opt').forEach(b => {
            b.style.cssText = 'padding:6px 16px;border-radius:999px;border:1.5px solid #d6dee7;background:#fff;color:#41526a;font-size:13px;font-weight:600;cursor:pointer;transition:background .15s,color .15s,border-color .15s;';
            b.addEventListener('click', () => {
                setDaysSupplyTier(parseInt(b.dataset.days, 10));
                triggerSearch();
            });
        });

        (q.parentElement || q).insertAdjacentElement('afterend', wrap);
        updateDaysSupplyButtons(selectedDaysSupply); // default view: 30-day
    } catch (e) {
        console.error('days-supply toggle inject failed:', e);
    }
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectDaysSupplyToggle);
} else {
    injectDaysSupplyToggle();
}

// ── Typo-tolerant search: Soundex + Metaphone + Damerau edit distance ────────
// RxLogic's name search is a literal prefix match, so "lipator" returns nothing.
// On a miss we spell-correct the first word against the NLM RxNorm display-name
// list (13.6k terms, fetched once, lazily), retry the corrected word(s), and
// label the results "Did you mean". Same machinery as the AAPS pricing search.
function soundex(w){ w=(w||"").toLowerCase().replace(/[^a-z]/g,""); if(!w)return"";
  const code={b:1,f:1,p:1,v:1,c:2,g:2,j:2,k:2,q:2,s:2,x:2,z:2,d:3,t:3,l:4,m:5,n:5,r:6};
  let out=w[0].toUpperCase(),prev=code[w[0]]||0;
  for(let i=1;i<w.length&&out.length<4;i++){ const c=code[w[i]]||0;
    if(c&&c!==prev)out+=c; if(!"hw".includes(w[i]))prev=c; }
  return (out+"000").slice(0,4); }
function metaphone(w){
  w=(w||"").toLowerCase().replace(/[^a-z]/g,""); if(!w)return"";
  w=w.replace(/^(ae|gn|kn|pn|wr)/,m=>m[1]).replace(/^x/,"s").replace(/^wh/,"w");
  let out="",i=0; const v="aeiou";
  while(i<w.length&&out.length<6){
    const c=w[i],p=w[i-1]||"",n=w[i+1]||"",n2=w[i+2]||"";
    if(c===p&&c!=="c"){ i++; continue; }
    if(v.includes(c)){ if(i===0)out+=c; }
    else if(c==="b"){ if(!(i===w.length-1&&p==="m"))out+="b"; }
    else if(c==="c"){ if(n==="i"&&n2==="a")out+="x"; else if(n==="h"){out+="x";i++;} else if("iey".includes(n))out+="s"; else out+="k"; }
    else if(c==="d"){ if(n==="g"&&"iey".includes(n2)){out+="j";i++;} else out+="t"; }
    else if(c==="g"){ if(n==="h"&&!v.includes(n2)){i++;} else if(n==="n"){} else if("iey".includes(n))out+="j"; else out+="k"; }
    else if(c==="h"){ if(!(v.includes(p)&&!v.includes(n))&&!"csptg".includes(p))out+="h"; }
    else if(c==="k"){ if(p!=="c")out+="k"; }
    else if(c==="p"){ if(n==="h"){out+="f";i++;} else out+="p"; }
    else if(c==="q"){ out+="k"; }
    else if(c==="s"){ if(n==="h"){out+="x";i++;} else if(n==="i"&&(n2==="o"||n2==="a"))out+="x"; else out+="s"; }
    else if(c==="t"){ if(n==="h"){out+="0";i++;} else if(n==="i"&&(n2==="o"||n2==="a"))out+="x"; else out+="t"; }
    else if(c==="v"){ out+="f"; }
    else if(c==="w"){ if(v.includes(n))out+="w"; }
    else if(c==="x"){ out+="ks"; }
    else if(c==="y"){ if(v.includes(n))out+="y"; }
    else if(c==="z"){ out+="s"; }
    else out+=c;
    i++;
  }
  return out; }
function edist(a,b,max){
  if(Math.abs(a.length-b.length)>max)return max+1;
  const al=a.length,bl=b.length,d=[];
  for(let i=0;i<=al;i++){ d[i]=[i]; }
  for(let j=0;j<=bl;j++) d[0][j]=j;
  for(let i=1;i<=al;i++){ let rowMin=Infinity;
    for(let j=1;j<=bl;j++){
      const cost=a[i-1]===b[j-1]?0:1;
      let x=Math.min(d[i-1][j]+1,d[i][j-1]+1,d[i-1][j-1]+cost);
      if(i>1&&j>1&&a[i-1]===b[j-2]&&a[i-2]===b[j-1]) x=Math.min(x,d[i-2][j-2]+1);
      d[i][j]=x; rowMin=Math.min(rowMin,x); }
    if(rowMin>max)return max+1; }
  return d[al][bl]; }

let extTerms = null, extLoading = null, EXT_IDX = null;
const loadExtTerms = () => extLoading || (extLoading =
    fetch('https://rxnav.nlm.nih.gov/REST/Prescribe/displaynames.json')
        .then(r => r.json())
        .then(d => { extTerms = (d.displayTermsList && d.displayTermsList.term) || []; })
        .catch(() => { extTerms = []; }));
function extIdx() {
    if (!EXT_IDX) {
        const seen = new Set(); EXT_IDX = [];
        for (const t of (extTerms || [])) {
            const w = String(t).toLowerCase().split(/[\s,(]+/)[0].replace(/[^a-z0-9-]/g, '');
            if (w.length < 3 || seen.has(w)) continue;
            seen.add(w); EXT_IDX.push({ w, sx: soundex(w), mp: metaphone(w) });
        }
    }
    return EXT_IDX;
}
// Best spelling corrections for the first word of a query, strongest first.
// Requires a phonetic match AND a small edit distance (1 for short words, 2
// for longer), so "lipator" -> lipitor but random words don't get "corrected".
async function correctQuery(q) {
    const qw = String(q || '').toLowerCase().split(/\s+/)[0].replace(/[^a-z0-9-]/g, '');
    if (qw.length < 4) return [];
    if (!extTerms) await loadExtTerms();
    const qs = soundex(qw), qm = metaphone(qw), max = qw.length > 5 ? 2 : 1;
    const scored = [];
    for (const e of extIdx()) {
        if (e.w === qw) return [];                       // spelled right; RxLogic just has nothing
        const ph = (e.sx === qs ? 1 : 0) + (e.mp === qm ? 1 : 0);
        if (!ph || Math.abs(e.w.length - qw.length) > max) continue;
        const dd = edist(qw, e.w, max);
        if (dd > max) continue;
        scored.push({ w: e.w, s: ph * 10 - dd });
    }
    scored.sort((a, b) => b.s - a.s || a.w.localeCompare(b.w));
    return scored.slice(0, 3).map(x => x.w);
}
function didYouMeanHint(typed, shown, alts) {
    const hint = document.createElement('div');
    hint.className = 'drug-suggest-hint';
    hint.style.cssText = 'padding:8px 12px;font-size:12px;color:#5b6b7c;border-bottom:1px solid #e6ebf0;line-height:1.5;';
    const esc = (t) => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    let html = `Did you mean <b style="color:#2e6fb5">${esc(shown)}</b>? No matches for &ldquo;${esc(typed)}&rdquo; &mdash; showing results for ${esc(shown)}.`;
    if (alts.length) html += ' Or try: ' + alts.map(a => `<a href="#" data-alt="${esc(a)}" style="color:#2e6fb5;text-decoration:underline;margin-left:4px">${esc(a)}</a>`).join('');
    hint.innerHTML = html;
    hint.querySelectorAll('a[data-alt]').forEach(a => a.addEventListener('click', (e) => {
        e.preventDefault();
        inputField.value = a.dataset.alt;
        triggerInputFieldChange({ target: inputField });
    }));
    return hint;
}

const triggerInputFieldChange = async (event) => {
    const query = event.target.value.trim();
    if (query.length >= 3) {
        let drugs = await fetchDrugs(query);
        let corrected = null;
        if (!drugs.length) {
            // literal miss: try the spell-corrected word(s) before giving up.
            // The list fetch + retry takes a second or two, so say so instead
            // of leaving the dropdown blank.
            const wait = document.createElement('div');
            wait.className = 'drug-suggest-hint';
            wait.style.cssText = 'padding:8px 12px;font-size:12px;color:#5b6b7c;line-height:1.5;';
            wait.textContent = `No matches for “${query}” — checking similar spellings…`;
            suggestionsDiv.innerHTML = '';
            suggestionsDiv.appendChild(wait);
            const cands = await correctQuery(query);
            if (!cands.length && inputField.value.trim() === query) { suggestionsDiv.innerHTML = ''; return; }
            for (const cand of cands) {
                if (inputField.value.trim() !== query) return;   // user kept typing
                const hit = await fetchDrugs(cand);
                if (hit.length) { drugs = hit; corrected = { word: cand, alts: cands.filter(w => w !== cand) }; break; }
            }
        }
        if (inputField.value.trim() !== query) return;           // stale response
        suggestionsDiv.innerHTML = '';                            // also clears the waiting line
        drugData = drugs;
        if (corrected) suggestionsDiv.appendChild(didYouMeanHint(query, corrected.word, corrected.alts));
        const uniqueDrugNames = new Set();
        drugs.forEach((drug) => {
            if (!uniqueDrugNames.has(drug.MedDrugName)) {
                uniqueDrugNames.add(drug.MedDrugName);
                const option = document.createElement('div');
                option.className = 'drug-option';
                option.textContent = drug.MedDrugName;
                option.dataset.dosage = `${drug.MedStrength} ${drug.Uom}`;
                option.dataset.form   = drug.DosageForm;
                option.dataset.ndc    = drug.Ndc;
                option.addEventListener('click', () => {
                    inputField.value = drug.MedDrugName;
                    const dSet = new Set(), fSet = new Set();
                    drugs.filter(d => d.MedDrugName === drug.MedDrugName).forEach(d => {
                        dSet.add(`${d.MedStrength} ${d.Uom}`); fSet.add(d.DosageForm);
                    });
                    renderDropdown(dosageDropdown, [...dSet]);
                    renderDropdown(formDropdown,   [...fSet]);
                    const variants = drugs.filter(d => d.MedDrugName === drug.MedDrugName);
                    currentNDC = (pickBestVariant(variants) || drug).Ndc;
                    document.getElementById('quantity').value = pickBestPackSize(variants);
                    suggestionsDiv.innerHTML = '';
                    updateFieldLock();
                });
                suggestionsDiv.appendChild(option);
            }
        });
    } else {
        suggestionsDiv.innerHTML = '';
    }
};

const debouncedTriggerInputFieldChange = debounce(triggerInputFieldChange, 500);
inputField.addEventListener('input', (e) => {
    debouncedTriggerInputFieldChange(e);
    // Reset everything if the user clears the prescription
    if (!inputField.value.trim()) {
        drugData = [];
        currentNDC = '';
        dosageDropdown.innerHTML = '<option value=""></option>';
        formDropdown.innerHTML   = '<option value=""></option>';
        quantityField.value = '';
        suggestionsDiv.innerHTML = '';
        if (pharmacyListDiv) pharmacyListDiv.innerHTML = '';
        if (resultsDiv) resultsDiv.style.display = 'none';
        document.getElementById('generic-alt-banner')?.remove();
        const errorMessageElement = document.getElementById('errorMessage');
        if (errorMessageElement) errorMessageElement.textContent = '';
        updateFieldLock();
        updateAllFloatLabels();
    }
});

// Close suggestions when clicking outside
document.addEventListener('click', (e) => {
    if (!inputField.contains(e.target) && !suggestionsDiv.contains(e.target)) {
        suggestionsDiv.innerHTML = '';
    }
});

// ── Floating labels (works regardless of label/input order in HTML) ──
function updateFloatLabel(field) {
    const label = field.parentElement?.querySelector('label');
    if (!label) return;
    const hasValue = field.value && field.value.trim() !== '';
    const hasFocus = document.activeElement === field;
    if (hasValue || hasFocus) label.classList.add('label-float');
    else label.classList.remove('label-float');
}

function updateAllFloatLabels() {
    [inputField, dosageDropdown, formDropdown, document.getElementById('quantity')].forEach(f => {
        if (f) updateFloatLabel(f);
    });
}

// Wire up all form fields
[inputField, dosageDropdown, formDropdown, document.getElementById('quantity')].forEach(field => {
    if (!field) return;
    field.addEventListener('focus', () => updateFloatLabel(field));
    field.addEventListener('blur',  () => updateFloatLabel(field));
    field.addEventListener('input', () => updateFloatLabel(field));
    field.addEventListener('change',() => updateFloatLabel(field));
    // Remove placeholder entirely so it can't conflict with floating labels
    if (field.tagName === 'INPUT') {
        field.removeAttribute('placeholder');
        // Guard: if anything tries to re-add the placeholder attribute, strip it
        new MutationObserver(() => {
            if (field.hasAttribute('placeholder')) field.removeAttribute('placeholder');
        }).observe(field, { attributes: true, attributeFilter: ['placeholder'] });
    }

    // Intercept programmatic .value = ... so labels always stay in sync
    const proto = Object.getPrototypeOf(field);
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && descriptor.set) {
        Object.defineProperty(field, 'value', {
            get() { return descriptor.get.call(this); },
            set(v) { descriptor.set.call(this, v); updateFloatLabel(this); },
            configurable: true,
        });
    }

    updateFloatLabel(field);
});

function renderDropdown(dropdown, items, selectedValue = null) {
    dropdown.innerHTML = '';
    items.forEach(item => {
        const option = document.createElement('option');
        option.value = item; option.textContent = item;
        dropdown.appendChild(option);
    });
    if (selectedValue && items.includes(selectedValue)) dropdown.value = selectedValue;
    else if (items.length > 0) dropdown.value = items[0];
    updateFloatLabel(dropdown);
}

function initializeDropdowns() {
    const allForms = new Set(), allDosages = new Set();
    drugData.forEach(drug => {
        allForms.add(drug.DosageForm);
        allDosages.add(`${drug.MedStrength} ${drug.Uom}`);
    });
    renderDropdown(formDropdown,   [...allForms]);
    renderDropdown(dosageDropdown, [...allDosages]);
    const firstForm = [...allForms][0];
    formDropdown.value = firstForm;
    filterDosagesByForm(firstForm);
}

function filterDosagesByForm(selectedForm, updateDropDownOptions = true) {
    const availableDosages = new Set(), allDosages = new Set();
    drugData.forEach(drug => {
        allDosages.add(`${drug.MedStrength} ${drug.Uom}`);
        if (drug.DosageForm === selectedForm) availableDosages.add(`${drug.MedStrength} ${drug.Uom}`);
    });
    if (updateDropDownOptions) renderDropdown(dosageDropdown, [...allDosages], [...availableDosages][0]);
    if (availableDosages.size > 0) {
        if (!availableDosages.has(dosageDropdown.value)) dosageDropdown.value = [...availableDosages][0];
        triggerSearch();
    }
}

function filterFormsByDosage(selectedDosage, updateDropDownOptions = true) {
    const availableForms = new Set(), allForms = new Set();
    drugData.forEach(drug => {
        allForms.add(drug.DosageForm);
        if (`${drug.MedStrength} ${drug.Uom}` === selectedDosage) availableForms.add(drug.DosageForm);
    });
    if (updateDropDownOptions) renderDropdown(formDropdown, [...allForms], [...availableForms][0]);
    if (availableForms.size > 0) {
        if (!availableForms.has(formDropdown.value)) formDropdown.value = [...availableForms][0];
        triggerSearch();
    }
}

function triggerSearch() {
    const drugName       = inputField.value.trim();
    const selectedForm   = formDropdown.value;
    const selectedDosage = dosageDropdown.value;
    const quantity       = document.getElementById('quantity').value || 30;
    if (drugName && selectedForm && selectedDosage) {
        handleDrugSearch(drugName, selectedDosage, selectedForm, quantity);
    }
}

formDropdown.addEventListener('change',   () => filterDosagesByForm(formDropdown.value, false));
dosageDropdown.addEventListener('change', () => filterFormsByDosage(dosageDropdown.value, false));

initializeDropdowns();

const _rxSearchHandler = async () => {
    isRecentSearch = false;
    const drugName = inputField.value.trim();
    const dosage   = dosageDropdown.value;
    const form     = formDropdown.value;
    const quantity = document.getElementById('quantity').value || 30;
    if (!drugName || !quantity || !dosage || !form) {
        const em = document.getElementById('errorMessage');
        if (em) em.textContent = 'Please fill in all fields.';
        return;
    }
    await handleDrugSearch(drugName, dosage, form, quantity);
};
// Bind to whatever id the page gave its search button — templates vary
// (searchButton / search-button / searchButton1 / search-btn). Binding to a
// missing id used to throw here and halt the rest of main.js.
['searchButton', 'search-button', 'searchButton1', 'search-btn'].forEach(id => {
    const b = document.getElementById(id);
    if (b) b.addEventListener('click', _rxSearchHandler);
});

// --- Star animation ---
const starStoppers = new Map();

function animateStar(canvas) {
    const ctx = canvas.getContext('2d');
    const W = canvas.width, H = canvas.height;
    const cx = W / 2, cy = H / 2;
    const OR = 22, IR = 9;
    let frame = 0, rafId;
    function starPath(r, ir) {
        ctx.beginPath();
        for (let i = 0; i < 10; i++) {
            const angle = (i * Math.PI) / 5 - Math.PI / 2;
            const rad = i % 2 === 0 ? r : ir;
            i === 0 ? ctx.moveTo(cx + rad * Math.cos(angle), cy + rad * Math.sin(angle))
                    : ctx.lineTo(cx + rad * Math.cos(angle), cy + rad * Math.sin(angle));
        }
        ctx.closePath();
    }
    function draw() {
        ctx.clearRect(0, 0, W, H);
        const t = frame / 60;
        starPath(OR, IR);
        const grad = ctx.createRadialGradient(cx - 4, cy - 6, 2, cx, cy, OR);
        grad.addColorStop(0, '#fff9d0'); grad.addColorStop(0.3, '#f5d060');
        grad.addColorStop(0.7, '#c9a84c'); grad.addColorStop(1, '#8a6520');
        ctx.fillStyle = grad; ctx.fill();
        starPath(OR * 0.55, IR * 0.55);
        const innerGrad = ctx.createRadialGradient(cx, cy - 3, 0, cx, cy, OR * 0.55);
        innerGrad.addColorStop(0, 'rgba(255,255,220,0.9)');
        innerGrad.addColorStop(0.5, 'rgba(255,230,120,0.4)');
        innerGrad.addColorStop(1, 'rgba(255,200,60,0)');
        ctx.fillStyle = innerGrad; ctx.fill();
        starPath(OR, IR);
        ctx.strokeStyle = '#a07830'; ctx.lineWidth = 1.2; ctx.stroke();
        const glowAlpha = 0.3 + 0.25 * Math.sin(t * 2.2);
        const glowScale = 1 + 0.18 * Math.sin(t * 2.2);
        ctx.save();
        ctx.translate(cx, cy); ctx.scale(glowScale, glowScale); ctx.translate(-cx, -cy);
        starPath(OR + 4, IR + 2);
        const glowGrad = ctx.createRadialGradient(cx, cy, IR, cx, cy, OR + 8);
        glowGrad.addColorStop(0, `rgba(255,220,80,${glowAlpha})`);
        glowGrad.addColorStop(0.5, `rgba(201,168,76,${glowAlpha * 0.6})`);
        glowGrad.addColorStop(1, `rgba(180,140,60,0)`);
        ctx.fillStyle = glowGrad; ctx.fill(); ctx.restore();
        const spikeAlpha = 0.5 + 0.5 * Math.abs(Math.sin(t * 1.8));
        const spikeLen   = 12 + 6 * Math.abs(Math.sin(t * 1.8));
        ctx.save(); ctx.globalAlpha = spikeAlpha;
        [[0,spikeLen],[Math.PI/2,spikeLen*0.6],[Math.PI/4,spikeLen*0.4],[3*Math.PI/4,spikeLen*0.4]].forEach(([angle, len]) => {
            const g2 = ctx.createLinearGradient(cx+Math.cos(angle)*3, cy+Math.sin(angle)*3, cx+Math.cos(angle)*len, cy+Math.sin(angle)*len);
            g2.addColorStop(0, 'rgba(255,255,255,0.95)'); g2.addColorStop(0.4, 'rgba(255,240,180,0.5)'); g2.addColorStop(1, 'rgba(255,220,100,0)');
            ctx.beginPath();
            ctx.moveTo(cx+Math.cos(angle)*2, cy+Math.sin(angle)*2);
            ctx.lineTo(cx+Math.cos(angle)*len, cy+Math.sin(angle)*len);
            ctx.lineTo(cx+Math.cos(angle+Math.PI)*len, cy+Math.sin(angle+Math.PI)*len);
            ctx.closePath(); ctx.fillStyle = g2; ctx.fill();
        });
        ctx.restore();
        const sweepPos = (t * 0.4) % 1;
        const sweepX   = cx - OR + sweepPos * (OR * 2);
        ctx.save(); starPath(OR, IR); ctx.clip();
        const sweepGrad = ctx.createLinearGradient(sweepX - 14, cy - OR, sweepX + 14, cy + OR);
        sweepGrad.addColorStop(0, 'rgba(255,255,255,0)'); sweepGrad.addColorStop(0.3, 'rgba(255,255,255,0)');
        sweepGrad.addColorStop(0.48, `rgba(255,255,255,${0.6 * Math.sin(sweepPos * Math.PI)})`);
        sweepGrad.addColorStop(0.52, `rgba(255,255,255,${0.9 * Math.sin(sweepPos * Math.PI)})`);
        sweepGrad.addColorStop(0.6, 'rgba(255,255,255,0)'); sweepGrad.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = sweepGrad; ctx.fillRect(0, 0, W, H); ctx.restore();
        frame++; rafId = requestAnimationFrame(draw);
    }
    draw();
    return () => cancelAnimationFrame(rafId);
}

// ── GENERIC ALTERNATIVES ────────────────────────────────────────────────────

// Use RxNorm (NIH) to check if a drug name is a brand name and return its
// generic (INN) name. Returns null if the drug is already generic or unknown.
// Only proceeds if RxNorm confirms the term type is BN (Brand Name).
async function getGenericForBrand(drugName) {
    try {
        const r1 = await fetch(
            `https://rxnav.nlm.nih.gov/REST/rxcui.json?name=${encodeURIComponent(drugName)}&search=1`
        );
        if (!r1.ok) return null;
        const d1 = await r1.json();
        const rxcui = d1?.idGroup?.rxnormId?.[0];
        if (!rxcui) return null;

        // Only continue if RxNorm says this is a Brand Name (BN)
        const r2 = await fetch(
            `https://rxnav.nlm.nih.gov/REST/rxcui/${rxcui}/properties.json`
        );
        if (!r2.ok) return null;
        const d2 = await r2.json();
        if (d2?.properties?.tty !== 'BN') return null;

        const r3 = await fetch(
            `https://rxnav.nlm.nih.gov/REST/rxcui/${rxcui}/related.json?tty=IN`
        );
        if (!r3.ok) return null;
        const d3 = await r3.json();
        const inGroup = (d3?.relatedGroup?.conceptGroup || []).find(g => g.tty === 'IN');
        return inGroup?.conceptProperties?.[0]?.name?.toLowerCase() || null;
    } catch (e) {
        return null;
    }
}

async function showGenericAlternativesBanner(selectedDrug) {
    const existing = document.getElementById('generic-alt-banner');
    if (existing) existing.remove();

    // RxNorm confirms brand status and returns the generic name — returns null
    // for generics, salts, ingredients, etc. so the banner never fires falsely.
    const genericName = await getGenericForBrand(selectedDrug?.MedDrugName);
    if (!genericName) return;

    const genericDrugs = await fetchDrugs(genericName);
    if (!genericDrugs?.length) return;

    // Match on same strength AND form first, then fall back progressively
    const match =
        pickBestVariant(genericDrugs.filter(d => d.MedStrength === selectedDrug.MedStrength && d.DosageForm === selectedDrug.DosageForm)) ||
        pickBestVariant(genericDrugs.filter(d => d.MedStrength === selectedDrug.MedStrength)) ||
        pickBestVariant(genericDrugs.filter(d => d.DosageForm  === selectedDrug.DosageForm))  ||
        pickBestVariant(genericDrugs);
    const altName = match.MedDrugName;

    // Inject keyframe animation once
    if (!document.getElementById('generic-alt-style')) {
        const style = document.createElement('style');
        style.id = 'generic-alt-style';
        style.textContent = '@keyframes genericBannerFadeIn{from{opacity:0;transform:translateY(-8px)}to{opacity:1;transform:translateY(0)}}';
        document.head.appendChild(style);
    }

    const banner = document.createElement('div');
    banner.id = 'generic-alt-banner';
    banner.style.cssText = [
        'display:flex', 'align-items:flex-start', 'gap:12px',
        'background:#eaf6f0', 'border:1.5px solid #2a7a4f', 'border-radius:12px',
        'padding:14px 18px', 'margin-bottom:16px', 'font-family:inherit',
        'animation:genericBannerFadeIn 0.35s ease'
    ].join(';');
    banner.innerHTML = `
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#2a7a4f"
             stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
             style="flex-shrink:0;margin-top:2px">
          <circle cx="12" cy="12" r="10"/>
          <line x1="12" y1="8" x2="12" y2="12"/>
          <circle cx="12" cy="16" r="0.5" fill="#2a7a4f"/>
        </svg>
        <div style="flex:1;min-width:0;">
          <div style="font-size:14px;font-weight:600;color:#1a5c39;margin-bottom:6px;">
            Generic alternative available
          </div>
          <div style="font-size:13px;color:#2c5e45;line-height:1.45;margin-bottom:8px;">
            <strong>${altName}</strong> is a generic version of
            <strong>${selectedDrug.MedDrugName}</strong> and may cost significantly less.
          </div>
          <button id="generic-alt-btn" style="
            margin-top:10px;background:#2a7a4f;color:#fff;border:none;
            border-radius:8px;padding:7px 14px;font-size:13px;font-weight:600;
            cursor:pointer;font-family:inherit;transition:background 0.15s ease;
          " onmouseover="this.style.background='#225f3d'"
            onmouseout="this.style.background='#2a7a4f'">
            Search for ${altName}
          </button>
        </div>
        <button aria-label="Dismiss" style="
          background:none;border:none;cursor:pointer;padding:0 0 0 4px;
          color:#2a7a4f;font-size:16px;line-height:1;flex-shrink:0;opacity:0.55;
        " onclick="document.getElementById('generic-alt-banner').remove()">&#x2715;</button>
    `;

    (pharmacyListDiv || document.getElementById('rx-results') || document.body).insertAdjacentElement('beforebegin', banner);

    document.getElementById('generic-alt-btn').addEventListener('click', () => {
        banner.remove();
        suggestionsDiv.innerHTML = '';

        // Populate shared state with the already-fetched generic drug data
        inputField.value = match.MedDrugName;
        drugData = genericDrugs;
        currentNDC = match.Ndc;

        // Build dosage and form dropdowns from all variants of this generic
        const dSet = new Set(), fSet = new Set();
        genericDrugs
            .filter(d => d.MedDrugName === match.MedDrugName)
            .forEach(d => { dSet.add(`${d.MedStrength} ${d.Uom}`); fSet.add(d.DosageForm); });
        renderDropdown(dosageDropdown, [...dSet]);
        renderDropdown(formDropdown,   [...fSet]);

        const genVariants = genericDrugs.filter(d => d.MedDrugName === match.MedDrugName);
        const packSize = pickBestPackSize(genVariants);
        document.getElementById('quantity').value = packSize;
        updateFieldLock();

        // Run the search immediately — no need to go through the suggestion step
        handleDrugSearch(match.MedDrugName, `${match.MedStrength} ${match.Uom}`, match.DosageForm, packSize);
    });
}

// ── Chain collapse ───────────────────────────────────────────────────────────
// Map a pharmacy name to a chain so multiple locations of the same chain can be
// shown once (its cheapest location), keeping the 9 result slots varied.
// Known chains are matched by name; everything else is treated as an independent
// (keyed by its own name minus the store number, so distinct shops stay separate).
const PHARMACY_CHAINS = [
    ['Walgreens',     /\bwalgreens\b/],
    ['CVS',           /\bcvs\b/],
    ['Walmart',       /\bwal[\s-]?mart\b/],
    ['Safeway',       /\bsafeway\b/],
    ['Albertsons',    /\balbertsons\b/],
    ['Osco',          /\bosco\b/],
    ["Fry's",         /\bfry'?s\b/],
    ['Kroger',        /\bkroger\b/],
    ["Basha's",       /\bbasha'?s\b/],
    ['Costco',        /\bcostco\b/],
    ["Sam's Club",    /\bsam'?s\b/],
    ['Rite Aid',      /\brite[\s-]?aid\b/],
    ['Target',        /\btarget\b/],
    ['Publix',        /\bpublix\b/],
    ['H-E-B',         /\bh[\s-]?e[\s-]?b\b/],
    ['Meijer',        /\bmeijer\b/],
    ['Vons',          /\bvons\b/],
    ['Hy-Vee',        /\bhy[\s-]?vee\b/],
    ['Wegmans',       /\bwegmans\b/],
    ['Giant Eagle',   /\bgiant eagle\b/],
    ['Harris Teeter', /\bharris teeter\b/],
    ['Fred Meyer',    /\bfred meyer\b/],
    ["Smith's",       /\bsmith'?s\b/],
    ['Kaiser',        /\bkaiser\b/],
];

function chainKeyFromName(name) {
    const n = String(name || '').toLowerCase();
    for (const [, re] of PHARMACY_CHAINS) if (re.test(n)) return re.source;
    // Independent: dedupe key is the name minus a trailing store number.
    return n.replace(/#?\s*\d[\d-]*\s*$/, '').replace(/[^a-z0-9]+/g, ' ').trim() || n;
}

// Collapse rows to one per chain — the cheapest location — and tag each kept
// row with how many locations of that chain were found nearby.
function collapseByChain(rows) {
    const groups = new Map();
    for (const r of rows) {
        const key = chainKeyFromName(r.Pharmacy?.Name);
        const g = groups.get(key);
        if (!g) { groups.set(key, { best: r, count: 1 }); continue; }
        g.count += 1;
        if (r.PatientPay < g.best.PatientPay) g.best = r;
    }
    return [...groups.values()].map(g => ({ ...g.best, _chainCount: g.count }));
}

// Write text into an element IF the page has it. Templates vary per partner —
// the /p/uwhc page has no selected-* card, and an unguarded write there threw
// mid-search, killing the results render AND the tracking POST.
function setText(id, v) { const el = document.getElementById(id); if (el) el.textContent = v; }

async function handleDrugSearch(drugName, dosage, form, quantity = 30) {
    // decimal quantities are real for injectables (2 mL = one 4-pen box);
    // parseInt turned 0.5 into 0 and then into 30
    quantity = parseFloat(document.getElementById('quantity').value) || 30;

    let selectedDrug = pickBestVariant(drugData.filter(drug =>
        drug.MedDrugName === drugName &&
        `${drug.MedStrength} ${drug.Uom}` === dosage &&
        drug.DosageForm === form
    ));

    if (!selectedDrug && recentSearches) {
        const hit = recentSearches.find(drug =>
            drug.details.overallData.MedDrugName === drugName &&
            `${drug.details.overallData.MedStrength} ${drug.details.overallData.Uom}` === dosage &&
            drug.details.overallData.DosageForm === form
        );
        if (hit) selectedDrug = hit.details.overallData;
    }

    const errorMessageElement = document.getElementById('errorMessage');
    if (!selectedDrug) {
        if (errorMessageElement) errorMessageElement.textContent = 'Drug not found.';
        return;
    }

    storeAndDisplayRecent5Search(drugName, {
        dosages: [selectedDrug.MedStrength + ' ' + selectedDrug.Uom],
        forms: [selectedDrug.DosageForm],
        quantity, overallData: selectedDrug
    });

    showLoader();
    if (pharmacyListDiv) pharmacyListDiv.innerHTML = '';

    // TPD001 is the general network that carries the broad pharmacy list, so it
    // is ALWAYS queried — it populates the "other options". Whenever a partner
    // group is configured (group OR pharmacy pages), it is queried too: its
    // Tier-1 rows are the partner's OWN pharmacies, and THAT — never TPD001 — is
    // what feeds the pin/featured slot. RRH@Rochester returns the 4 Rochester
    // pharmacies as Tier-1; RRH@Lufkin returns 0 (so no pin there).
    const GENERAL_GROUP   = 'TPD001';
    const configuredGroup = getGroupNum();
    const usePartnerGroup = configuredGroup && configuredGroup.toUpperCase() !== GENERAL_GROUP;

    const basePayload = {
        memberNumber: '01',
        ndc:          selectedDrug.Ndc,
        quantity,
        daysSupply:   selectedDaysSupply,
        zip:          userZip,
        radius:       userRadius,
    };

    const requests = [ fetchPharmacies({ ...basePayload, groupNum: GENERAL_GROUP, maxRecords: 3000 }) ];
    if (usePartnerGroup) requests.push(
        fetchPharmacies({ ...basePayload, groupNum: configuredGroup, maxRecords: 800 })
    );
    const [pharmacies, partnerRaw = null] = await Promise.all(requests);

    { const _ld = document.getElementById('loader'); if (_ld) _ld.style.display = 'none'; }
    if (resultsDiv) resultsDiv.style.display = pharmacies.length > 0 ? 'block' : 'none';

    if (pharmacies.length === 0) {
        if (errorMessageElement) errorMessageElement.textContent = 'No pharmacies found.';
        if (pharmacyListDiv) pharmacyListDiv.innerHTML = '';
        return;
    }

    if (errorMessageElement) errorMessageElement.textContent = '';
    hideLoader();

    function removeOutliersUsingSD(data, multiplier = 2) {
        const prices = data.map(p => parseFloat(p.Pricing?.PatientPay)).filter(p => !isNaN(p));
        if (prices.length < 2) return data;
        const mean = prices.reduce((a, b) => a + b, 0) / prices.length;
        const sd   = Math.sqrt(prices.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / prices.length);
        return data.filter(p => { const v = parseFloat(p.Pricing?.PatientPay); return v >= mean - multiplier * sd && v <= mean + multiplier * sd; });
    }

    // Strip the junk RxLogic returns before anything reaches the UI:
    //  • "no price" sentinels (U&C / PASS THROUGH) encoded as 999999.99
    //  • non-retail providers (urgent care, podiatry, hospitals, infusion…)
    //    returned under Tier "9999" and flat-priced by blanket cash rules
    //  • the SAME pharmacy returned more than once — keep one row per NPI
    //    (lowest tier wins, then lowest price) so a cheap blanket row can't
    //    mask a pharmacy's real retail price
    function cleanPharmacyRows(rows) {
        const NO_PRICE = 100000; // >= this is a 999999.99-style "no price" sentinel
        const byKey = new Map();
        for (const r of rows || []) {
            const pay  = parseFloat(r?.Pricing?.PatientPay);
            const tier = String(r?.Pharmacy?.Tier ?? '').trim();
            if (!Number.isFinite(pay) || pay <= 0 || pay >= NO_PRICE) continue;
            if (tier === '9999' || tier === '')                       continue;
            if (!r?.Pharmacy?.Name)                                    continue;
            if (ALL_CHAINS_HIDE && String(r?.Pricing?.CostCalculatorRuleName || '').toUpperCase() === 'ALLCHAINS CASH') continue;
            const key = String(r.Pharmacy.Npi || '').trim() ||
                        `${r.Pharmacy.Name}|${r.Pharmacy.Address1 || ''}`;
            const row  = { ...r, PatientPay: pay };
            const prev = byKey.get(key);
            if (!prev) { byKey.set(key, row); continue; }
            const tNew = Number(tier) || 9999;
            const tOld = Number(prev.Pharmacy?.Tier) || 9999;
            const keep = tNew < tOld ? row
                       : tNew > tOld ? prev
                       : (pay < prev.PatientPay ? row : prev);
            byKey.set(key, keep);
        }
        return [...byKey.values()];
    }

    const validPharmacies = collapseByChain(cleanPharmacyRows(pharmacies));

    if (validPharmacies.length === 0) {
        if (errorMessageElement) errorMessageElement.textContent = 'No pharmacies found with valid pricing.';
        if (pharmacyListDiv) pharmacyListDiv.innerHTML = ''; return;
    }

    const filteredPharmacies = removeOutliersUsingSD(validPharmacies, 1.5);
    filteredPharmacies.sort((a, b) => a.PatientPay - b.PatientPay);

    if (filteredPharmacies.length === 0) {
        if (errorMessageElement) errorMessageElement.textContent = 'No pharmacies found after filtering outliers.';
        if (pharmacyListDiv) pharmacyListDiv.innerHTML = ''; return;
    }

    // Partner-group pool — cleaned & sorted; these are the partner's own
    // pharmacies at their contracted price. Do NOT run the SD outlier filter
    // here: the partner's negotiated price is often the LOWEST in the area
    // (e.g. Rochester Tier-1 at $1052.56 vs a ~$1075 field), so the filter would
    // discard them as "low outliers" — which is exactly what left the pin empty.
    // cleanPharmacyRows already drops the absurd/no-price rows.
    let partnerPharmacies = null;
    if (partnerRaw && partnerRaw.length) {
        partnerPharmacies = collapseByChain(cleanPharmacyRows(partnerRaw))
            .sort((a, b) => a.PatientPay - b.PatientPay);
    }

    // Feature the cheapest Tier-1 pharmacy per pricing group, ONE slot per group,
    // up to 3. The pool is the PARTNER group when one is configured — its Tier-1
    // rows are the partner's own pharmacies. Never fall back to TPD001 for the
    // pin: if the partner group returns nothing (e.g. RRH searched from Lufkin),
    // the partner has no pharmacy in range, so there is NO pin — we must not
    // surface a random cheap store (Brookshire). Only pages with no partner
    // group at all feature from the general TPD001 list.
    //
    // One opt-in exception: a page that sets window.FEATURED_FALLBACK (see
    // featuredFallbackToGeneral) belongs to a group with no pharmacies of its
    // own. If its group returns no Tier-1 row, feature from the general list
    // the same way a no-group page does. If the group ever returns Tier-1 rows
    // of its own, those win and the fallback is not used.
    let featuredPharmacies = [];
    let multipleGroupsPresent = false;

    const partnerPool      = partnerPharmacies || [];
    const partnerHasTier1  = partnerPool.some(p => p.Pharmacy?.Tier === '1');
    const useGeneralPool   = !usePartnerGroup || (!partnerHasTier1 && featuredFallbackToGeneral());
    const featuredPool     = useGeneralPool ? filteredPharmacies : partnerPool;

    const tier1        = featuredPool.filter(p => p.Pharmacy?.Tier === '1');
    const uniqueGroups = new Set(tier1.map(p => p.Pricing?.CostCalculatorRuleName || 'UNKNOWN'));
    multipleGroupsPresent = uniqueGroups.size > 1;
    const seenGroups   = new Set();
    for (const pharmacy of featuredPool) {
        if (pharmacy.Pharmacy?.Tier === '1') {
            const group = pharmacy.Pricing?.CostCalculatorRuleName || 'UNKNOWN';
            if (multipleGroupsPresent) {
                if (!seenGroups.has(group)) { seenGroups.add(group); featuredPharmacies.push(pharmacy); }
            } else {
                featuredPharmacies.push(pharmacy);
            }
        }
        if (featuredPharmacies.length === 3) break;
    }

    const featuredNpiSet    = new Set(featuredPharmacies.map(p => p.Pharmacy?.Npi));
    const regularPharmacies = filteredPharmacies.filter(p => !featuredNpiSet.has(p.Pharmacy?.Npi));
    const displayPharmacies = [...featuredPharmacies, ...regularPharmacies.slice(0, 9 - featuredPharmacies.length)];

    const resolvedDrugName = selectedDrug?.MedDrugName || 'Unknown Drug';
    const resolvedDosage   = selectedDrug?.MedStrength ? `${selectedDrug.MedStrength} ${selectedDrug.Uom}` : 'Unknown Dosage';
    const resolvedForm     = selectedDrug?.DosageForm  || 'Unknown Form';

    setText('selected-drug-name', resolvedDrugName);
    setText('selected-dosage',    resolvedDosage);
    setText('selected-quantity',  quantity);
    setText('selected-form',      resolvedForm);

    const firstPharmacy           = displayPharmacies[0];
    const firstPharmacyName       = firstPharmacy ? toTitleCaseWithSpecialRule(trimLastWordIfEndsWithNumber(firstPharmacy.Pharmacy?.Name || '')) : null;
    const firstPharmacyNpi        = firstPharmacy?.Pharmacy?.Npi || null;
    const firstPharmacyIsFeatured = featuredPharmacies.length > 0 && firstPharmacy === featuredPharmacies[0];

    trackSearch({
        event_type:             'search',
        session_id:             SESSION_ID,
        source_url:             SOURCE_URL,
        source_domain:          SOURCE_DOMAIN,
        source_path:            SOURCE_PATH,
        device_type:            DEVICE_TYPE,
        browser:                BROWSER,
        zip:                    userZip,
        city:                   userCity,
        state:                  userState,
        ip_zip:                 ipDetectedZip,
        ip_city:                ipDetectedCity,
        ip_state:               ipDetectedState,
        ip_source:              ipDetectedSource,
        drug_name:              resolvedDrugName,
        dosage:                 resolvedDosage,
        form:                   resolvedForm,
        quantity,
        ndc:                    selectedDrug?.Ndc  || null,
        gpi:                    selectedDrug?.Gpi  || null,
        npi:                    filteredPharmacies[0]?.Pharmacy?.Npi || null,
        result_count:           displayPharmacies.length,
        featured_count:         featuredPharmacies.length,
        has_featured:           featuredPharmacies.length > 0,
        top_price:              filteredPharmacies[0]?.PatientPay || null,
        group_conflict:         multipleGroupsPresent,
        printed:                false,
        abandoned:              false,
        recent_search:          isRecentSearch,
        session_start:          SESSION_START.toISOString(),
        search_timestamp:       new Date().toISOString(),
        selected_pharmacy_name: firstPharmacyName,
        selected_pharmacy_npi:  firstPharmacyNpi,
        selected_is_featured:   firstPharmacyIsFeatured,
        selected_card_position: 0,
        result_pharmacies:      JSON.stringify(
            displayPharmacies.filter(p => p.Pharmacy?.Name).map((p, i) => ({
                position:    i,
                npi:         p.Pharmacy?.Npi  || null,
                name:        p.Pharmacy?.Name || null,
                is_featured: i < featuredPharmacies.length,
                price:       p.PatientPay     || null
            }))
        )
    });

    isRecentSearch = false;

    // Pharmacy-branded pages (Brookshire, Rochester, /p/) use a two-container
    // layout: a pinned box (#pharmacyList) for the partner's own pharmacy and a
    // toggled "other pharmacies" list (#filtered-pharmacy-list). Render into
    // both when that layout is present; otherwise fall back to the single
    // combined list (group pages).
    const _othersBox   = document.getElementById('filtered-pharmacy-list');
    const _pharmToggle = document.getElementById('pharmacy-toggle');
    const _rxHost      = document.getElementById('rx-results');
    if (PAGE_TYPE === 'pharmacy' && (_rxHost || (_othersBox && _pharmToggle))) {
        renderPharmacyPinnedLayout(featuredPharmacies, regularPharmacies, _othersBox, _pharmToggle,
            { drugName: resolvedDrugName, dosage: resolvedDosage, form: resolvedForm, quantity, ndc: selectedDrug?.Ndc || null });
    } else if (pharmacyListDiv) {
    pharmacyListDiv.innerHTML = displayPharmacies
        .filter(p => p.Pricing?.PatientPay && p.Pharmacy?.Name)
        .map((pharmacy, index) => {
            const isFeatured     = index < featuredPharmacies.length;
            const formattedPrice = formatNumberWithCommas(pharmacy.Pricing.PatientPay);
            const formattedName  = toTitleCaseWithSpecialRule(trimLastWordIfEndsWithNumber(pharmacy.Pharmacy.Name));
            const formattedAddr1 = toTitleCaseWithSpecialRule(trimLastWordIfEndsWithNumber(pharmacy.Pharmacy.Address1));
            const formattedAddr2 = toTitleCaseWithSpecialRule(trimLastWordIfEndsWithNumber(pharmacy.Pharmacy.Address2));
            const locationsPill  = (pharmacy._chainCount > 1)
                ? `<div class="chain-pill" style="display:inline-flex;align-items:center;gap:5px;margin-top:9px;padding:3px 10px;border-radius:999px;background:#eef3f8;color:#51677d;font-size:11px;font-weight:600;line-height:1.45;white-space:nowrap;">
                     <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;"><path d="M21 10c0 7-9 12-9 12s-9-5-9-12a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="2.5"/></svg>
                     Lowest of ${pharmacy._chainCount} nearby
                   </div>`
                : '';
            return `
                <div class="pharmacy-card${isFeatured ? ' featured-pharmacy' : ''}"
                     data-npi="${pharmacy.Pharmacy.Npi}"
                     data-pharmacy-name="${formattedName}"
                     data-price="${formattedPrice}"
                     data-drug-name="${resolvedDrugName}"
                     data-dosage="${resolvedDosage}"
                     data-quantity="${quantity || 'Unknown Quantity'}"
                     data-form="${resolvedForm}"
                     data-index="${index}">
                  ${isFeatured ? `
                    <div class="holo-sheen"></div>
                    <div class="featured-badge"><span class="shimmer-bar"></span>Featured</div>
                    <canvas class="star-canvas" width="56" height="56"></canvas>
                  ` : ''}
                  <div class="dot"></div>
                  <h1 class="price">$${formattedPrice}</h1>
                  <h4>${formattedName}</h4>
                  <p>${formattedAddr1} ${formattedAddr2}</p>
                  <p>
                    ${pharmacy.Pharmacy.City ? pharmacy.Pharmacy.City.toLowerCase().replace(/\b\w/g, c => c.toUpperCase()) : 'Unknown City'},
                    ${pharmacy.Pharmacy.State || 'Unknown State'}
                    ${pharmacy.Pharmacy.Zip ? pharmacy.Pharmacy.Zip.substring(0, 5) : ''}
                  </p>
                  ${locationsPill}
                </div>`;
        }).join('');
    }

    initializePharmacyCardListeners();
    showGenericAlternativesBanner(selectedDrug);
}

// Render the branded pharmacy layout: the partner's pinned pharmacy in the
// #pharmacyList box (with a "Patient Saves $X" callout vs the cheapest other),
// the remaining pharmacies in #filtered-pharmacy-list, and wire the toggle.
// Structure matches the pages' existing CSS (.pharmacy-card / .pharmacy-card1).
function renderPharmacyPinnedLayout(featured, others, othersBox, toggle, meta) {
    // THE clean contract: the page provides ONE empty <div id="rx-results">
    // and the engine renders the entire results block inside it — both
    // columns, toggle, others — fully self-styled. No template boxes, no
    // fixed-height traps, nothing else to wire in Webflow.
    updateSuggestPrice(featured, others, meta);
    const rxHost = document.getElementById('rx-results');
    if (rxHost) { renderRxResults(rxHost, featured, others, meta); return; }
    // The pinned card lives in #pinnedPharmacyList on /s/ pages and #pharmacyList
    // on /p/ pages — target whichever exists, preferring the dedicated pinned box.
    const pinnedBox = document.getElementById('pinnedPharmacyList') || document.getElementById('pharmacyList');
    if (pinnedBox) {
        if (featured.length) {
            const pinnedPrice = parseFloat(featured[0].Pricing?.PatientPay);
            const lowestOther = others.length ? parseFloat(others[0].Pricing?.PatientPay) : null;
            let compareMsg = '';
            if (lowestOther != null && Number.isFinite(pinnedPrice)) {
                const diff = lowestOther - pinnedPrice;
                if (pinnedPrice <= lowestOther && diff > 0) compareMsg = `🔥 Patient Saves $${formatNumberWithCommas(diff)} 🔥`;
            }
            // ONE card only: a partner's contract price is identical across
            // their locations, so extra pins are pure noise. The full featured
            // list still feeds tracking (featured_count) untouched.
            // Two pin styles, chosen by the container the page provides:
            //  • /s/ pages have #pinnedPharmacyList — a full-size framed card
            //    area → render the complete card (price, name, address, savings)
            //  • /p/ pages only have #pharmacyList — a fixed ~150px box → a full
            //    card (measured 849px live) overflows and floats over the page,
            //    so render the price alone there
            const compactPin = !document.getElementById('pinnedPharmacyList');
            if (compactPin) {
            pinnedBox.innerHTML = featured.slice(0, 1).map((best, i) => {
                const name  = toTitleCaseWithSpecialRule(trimLastWordIfEndsWithNumber(best.Pharmacy?.Name || ''));
                const price = formatNumberWithCommas(best.Pricing?.PatientPay);
                return `
                    <div class="pharmacy-card" data-npi="${best.Pharmacy?.Npi || ''}"
                         data-pharmacy-name="${name}" data-price="${price}"
                         data-drug-name="${meta.drugName}" data-dosage="${meta.dosage}"
                         data-quantity="${meta.quantity}" data-form="${meta.form}" data-index="${i}"
                         style="padding:0">
                      <h1 class="price" style="margin:0">$${price}</h1>
                    </div>`;
            }).join('');
            } else {
            pinnedBox.innerHTML = featured.slice(0, 1).map((best, i) => {
                const name  = toTitleCaseWithSpecialRule(trimLastWordIfEndsWithNumber(best.Pharmacy?.Name || ''));
                const price = formatNumberWithCommas(best.Pricing?.PatientPay);
                const addr1 = toTitleCaseWithSpecialRule(trimLastWordIfEndsWithNumber(best.Pharmacy?.Address1 || ''));
                const addr2 = toTitleCaseWithSpecialRule(trimLastWordIfEndsWithNumber(best.Pharmacy?.Address2 || ''));
                const city  = toTitleCaseWithSpecialRule(best.Pharmacy?.City || '');
                const state = best.Pharmacy?.State || '';
                const zip   = (best.Pharmacy?.Zip || '').substring(0, 5);
                return `
                    <div class="pharmacy-card" data-npi="${best.Pharmacy?.Npi || ''}"
                         data-pharmacy-name="${name}" data-price="${price}"
                         data-drug-name="${meta.drugName}" data-dosage="${meta.dosage}"
                         data-quantity="${meta.quantity}" data-form="${meta.form}" data-index="${i}">
                      <h1 class="price">$${price}</h1>
                      <h4>${name}</h4>
                      <p>${addr1} ${addr2}</p>
                      <p>${city}, ${state} ${zip}</p>
                      ${i === 0 && compareMsg ? `<p class="comparative-pricing">${compareMsg}</p>` : ''}
                    </div>`;
            }).join('');
            }
        } else {
            pinnedBox.innerHTML = `<div class="pharmacy-card"><p>No pharmacies found in your area.</p></div>`;
        }
    }

    if (!othersBox || !toggle) return;
    othersBox.innerHTML = others.slice(0, 9).map(p => {
        const name  = toTitleCaseWithSpecialRule(trimLastWordIfEndsWithNumber(p.Pharmacy?.Name || 'Unknown'));
        const addr1 = toTitleCaseWithSpecialRule(trimLastWordIfEndsWithNumber(p.Pharmacy?.Address1 || ''));
        const addr2 = toTitleCaseWithSpecialRule(trimLastWordIfEndsWithNumber(p.Pharmacy?.Address2 || ''));
        const city  = toTitleCaseWithSpecialRule(p.Pharmacy?.City || '');
        const state = p.Pharmacy?.State || '';
        const zip   = (p.Pharmacy?.Zip || '').substring(0, 5);
        const price = formatNumberWithCommas(p.Pricing?.PatientPay);
        return `
            <div class="pharmacy-card1">
              <div class="pharmacy-details"><h4>${name}</h4><p>${addr1} ${addr2}</p><p>${city}, ${state} ${zip}</p></div>
              <div class="pharmacy-price"><h1 class="price">$${price}</h1></div>
            </div>`;
    }).join('');

    const autoShow = !featured.length && others.length > 0;
    toggle.checked = autoShow;
    othersBox.style.display = autoShow ? 'block' : 'none';
    toggle.onchange = () => { othersBox.style.display = toggle.checked ? 'block' : 'none'; };
}

// Renders the complete pharmacy-page results block into #rx-results:
//   [ {Partner} Price:        ]  [ How to Process Claim:      ]
//   [  $price / name / saves  ]  [  BIN / PCN / Group ID      ]
//   Show Other Pharmacies (toggle) -> rows
// Everything inline-styled; accent text uses currentColor, so setting the
// div's text color in Webflow (e.g. via the partner's dynamic color) themes it.
const rxEsc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
function renderRxResults(host, featured, others, meta) {
    host.style.cssText += ';height:auto;min-height:0;max-height:none;width:100%;display:block;overflow:visible';
    const partner  = String((typeof window !== 'undefined' && window.PARTNER_NAME) || '').trim();
    const groupNum = getGroupNum();
    const box = 'box-sizing:border-box;display:block;padding:16px 22px;background:#f0f6fb;border:1px solid #b9d2ea;border-radius:6px;text-align:center';
    const best = featured[0] || null;
    let pinInner;
    if (best) {
        const price = formatNumberWithCommas(best.Pricing?.PatientPay);
        const name  = toTitleCaseWithSpecialRule(trimLastWordIfEndsWithNumber(best.Pharmacy?.Name || ''));
        const city  = toTitleCaseWithSpecialRule(best.Pharmacy?.City || '');
        const st    = best.Pharmacy?.State || '';
        const pinnedPrice = parseFloat(best.Pricing?.PatientPay);
        const lowestOther = others.length ? parseFloat(others[0].Pricing?.PatientPay) : null;
        const diff = (lowestOther != null && Number.isFinite(pinnedPrice)) ? lowestOther - pinnedPrice : 0;
        pinInner = `
            <div class="pharmacy-card" data-npi="${best.Pharmacy?.Npi || ''}"
                 data-pharmacy-name="${name}" data-price="${price}"
                 data-drug-name="${meta.drugName}" data-dosage="${meta.dosage}"
                 data-quantity="${meta.quantity}" data-form="${meta.form}" data-index="0">
              <h1 class="price">$${price}</h1>
              <h4>${name}</h4>
              ${city ? `<p>${city}${st ? ', ' + st : ''}</p>` : ''}
              ${diff > 0 ? `<p class="comparative-pricing">&#128293; Patient Saves $${formatNumberWithCommas(diff)} &#128293;</p>` : ''}
            </div>`;
    } else {
        pinInner = `<div style="font-size:14px;opacity:.7">No pharmacies found in your area.</div>`;
    }
    const rows = others.slice(0, 9).map((p) => {
        const nm = toTitleCaseWithSpecialRule(trimLastWordIfEndsWithNumber(p.Pharmacy?.Name || 'Unknown'));
        const a1 = toTitleCaseWithSpecialRule(trimLastWordIfEndsWithNumber(p.Pharmacy?.Address1 || ''));
        const ct = toTitleCaseWithSpecialRule(p.Pharmacy?.City || '');
        const st2 = p.Pharmacy?.State || '';
        const pr = formatNumberWithCommas(p.Pricing?.PatientPay);
        return `
          <div class="pharmacy-card1">
            <div class="pharmacy-details">
              <h4>${nm}</h4>
              <p>${a1}</p>
              <p>${ct}${st2 ? ', ' + st2 : ''}</p>
            </div>
            <div class="pharmacy-price"><h1 class="price">$${pr}</h1></div>
          </div>`;
    }).join('');
    const hasPin = !!best;
    host.innerHTML = `
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(290px,1fr));gap:28px;align-items:start">
        <div>
          <h3 style="margin:0 0 10px">${rxEsc(partner ? partner + ' Price:' : 'Pharmacy Price:')}</h3>
          <div style="${box}">${pinInner}</div>
        </div>
        <div>
          <h3 style="margin:0 0 10px">How to Process Claim:</h3>
          <div style="${box};font-weight:700;color:currentColor;line-height:1.8;font-size:16px">
            <div>BIN: 018877</div>
            <div>PCN: AHC001</div>
            <div>Group ID: ${rxEsc(groupNum)}</div>
          </div>
        </div>
      </div>
      ${others.length ? `
      <div style="margin-top:22px">
        <div style="display:flex;align-items:center;gap:12px">
          <label class="switch">
            <input type="checkbox" id="rx-others-toggle"${hasPin ? '' : ' checked'}>
            <span class="slider round"></span>
          </label>
          <span style="font-weight:600">Show Other Pharmacies</span>
        </div>
        <div id="rx-others" style="display:${hasPin ? 'none' : 'block'};margin-top:12px">${rows}</div>
      </div>` : ''}`;
    const tgl = document.getElementById('rx-others-toggle');
    if (tgl) tgl.onchange = () => { const o = document.getElementById('rx-others'); if (o) o.style.display = tgl.checked ? 'block' : 'none'; };
    // legacy leftovers: hide them AND their fixed-height wrappers — an emptied
    // 300px box is still 300px of dead space under the new block
    for (const id of ['pharmacyList', 'pinnedPharmacyList', 'filtered-pharmacy-list', 'pharmacy-toggle']) {
        const el = document.getElementById(id);
        if (el && !host.contains(el)) {
            el.innerHTML = '';
            el.style.display = 'none';
            const lbl = el.closest('label');
            if (lbl && !lbl.contains(host)) {
                lbl.style.display = 'none';
                if (lbl.nextElementSibling && lbl.nextElementSibling.tagName === 'SPAN') lbl.nextElementSibling.style.display = 'none';
            }
            const w = el.closest('.featured-pharmacy-results, .pharmacy_wrapper-member-copy, .pinned_pharmacy_wrapper-member');
            if (w && !w.contains(host)) w.style.display = 'none';
        }
    }
}

/* ---- Suggest a Price Decrease (ported from the original DOM-Code) ----
   The page supplies the modal HTML (#suggest-price-btn, #price-decrease-*,
   #pd-*) and window.FORMSPREE_URL; the engine shows the button when a
   competitor beat the pinned price, fills the modal, validates, submits to
   Formspree and plays the success overlay. */
const rxFormspree = () => String((typeof window !== 'undefined' && window.FORMSPREE_URL) || '').trim();

function updateSuggestPrice(featured, others, meta) {
    const btn = document.getElementById('suggest-price-btn');
    if (!btn) return;
    const pinnedPrice = featured.length ? parseFloat(featured[0].Pricing?.PatientPay) : null;
    const lowestOther = others.length ? parseFloat(others[0].Pricing?.PatientPay) : null;
    const competitorIsCheaper = pinnedPrice != null && lowestOther != null && lowestOther < pinnedPrice;
    if (rxFormspree() && competitorIsCheaper) {
        btn.style.display = 'inline-block';
        btn._priceDecreaseContext = {
            drugName:           meta.drugName,
            ndc:                meta.ndc || '',
            pinnedPrice,
            pinnedPharmacyName: toTitleCaseWithSpecialRule(trimLastWordIfEndsWithNumber(featured[0].Pharmacy?.Name || '')),
            competitors:        others.slice(0, 9)
        };
    } else {
        btn.style.display = 'none';
        btn._priceDecreaseContext = null;
    }
}

(function initPriceDecreaseModal() {
    let _pinPrice = null, _pinName = null;
    const $id = (id) => document.getElementById(id);
    function pdOpen(ctx) {
        const overlay = $id('price-decrease-overlay');
        if (!overlay) return;
        const pdForm = $id('price-decrease-form'), pdError = $id('pd-error'),
              pdCompSec = $id('pd-competitor-section'), pdComp = $id('pd-competitor');
        if (pdForm)    pdForm.reset();
        if (pdError)   pdError.textContent = '';
        if (pdCompSec) pdCompSec.style.display = 'none';
        const so = $id('pd-success-overlay'), ca = $id('pd-confetti-anim'), sa = $id('pd-streamer-anim');
        if (so) { so.style.display = 'none'; so.style.opacity = '0'; }
        if (ca && ca.stop) ca.stop();
        if (sa && sa.stop) sa.stop();
        const dn = $id('pd-drug-name'), ne = $id('pd-ndc');
        if (dn) dn.value = ctx.drugName || '';
        if (ne) ne.value = ctx.ndc || '';
        if (pdComp) {
            pdComp.innerHTML = '<option value="">Select a pharmacy</option>';
            (ctx.competitors || []).forEach((p) => {
                const opt = document.createElement('option');
                const nm = toTitleCaseWithSpecialRule(trimLastWordIfEndsWithNumber(p.Pharmacy?.Name || ''));
                const pr = formatNumberWithCommas(p.Pricing?.PatientPay);
                opt.value = nm;
                opt.textContent = nm + ' — $' + pr;
                opt.dataset.price = pr;
                pdComp.appendChild(opt);
            });
        }
        _pinPrice = ctx.pinnedPrice != null ? ctx.pinnedPrice : null;
        _pinName  = ctx.pinnedPharmacyName || null;
        const modalEl = $id('price-decrease-modal');
        overlay.style.display = 'flex'; overlay.style.opacity = '0';
        if (modalEl) modalEl.style.transform = 'scale(0.95)';
        requestAnimationFrame(() => requestAnimationFrame(() => {
            overlay.style.opacity = '1';
            if (modalEl) modalEl.style.transform = 'scale(1)';
        }));
        document.body.style.overflow = 'hidden';
    }
    function pdClose() {
        const overlay = $id('price-decrease-overlay'); if (!overlay) return;
        const modalEl = $id('price-decrease-modal');
        overlay.style.opacity = '0';
        if (modalEl) modalEl.style.transform = 'scale(0.95)';
        setTimeout(() => { overlay.style.display = 'none'; }, 300);
        document.body.style.overflow = '';
    }
    document.addEventListener('click', (e) => {
        if (!e.target || !e.target.closest) return;
        if (e.target.closest('#suggest-price-btn')) {
            const btn = $id('suggest-price-btn'), ctx = btn && btn._priceDecreaseContext;
            if (ctx) pdOpen(ctx);
            return;
        }
        if (e.target.closest('#price-decrease-close') || e.target.closest('#price-decrease-cancel')) { pdClose(); return; }
        const overlay = $id('price-decrease-overlay');
        if (overlay && e.target === overlay) pdClose();
    });
    document.addEventListener('change', (e) => {
        if (e.target && e.target.id === 'pd-reason') {
            const sec = $id('pd-competitor-section');
            if (sec) sec.style.display = e.target.value === 'better-price' ? 'block' : 'none';
        }
    });
    document.addEventListener('submit', async (e) => {
        if (!e.target || e.target.id !== 'price-decrease-form') return;
        e.preventDefault();
        const pdReason = $id('pd-reason'), pdComp = $id('pd-competitor'), pdError = $id('pd-error');
        const nursingUnit = $id('pd-nursing-unit') ? $id('pd-nursing-unit').value.trim() : '';
        const drugName = $id('pd-drug-name') ? $id('pd-drug-name').value.trim() : '';
        const ndc = $id('pd-ndc') ? $id('pd-ndc').value.trim() : '';
        const reason = pdReason ? pdReason.value : '';
        const competitor = pdComp ? pdComp.value : '';
        const careManager = $id('pd-care-manager') ? $id('pd-care-manager').value.trim() : '';
        const insChecked = document.querySelector('input[name="pd-insurance"]:checked');
        const insurance = insChecked ? insChecked.value : '';
        const errors = [];
        if (!reason) errors.push('Please select a reason for the request.');
        if (reason === 'better-price' && !competitor) errors.push('Please select a competing pharmacy.');
        if (!insurance) errors.push('Please select an insurance status.');
        if (pdError) pdError.textContent = errors.join(' ');
        if (errors.length) return;
        const selOpt = pdComp && pdComp.options[pdComp.selectedIndex];
        const competitorPrice = (reason === 'better-price' && selOpt && selOpt.dataset.price) ? '$' + selOpt.dataset.price : null;
        const pinnedPharmacyPrice = _pinPrice != null ? '$' + formatNumberWithCommas(_pinPrice) : null;
        const entries = { nursingUnit, careManager, insurance, drugName, ndc, reason, pinnedPharmacyName: _pinName || null, pinnedPharmacyPrice };
        if (reason === 'better-price' && competitor) entries.competitor = competitor;
        if (reason === 'better-price' && competitorPrice) entries.competitorPrice = competitorPrice;
        const payload = {};
        for (const k in entries) if (entries[k] != null && entries[k] !== '') payload[k] = entries[k];
        try {
            const res = await fetch(rxFormspree(), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
                body: JSON.stringify(payload)
            });
            if (res.ok) {
                const so = $id('pd-success-overlay'), ca = $id('pd-confetti-anim'), sa = $id('pd-streamer-anim');
                if (ca && ca.seek) { ca.seek(0); ca.play(); }
                if (sa && sa.seek) { sa.seek(0); sa.play(); }
                if (so) { so.style.display = 'flex'; requestAnimationFrame(() => requestAnimationFrame(() => { so.style.opacity = '1'; })); }
                if (window.rxTrack) window.rxTrack.log({ search_feedback: 'price_decrease_requested', feedback_comment: reason });
                setTimeout(() => { pdClose(); }, 3000);
            } else if (pdError) pdError.textContent = 'Submission failed. Please try again.';
        } catch (err) {
            if (pdError) pdError.textContent = 'Something went wrong. Please try again.';
        }
    });
})();

function initializePharmacyCardListeners() {
    const pharmacyCards = document.querySelectorAll('.pharmacy-card');
    let selectedId = null;

    pharmacyCards.forEach((card, i) => {
        setTimeout(() => card.classList.add('card-visible'), i * 80);
    });

    document.querySelectorAll('.pharmacy-card.featured-pharmacy').forEach(card => {
        const sheen = card.querySelector('.holo-sheen');
        if (!sheen) return;
        card.addEventListener('mousemove', (e) => {
            if (!card.classList.contains('selected')) return;
            const rect = card.getBoundingClientRect();
            const x = e.clientX - rect.left, y = e.clientY - rect.top;
            const dx = (x / rect.width - 0.5) * 2, dy = (y / rect.height - 0.5) * 2;
            const angle = Math.atan2(dy, dx) * (180 / Math.PI);
            card.style.transition = 'box-shadow 0.08s ease, border-color 0.15s ease';
            card.style.transform  = `scale(1.075) rotateX(${dy * -13}deg) rotateY(${dx * 13}deg)`;
            sheen.style.opacity   = '1';
            sheen.style.background = `
                linear-gradient(${angle}deg,rgba(255,210,80,0) 0%,rgba(255,200,60,${0.08+Math.abs(dy)*0.06}) 25%,rgba(255,240,160,${0.13+Math.abs(dx)*0.07}) 50%,rgba(220,170,50,${0.08+Math.abs(dy)*0.06}) 75%,rgba(255,210,80,0) 100%),
                radial-gradient(ellipse 90% 80% at ${(x/rect.width)*100}% ${(y/rect.height)*100}%,rgba(255,255,220,0.11) 0%,rgba(255,220,100,0.06) 45%,transparent 75%)`;
            card.style.boxShadow   = `${dx*18}px ${dy*18+16}px 44px rgba(180,140,60,0.2),${-dx*9}px ${-dy*9}px 22px rgba(220,180,60,0.1),0 2px 12px rgba(0,0,0,0.07)`;
            card.style.borderColor = `rgba(200,160,55,${0.5+Math.abs(dx)*0.25})`;
        });
        card.addEventListener('mouseleave', () => {
            if (!card.classList.contains('selected')) return;
            card.style.transition  = 'transform 0.55s cubic-bezier(0.34,1.42,0.64,1),box-shadow 0.5s ease,border-color 0.4s ease';
            card.style.transform   = 'scale(1.075) rotateX(0deg) rotateY(0deg)';
            card.style.borderColor = ''; card.style.boxShadow = '';
            sheen.style.opacity    = '0';
        });
    });

    pharmacyCards.forEach((card) => {
        card.addEventListener('mousedown', (e) => {
            const id = card.dataset.npi;
            const ripple = document.createElement('div');
            ripple.className = 'ripple';
            const rect = card.getBoundingClientRect();
            const size = Math.max(rect.width, rect.height);
            // absolute + timed cleanup: without the ripple animation CSS,
            // animationend never fires — the ripple persisted as a 318px BLOCK
            // child and inflated the card into a wall of dead space
            ripple.style.cssText = `position:absolute;border-radius:50%;pointer-events:none;width:${size}px;height:${size}px;left:${e.clientX-rect.left-size/2}px;top:${e.clientY-rect.top-size/2}px`;
            if (getComputedStyle(card).position === 'static') card.style.position = 'relative';
            card.appendChild(ripple);
            ripple.addEventListener('animationend', () => ripple.remove(), { once: true });
            setTimeout(() => ripple.remove(), 900);

            if (selectedId !== null && selectedId !== id) {
                const prev = document.querySelector(`[data-npi="${selectedId}"]`);
                if (prev) {
                    const prevSheen = prev.querySelector('.holo-sheen');
                    const prevCanvas = prev.querySelector('.star-canvas');
                    prev.classList.remove('selected', 'animate-click');
                    prev.style.transform = ''; prev.style.borderColor = ''; prev.style.boxShadow = '';
                    if (prevSheen) prevSheen.style.opacity = '0';
                    if (prevCanvas) { prevCanvas.style.opacity = '0'; if (starStoppers.get(prev)) { starStoppers.get(prev)(); starStoppers.delete(prev); } }
                    void prev.offsetWidth;
                    prev.classList.add('animate-deselect');
                    prev.addEventListener('animationend', () => prev.classList.remove('animate-deselect'), { once: true });
                }
            }

            if (selectedId === id) {
                const sh = card.querySelector('.holo-sheen');
                const canvas = card.querySelector('.star-canvas');
                card.classList.remove('selected', 'animate-click');
                card.style.transform = ''; card.style.borderColor = ''; card.style.boxShadow = '';
                if (sh) sh.style.opacity = '0';
                if (canvas) { canvas.style.opacity = '0'; if (starStoppers.get(card)) { starStoppers.get(card)(); starStoppers.delete(card); } }
                void card.offsetWidth;
                card.classList.add('animate-deselect');
                card.addEventListener('animationend', () => card.classList.remove('animate-deselect'), { once: true });
                selectedId = null;
                return;
            }

            card.classList.remove('animate-deselect');
            void card.offsetWidth;
            card.classList.add('selected', 'animate-click');
            card.addEventListener('animationend', () => card.classList.remove('animate-click'), { once: true });
            selectedId = id;

            currentSelectedNpi        = card.dataset.npi;
            currentSelectedPosition   = parseInt(card.dataset.index) || 0;
            currentSelectedIsFeatured = card.classList.contains('featured-pharmacy');

            updateSearchRecord({
                selected_pharmacy_name: card.dataset.pharmacyName,
                selected_pharmacy_npi:  currentSelectedNpi,
                selected_is_featured:   currentSelectedIsFeatured,
                selected_card_position: currentSelectedPosition
            });
            if (typeof showFeedbackBar === 'function') showFeedbackBar();
            if (card.classList.contains('featured-pharmacy')) {
                const canvas = card.querySelector('.star-canvas');
                if (canvas) {
                    canvas.style.opacity = '1';
                    const stop = animateStar(canvas);
                    starStoppers.set(card, stop);
                }
            }

            const pharmacyName = card.dataset.pharmacyName;
            const price        = card.dataset.price;
            const drugName     = card.dataset.drugName;
            const dosage       = card.dataset.dosage;
            const quantity     = card.dataset.quantity;
            const form         = card.dataset.form;

            setText('selected-pharmacy-name',  pharmacyName);
            setText('selected-price',          `${price}`);
            setText('selected-pharmacy-name1', pharmacyName);
            setText('selected-price1',         `${price}`);
            setText('selected-drug-name1',     drugName);
            setText('selected-dosage1',        dosage);
            setText('selected-quantity1',      quantity);
            setText('selected-form1',          form);
        });
    });

    if (pharmacyCards.length > 0) {
        pharmacyCards[0].classList.add('card-visible');
        pharmacyCards[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    }
}

function formatNumberWithCommas(num) {
    return parseFloat(num).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// Both helpers coerce their input: pharmacy records sometimes carry a null
// Address1/Address2, and an unguarded null here threw inside the card-render
// map, killing the ENTIRE results list (searches "worked" but rendered nothing).
function trimLastWordIfEndsWithNumber(str) {
    str = String(str ?? '');
    const match = str.match(/(#?\d+)$/);
    return match ? str.replace(match[0], '').trim() : str.trim();
}

function toTitleCaseWithSpecialRule(str) {
    return String(str ?? '').split(' ').map(word =>
        word.length > 1 ? word.charAt(0).toUpperCase() + word.slice(1).toLowerCase() : word.toUpperCase()
    ).join(' ');
}

window.onload = function () { console.log('Page fully loaded'); };

loadRecentSearches();

// Global watchdog so the spinner can NEVER run forever — regardless of which
// code path (early return, thrown error, hung network call, future code)
// forgot to hide it. showLoader arms it; hideLoader disarms it; if it fires it
// force-clears every loader and surfaces a retryable error.
let loaderWatchdog = null;
const LOADER_MAX_MS = 30000;

function clearLoaders() {
    const dyn = document.getElementById('dynamic-loader');
    if (dyn) dyn.remove();
    const staticLoader = document.getElementById('loader');
    if (staticLoader) staticLoader.style.display = 'none';
}

function showLoader() {
    let loader = document.getElementById('dynamic-loader');
    if (!loader) {
        loader = document.createElement('div');
        loader.id = 'dynamic-loader';
        loader.innerHTML = `
            <div class="pill-container">
                <div class="capsule"><div class="half half-left"></div><div class="half half-right"></div></div>
                <div class="sparkles"><span class="sparkle"></span><span class="sparkle"></span><span class="sparkle"></span><span class="sparkle"></span><span class="sparkle"></span></div>
                <h3 class="loading-message">Loading...</h3>
            </div>`;
        document.body.appendChild(loader);
    }
    loader.style.display = 'flex';

    clearTimeout(loaderWatchdog);
    loaderWatchdog = setTimeout(() => {
        clearLoaders();
        const err = document.getElementById('errorMessage');
        if (err) err.textContent = 'This is taking longer than expected. Please try again.';
    }, LOADER_MAX_MS);
}

function hideLoader() {
    clearTimeout(loaderWatchdog);
    loaderWatchdog = null;
    const loader = document.getElementById('dynamic-loader');
    if (loader) loader.remove();
}

(function () {
    if (window.__phoenixFetchPatched) return;
    window.__phoenixFetchPatched = true;
    var origFetch = window.fetch;
    var apiBase   = (typeof PHARMACY_PRICING_URL === 'string' && PHARMACY_PRICING_URL) || '';
    function writeTTFB(ms) { var box = document.getElementById('ttfb'); if (box) box.textContent = ms + 'ms'; }
    window.fetch = async function (input, init) {
        init = init || {};
        var url       = (typeof input === 'string') ? input : (input && input.url) || '';
        var isPhoenix = url.indexOf(apiBase) === 0;
        var start     = performance.now();
        try {
            var res       = await origFetch(input, init);
            var headersAt = performance.now();
            if (isPhoenix) { var ttfb = (headersAt - start).toFixed(0); console.log('[APITIMING]', ttfb + 'ms'); writeTTFB(ttfb); }
            return res;
        } catch (err) { throw err; }
    };
})();
