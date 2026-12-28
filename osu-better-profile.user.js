// ==UserScript==
// @name         osu! Better Profile
// @namespace    https://github.com/xwedz/osu--better-profile
// @version      1.1.0
// @description  Make the scores on your profile more detailed.
// @author       xwedz
// @license      MIT
// @match        https://osu.ppy.sh/users/*
// @icon         https://raw.githubusercontent.com/xwedz/osu--better-profile/main/assets/icon-48.png
// @homepageURL  https://github.com/xwedz/osu--better-profile
// @supportURL   https://github.com/xwedz/osu--better-profile/issues
// @downloadURL  https://raw.githubusercontent.com/xwedz/osu--better-profile/main/osu-better-profile.user.js
// @updateURL    https://raw.githubusercontent.com/xwedz/osu--better-profile/main/osu-better-profile.user.js
// @run-at       document-idle
// @noframes
// @grant        none
// ==/UserScript==

// This one file is both the userscript and the Chrome extension's content
// script (see manifest.json), so it must not use chrome.* or GM_* APIs. When
// releasing, bump the version both above and in manifest.json.

console.log("🟢 [osu! Better Profile] Loaded successfully.");

// Your own deployed Worker's URL — see worker/worker.js and the README for
// deployment steps. This is a public URL, so it's fine for it to be here;
// the actual secret lives only in the Worker's environment variables.
const TOKEN_ENDPOINT = 'https://osu-better-profile-token.law5616583.workers.dev/token';
const TOKEN_STORAGE_KEY = 'osu-better-profile:token';

// Small safety buffer so we refresh slightly before the token truly expires
const TOKEN_EXPIRY_BUFFER_MS = 60 * 1000;

// How often a score that failed to load is attempted in total, and how long
// to wait before the second attempt (doubles every time after that).
const MAX_SCORE_ATTEMPTS = 5;
const SCORE_RETRY_BASE_MS = 5000;

let lastProcessedPath = null;
let lastPolledPath = window.location.pathname;
let cachedToken = null; // { accessToken, expiresAt }
let tokenRequest = null; // in-flight request to our Worker, shared by all callers
let domObserver = null;

// Cache of beatmap_id -> max_combo, shared across the whole browsing session
// so we never re-fetch a beatmap's max combo twice, even across navigations.
const beatmapMaxComboCache = new Map();

// score_id -> { attempts, retryAt } for scores that failed to load. Without
// it, the heartbeat rescan would retry every failed score once per second.
const scoreFailures = new Map();

/**
 * Extracts the osu! user ID from the current URL (used only to detect when
 * we've navigated to a different profile — no longer needed for API calls).
 */
function getUserIdFromUrl() {
    const pathParts = window.location.pathname.split('/');
    const usersIndex = pathParts.indexOf('users');

    if (usersIndex !== -1 && pathParts.length > usersIndex + 1) {
        return pathParts[usersIndex + 1];
    }
    return null;
}

/**
 * Normalizes a score's `statistics` object into a common shape.
 *
 * Classic/stable-client scores come back with the old-style keys
 * (count_300 / count_100 / count_50 / count_miss). Native lazer scores use
 * the newer HitResult names instead (great / ok / meh / miss).
 */
function getHitCounts(statistics = {}) {
    return {
        great: statistics.count_300 ?? statistics.great ?? 0,
        ok: statistics.count_100 ?? statistics.ok ?? 0,
        meh: statistics.count_50 ?? statistics.meh ?? 0,
        miss: statistics.count_miss ?? statistics.miss ?? 0,
    };
}

/**
 * Returns the cached token if it hasn't expired, otherwise null. It's kept
 * in localStorage so page loads and other tabs can share it. The page can
 * read it there, which is fine: it's an app-level "guest" token that only
 * grants access to public data and isn't tied to the person using this.
 */
function readCachedToken() {
    if (!cachedToken) {
        try {
            cachedToken = JSON.parse(localStorage.getItem(TOKEN_STORAGE_KEY));
        } catch {
            // Storage blocked or corrupted — we'll just request a new token.
        }
    }

    const isValid = cachedToken?.accessToken
        && Date.now() < cachedToken.expiresAt - TOKEN_EXPIRY_BUFFER_MS;
    if (!isValid) cachedToken = null;
    return cachedToken;
}

async function requestTokenFromWorker() {
    const res = await fetch(TOKEN_ENDPOINT);
    if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`Token request failed (${res.status}): ${detail}`);
    }

    const { access_token: accessToken, expires_in: expiresIn } = await res.json();
    if (!accessToken || !expiresIn) {
        throw new Error('Worker response is missing access_token or expires_in.');
    }

    cachedToken = { accessToken, expiresAt: Date.now() + expiresIn * 1000 };
    try {
        localStorage.setItem(TOKEN_STORAGE_KEY, JSON.stringify(cachedToken));
    } catch {
        // Storage blocked or full — the in-memory copy still works.
    }
    return accessToken;
}

/**
 * Gets a valid API token. Scores are fetched several at a time, so callers
 * share one in-flight request instead of each asking the Worker.
 */
async function getToken() {
    const cached = readCachedToken();
    if (cached) return cached.accessToken;

    tokenRequest ??= requestTokenFromWorker().finally(() => { tokenRequest = null; });
    return tokenRequest;
}

/**
 * Gets a replacement for a token osu! has just rejected. If another request
 * or another tab already replaced it, that newer token is used.
 */
function replaceToken(rejectedToken) {
    if (cachedToken?.accessToken === rejectedToken) {
        cachedToken = null; // forget our copy, so storage is checked next
    }
    if (readCachedToken()?.accessToken === rejectedToken) {
        cachedToken = null;
        try {
            localStorage.removeItem(TOKEN_STORAGE_KEY);
        } catch {
            // Storage blocked — nothing was saved there anyway.
        }
    }
    return getToken();
}

function buildHeaders(token) {
    return {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        // Without this, osu! silently falls back to a legacy-dated API
        // behavior (tied to whenever this OAuth app was registered), which
        // returns pre-migration score IDs that no longer match the site's
        // real permalink IDs. Any date newer than 20220705 opts into the
        // current ID scheme.
        'x-api-version': '20241022'
    };
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Wraps fetch() with automatic retry on HTTP 429 (Too Many Requests).
 * Honors the Retry-After header when osu! sends one; otherwise backs off
 * exponentially. Without this, a burst of requests (e.g. 50 scores appearing
 * at once after clicking "Show More") reliably gets rate-limited.
 */
async function fetchWithRetry(url, headers, { maxRetries = 5 } = {}) {
    let attempt = 0;
    while (true) {
        const res = await fetch(url, { method: 'GET', headers });
        if (res.status !== 429) return res;

        attempt++;
        if (attempt > maxRetries) return res; // give up, let the caller treat this as a failure

        const retryAfterHeader = res.headers.get('Retry-After');
        const waitMs = retryAfterHeader
            ? parseFloat(retryAfterHeader) * 1000
            : Math.min(500 * 2 ** attempt, 8000); // exponential backoff, capped at 8s

        console.warn(`⏳ Rate limited — waiting ${Math.round(waitMs)}ms before retry ${attempt}/${maxRetries} (${url})`);
        await sleep(waitMs);
    }
}

/**
 * Calls the osu! API, replacing the token and retrying if osu! rejects it
 * with a 401. Only retries once: if the replacement is rejected too, asking
 * for yet another one won't help.
 */
async function fetchFromApi(url) {
    const token = await getToken();
    const res = await fetchWithRetry(url, buildHeaders(token));
    if (res.status !== 401) return res;

    const newToken = await replaceToken(token);
    if (newToken === token) return res;
    return fetchWithRetry(url, buildHeaders(newToken));
}

/**
 * Remembers that a score failed to load and when it may be tried again.
 * Permanent failures (e.g. a deleted score) are not retried.
 */
function recordScoreFailure(scoreId, { permanent = false } = {}) {
    const attempts = permanent
        ? MAX_SCORE_ATTEMPTS
        : (scoreFailures.get(scoreId)?.attempts ?? 0) + 1;
    const delay = SCORE_RETRY_BASE_MS * 2 ** (attempts - 1);
    scoreFailures.set(scoreId, { attempts, retryAt: Date.now() + delay });
}

function canAttemptScore(scoreId) {
    const failure = scoreFailures.get(scoreId);
    return !failure || (failure.attempts < MAX_SCORE_ATTEMPTS && Date.now() >= failure.retryAt);
}

/**
 * Runs `worker` over `items` with at most `limit` running concurrently,
 * instead of firing everything at once. This is what actually prevents the
 * 429s in the first place — retries alone just delay the same burst.
 */
async function runWithConcurrency(items, limit, worker) {
    const results = new Array(items.length);
    let nextIndex = 0;

    async function runner() {
        while (nextIndex < items.length) {
            const current = nextIndex++;
            results[current] = await worker(items[current], current);
        }
    }

    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runner));
    return results;
}

/**
 * Fetches a single score by its exact ID — the same ID that's in the
 * score's permalink on the page (https://osu.ppy.sh/scores/{id}). This
 * replaces the old approach of bulk-downloading every pinned/best/firsts
 * score and trying to match IDs, which was both slow (fetching way more
 * data than was ever shown) and unreliable (osu!'s bulk endpoints can
 * return a different, legacy-era ID for older scores than what the score's
 * own page uses).
 */
async function fetchScoreById(scoreId) {
    try {
        const res = await fetchFromApi(`https://osu.ppy.sh/api/v2/scores/${scoreId}`);
        if (!res.ok) {
            console.warn(`⚠️ Score ${scoreId} lookup failed (${res.status})`);
            recordScoreFailure(scoreId, { permanent: res.status === 404 });
            return null;
        }
        const scoreData = await res.json();
        scoreFailures.delete(scoreId);
        return scoreData;
    } catch (err) {
        console.error(`⚠️ Score ${scoreId} lookup errored:`, err);
        recordScoreFailure(scoreId);
        return null;
    }
}

/**
 * osu!'s score endpoints only return the PLAYER's combo (score.max_combo) —
 * the beatmap's maximum POSSIBLE combo isn't included there at all (see
 * ppy/osu-web#8536). To show "player combo / max combo" we separately fetch
 * each beatmap via /beatmaps (up to 50 ids per request). Results are cached
 * in beatmapMaxComboCache so repeat maps across scores/navigations are free.
 */
async function fetchMissingBeatmapMaxCombos(beatmapIds) {
    const missing = [...new Set(beatmapIds.filter(id => id && !beatmapMaxComboCache.has(id)))];
    if (missing.length === 0) return;

    const BATCH_SIZE = 50;
    for (let i = 0; i < missing.length; i += BATCH_SIZE) {
        const batch = missing.slice(i, i + BATCH_SIZE);
        const params = batch.map(id => `ids[]=${id}`).join('&');

        try {
            const res = await fetchFromApi(`https://osu.ppy.sh/api/v2/beatmaps?${params}`);
            if (!res.ok) continue;

            const data = await res.json();
            (data.beatmaps || []).forEach(bm => beatmapMaxComboCache.set(bm.id, bm.max_combo ?? null));
        } catch (err) {
            console.error('⚠️ Failed to fetch a batch of beatmap max combos:', err);
        }
    }
}

/**
 * Computes the combo display text for a score. If we don't have the
 * beatmap's max combo cached yet, falls back to just the player's combo —
 * callers can call this again later (via updateComboText) once the max
 * combo has been fetched, to patch it in without a full re-render.
 */
function getComboText(scoreData) {
    const playerCombo = scoreData.max_combo;
    const beatmapMaxCombo = beatmapMaxComboCache.get(scoreData.beatmap_id);
    return beatmapMaxCombo
        ? `${playerCombo}<span style="font-size: 10px; color: rgba(255, 255, 255, 0.5);">x / </span><span style="font-size: 13px; color: rgba(255, 255, 255, 0.75);">${beatmapMaxCombo}x</span>`
        : `${playerCombo}<span style="font-size: 10px; color: rgba(255, 255, 255, 0.5);">x</span>`;
}

/**
 * Builds and inserts the stats block for one score element. Renders
 * immediately with whatever combo info is available right now (see
 * getComboText) — if the beatmap's max combo isn't cached yet, the caller
 * is expected to call updateComboText() on this element once it is, rather
 * than waiting to render at all.
 */
function renderStats(element, scoreData) {
    const comboText = getComboText(scoreData);
    const { great, ok, meh, miss } = getHitCounts(scoreData.statistics);

    const statsDiv = document.createElement('div');
    statsDiv.className = 'custom-osu-stats';
    statsDiv.style.cssText = `
        display: flex; 
        flex-direction: column; 
        align-items: flex-end; 
        justify-content: center;
        
        width: max-content; /* let the box grow to fit long numbers instead of wrapping */
        min-width: 110px; /* keep short scores visually aligned with each other */
        margin-right: 20px; /* 與右邊的「準確率」保持一點距離 */
        flex-shrink: 0; /* 防止被擠壓 */
        
        font-size: 13px; 
        font-weight: 700; 
        line-height: 1.3;
        letter-spacing: 0.5px;
    `;

    const slash = `<span style="color: rgba(255, 255, 255, 0.3); margin: 0 2px;">/</span>`;

    statsDiv.innerHTML = `
        <div class="custom-osu-combo" style="color: #a6e3a1; margin-bottom: 2px; white-space: nowrap; text-align: right;">
            ${comboText}
        </div>
        <div style="white-space: nowrap; text-align: right;">
            <span style="color: #89b4fa;">${great}</span>${slash}
            <span style="color: #a6e3a1;">${ok}</span>${slash}
            <span style="color: #f9e2af;">${meh}</span>${slash}
            <span style="color: #f38ba8;">${miss}</span>
        </div>
    `;

    const targetContainer = element.querySelector('.play-detail__score-detail');
    if (targetContainer) {
        targetContainer.insertBefore(statsDiv, targetContainer.firstChild);
    }
}

/**
 * Patches just the combo line of an already-rendered score once its
 * beatmap's max combo becomes available, instead of re-rendering the whole
 * stats block.
 */
function updateComboText(element, scoreData) {
    const comboDiv = element.querySelector('.custom-osu-combo');
    if (comboDiv) {
        comboDiv.innerHTML = getComboText(scoreData);
    }
}

/**
 * Takes a batch of freshly-seen `.play-detail--highlightable` elements
 * (whether from the initial page render or a later "Show More" click),
 * fetches ONLY the scores those elements represent, and injects stats.
 *
 * This is the core of the lazy-loading approach: nothing is fetched for
 * scores that aren't currently visible on the page. Each score is also
 * rendered the moment ITS OWN fetch completes (inside the concurrency
 * worker below), rather than waiting for the whole batch to finish — so
 * with "Show More" pulling in 50 scores, you'll see them appear in a
 * steady trickle instead of all popping in at once after several seconds.
 */
async function processScoreElements(elements) {
    // De-dupe based on the ACTUAL score currently linked, not just a blunt
    // "have we ever touched this element" flag. This matters because we now
    // rescan periodically as a safety net (see handlePossibleNavigation) —
    // if we only checked "already injected", those rescans would either do
    // nothing useful (element already marked, even though Vue swapped in a
    // different score's data underneath it) or cause duplicate stat blocks
    // (if we blindly cleared the flag every rescan). Comparing score IDs
    // means a rescan is always safe: it's a no-op when nothing changed, and
    // correctly refreshes when the underlying score genuinely did change.
    const toProcess = [];
    for (const element of elements) {
        const linkElement = element.querySelector('.play-detail__bg-link');
        if (!linkElement) continue;

        const href = linkElement.getAttribute('href');
        const scoreId = href.split('/').filter(Boolean).pop();
        if (!scoreId) continue;

        const alreadyDone = element.dataset.injected === 'true' && element.dataset.injectedScoreId === scoreId;
        const alreadyPending = element.dataset.injected === 'pending' && element.dataset.pendingScoreId === scoreId;
        if (alreadyDone || alreadyPending) continue;

        // Either never processed, previously failed, or the score this box
        // points to has changed since we last rendered it — clear out any
        // stale stats block before queuing a fresh fetch, so a rescan can
        // never leave two stacked on top of each other.
        element.querySelector('.custom-osu-stats')?.remove();

        if (!canAttemptScore(scoreId)) {
            element.dataset.injected = "failed";
            continue;
        }

        element.dataset.injected = "pending";
        element.dataset.pendingScoreId = scoreId;
        toProcess.push({ element, scoreId });
    }

    if (toProcess.length === 0) return;

    console.log(`🔎 Fetching ${toProcess.length} newly visible score(s)...`);

    // Get the token up front, so that if our Worker is unreachable the whole
    // batch fails after one request instead of one per score.
    try {
        await getToken();
    } catch (err) {
        console.error("❌ Authentication failed:", err);
        toProcess.forEach(({ element, scoreId }) => {
            element.dataset.injected = "failed";
            recordScoreFailure(scoreId);
        });
        return;
    }

    // Beatmaps whose max combo we didn't already have cached when we
    // rendered a score against them — we'll batch-fetch these once and
    // patch the affected elements afterward.
    const pendingComboUpdates = [];

    // Fetch each visible score, but throttled — a burst of 30-50 scores
    // appearing at once (e.g. after "Show More") will get rate-limited if
    // fired all in parallel, so only a handful run concurrently. Each score
    // is rendered as soon as ITS fetch resolves, not after the whole batch.
    const SCORE_FETCH_CONCURRENCY = 5;
    await runWithConcurrency(toProcess, SCORE_FETCH_CONCURRENCY, async ({ element, scoreId }) => {
        const scoreData = await fetchScoreById(scoreId);

        if (!scoreData) {
            element.dataset.injected = "failed";
            return;
        }

        try {
            renderStats(element, scoreData);
            element.dataset.injected = "true";
            element.dataset.injectedScoreId = scoreId;

            if (!beatmapMaxComboCache.has(scoreData.beatmap_id)) {
                pendingComboUpdates.push({ element, scoreData });
            }
        } catch (err) {
            console.error("⚠️ Failed to render stats for a score element:", err);
            element.dataset.injected = "failed";
            recordScoreFailure(scoreId);
        }
    });

    // Backfill "/max combo" for whichever beatmaps weren't already cached —
    // this happens after the fact so it doesn't hold up the initial render.
    if (pendingComboUpdates.length > 0) {
        const beatmapIds = pendingComboUpdates.map(p => p.scoreData.beatmap_id);
        await fetchMissingBeatmapMaxCombos(beatmapIds);
        pendingComboUpdates.forEach(({ element, scoreData }) => updateComboText(element, scoreData));
    }
}

/**
 * Sets up a single persistent MutationObserver that watches for
 * `.play-detail--highlightable` elements appearing anywhere on the page —
 * whether that's the initial batch on page load, more revealed by clicking
 * "Show More", or an entirely new set swapped in after navigating to a
 * different profile (Vue re-renders the DOM in place without a full page
 * reload, see the pushState hook below).
 */
function setupScoreObserver() {
    if (domObserver) {
        domObserver.disconnect();
    }

    // Process whatever's already rendered right now.
    processNewNodes(document.querySelectorAll('.play-detail--highlightable'));

    domObserver = new MutationObserver((mutations) => {
        const newElements = new Set();

        for (const mutation of mutations) {
            if (mutation.type === 'childList') {
                mutation.addedNodes.forEach(node => {
                    if (node.nodeType !== Node.ELEMENT_NODE) return;
                    if (node.matches?.('.play-detail--highlightable')) {
                        newElements.add(node);
                    }
                    node.querySelectorAll?.('.play-detail--highlightable')
                        .forEach(el => newElements.add(el));
                });
            } else if (mutation.type === 'attributes') {
                // Some navigations (e.g. switching the mode tab on the same
                // profile) don't add/remove score boxes at all — Vue just
                // updates the existing box's link href in place. childList
                // mutations can't see that, so we watch the href directly
                // and queue the containing box for a re-check (safe even if
                // it was already "done" — processScoreElements compares the
                // actual score ID before deciding whether anything changed).
                const container = mutation.target.closest?.('.play-detail--highlightable');
                if (container) {
                    newElements.add(container);
                }
            }
        }

        if (newElements.size > 0) {
            processNewNodes(newElements);
        }
    });

    domObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['href']
    });
}

function processNewNodes(nodeList) {
    processScoreElements(Array.from(nodeList)).catch(err => {
        console.error("⚠️ Unexpected error processing score elements:", err);
    });
}

/**
 * osu!'s profile page is a Vue single-page app: navigating to a different
 * user's profile (or switching the mode tab) updates the URL WITHOUT a full
 * page reload. We'd like to catch that via history.pushState/replaceState,
 * but that approach only works if the site's own router looks up
 * history.pushState fresh every time it navigates — many bundled routers
 * cache a reference to it once at startup (often before this content script
 * even runs), which silently makes that patch a no-op. So we keep the patch
 * as a fast path when it DOES work, but back it with a plain interval that
 * polls location.pathname directly — this doesn't care how the site
 * implements navigation internally, so it can't be bypassed the same way.
 */
function patchHistoryForSpaNavigation() {
    const fireLocationChange = () => window.dispatchEvent(new Event('osu-profile-locationchange'));

    const originalPushState = history.pushState;
    history.pushState = function (...args) {
        const result = originalPushState.apply(this, args);
        fireLocationChange();
        return result;
    };

    const originalReplaceState = history.replaceState;
    history.replaceState = function (...args) {
        const result = originalReplaceState.apply(this, args);
        fireLocationChange();
        return result;
    };

    window.addEventListener('popstate', fireLocationChange);
    window.addEventListener('osu-profile-locationchange', handlePossibleNavigation);
}

/**
 * Polls the URL directly as a reliable fallback/primary trigger for
 * navigation detection — see the comment on patchHistoryForSpaNavigation()
 * for why the pushState patch alone isn't trustworthy here. Checking a
 * string every 400ms is effectively free, and this guarantees we notice a
 * navigation even if it's implemented in a way our patch can't see.
 */
function startUrlPolling() {
    setInterval(() => {
        if (window.location.pathname !== lastPolledPath) {
            lastPolledPath = window.location.pathname;
            handlePossibleNavigation();
        }
    }, 400);
}

function handlePossibleNavigation() {
    const userId = getUserIdFromUrl();
    const path = window.location.pathname;

    if (!userId) {
        lastProcessedPath = null;
        return;
    }

    if (path === lastProcessedPath) return;
    lastProcessedPath = path;

    // Give scores that failed earlier a fresh start on the new page.
    scoreFailures.clear();

    console.log(`🎯 Navigated to user ${userId} (path: ${path})`);
    rescanCurrentElements();
}

/**
 * Re-checks every score box currently in the DOM. Safe to call as often as
 * you like — processScoreElements only takes action on boxes whose linked
 * score ID doesn't match what we last rendered for them, so a rescan that
 * finds nothing new is a cheap no-op.
 */
function rescanCurrentElements() {
    processNewNodes(document.querySelectorAll('.play-detail--highlightable'));
}

/**
 * A steady heartbeat rescan, independent of any specific trigger. We already
 * catch most changes instantly via the MutationObserver (new nodes / href
 * changes) or right after a URL change — but some UI actions don't produce
 * EITHER of those signals. "Show More" is a likely example: it may just be
 * un-hiding score boxes that were already sitting in the DOM (no new nodes,
 * no href change), which neither of our other triggers can see at all. This
 * interval is the general-purpose fallback that catches that (and anything
 * else we haven't specifically anticipated) within a second or two, without
 * needing to know anything about how the site implements a given feature.
 */
function startHeartbeatRescan() {
    setInterval(rescanCurrentElements, 1000);
}

// Initialization
patchHistoryForSpaNavigation();
handlePossibleNavigation();
setupScoreObserver();
startUrlPolling();
startHeartbeatRescan();