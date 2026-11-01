// apple_import.js — Handles playlist import with album matching

import { searchTracks, transformTrack, API_BASE } from './api.js';
import { modal, removeModal, progressDialog, toast } from './ui.js';

/**
 * Normalizes strings for comparison.
 * Removes: punctuation, "feat", years, "remaster", "deluxe", "edition", "single".
 */
const normalize = (str = '') => {
  return str
    .toLowerCase()
    // STEP 1: Decompose accents FIRST
    // "Ge\u00f4lier" -> "Geolier", accented characters -> base ASCII
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    // STEP 2: Remove feat. and album variants
    .replace(/\(feat\..*?\)/gi, '')
    .replace(/\[feat\..*?\]/gi, '')
    .replace(/remaster(ed|ing)?.*$/gi, '')
    .replace(/\s(deluxe|edition|version|expanded|anniversary|tour|mix)\b.*/gi, '')
    .replace(/\(\d{4}\)/g, '')
    .replace(/\s-\s(remaster|remix|live|acoustic|radio|edit|version|mix).*/gi, '')
    // STEP 3: Keep only letters, numbers and spaces
    .replace(/[^a-z0-9\s]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
};

/**
 * Extracts only the first artist for searching (improves results on Qobuz)
 */
const getSearchArtist = (str = '') => {
  return str.split(/,|&|feat\.|ft\.|featuring|\swith\s/i)[0].trim();
};

/**
 * Checks whether two strings "overlap" enough.
 * Handles cases like "The Beatles" vs "Beatles" or slightly different titles.
 */
const isSimilar = (a = '', b = '') => {
  if (!a || !b) return false;
  const na = normalize(a);
  const nb = normalize(b);
  if (!na || !nb) return false;
  return na.includes(nb) || nb.includes(na);
};

/**
 * Title similarity, with a penalty for substrings of titles that differ a lot in length.
 * E.g. "hustle" (6 chars) inside "nascono e muoiono hustle" (24 chars) -> penalized.
 * Returns: 1.0 = perfect match, 0.5 = acceptable substring, 0 = no match.
 */
const titleSimilarity = (a = '', b = '') => {
  const na = normalize(a);
  const nb = normalize(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1.0;
  if (!na.includes(nb) && !nb.includes(na)) return 0;
  // It is a substring — penalize based on the length difference
  const longer  = Math.max(na.length, nb.length);
  const shorter = Math.min(na.length, nb.length);
  const ratio   = shorter / longer;
  // If the shorter title is less than 60% of the longer one -> severe penalty
  return ratio >= 0.6 ? 0.8 : ratio >= 0.35 ? 0.4 : 0.1;
};

/**
 * "Leet speak" normalization: converts common digit substitutions back to letters.
 * "bl4ir" → "blair", "s3cr3t" → "secret", "l1l" → "lil"
 */
const normalizeLeet = (str = '') => {
  return str
    .replace(/4/g, 'a')
    .replace(/3/g, 'e')
    .replace(/1/g, 'i')
    .replace(/0/g, 'o')
    .replace(/5/g, 's')
    .replace(/7/g, 't');
};

/**
 * Extracts the artist name from a Qobuz field that may be a string or an {id, name} object
 */
const extractArtistName = (field) => {
  if (!field) return '';
  if (typeof field === 'string') return field;
  return field.name || '';
};

/**
 * Checks whether the Apple artist appears in Qobuz's "performers" field.
 * The performers field is a long string like:
 * "Geolier, MainArtist - Lazza, FeaturedArtist - ..."
 * This catches cases where the artist is featured and not in performer.name
 */
const artistInPerformers = (artistName, performersStr = '') => {
  if (!artistName || !performersStr) return false;
  return normalize(performersStr).includes(normalize(artistName));
};

/**
 * Computes a similarity score.
 * Returns a number (0 = discarded, >0 = valid candidate).
 *
 * Strategy:
 * - Title: MANDATORY
 * - Artist: checks performer.name, album.artist.name AND the performers field (long string)
 *   to handle cases where the Apple artist is featured on Qobuz
 */
const calculateScore = (appleTrack, qobuzRawTrack, debug = false) => {
  // Apple data
  const aTitle      = normalize(appleTrack.attributes?.name || '');
  const aArtistRaw  = getSearchArtist(appleTrack.attributes?.artistName || '');
  const aArtist     = normalize(aArtistRaw);
  const aAlbum      = normalize(appleTrack.attributes?.albumName || '');
  const aDurSec     = (appleTrack.attributes?.durationInMillis || 0) / 1000;

  // Qobuz data (raw, before transformTrack)
  const qTitle      = normalize(qobuzRawTrack.title || '');
  // performer.name = main artist of the track
  const qPerformer  = normalize(extractArtistName(qobuzRawTrack.performer));
  // album.artist.name = main artist of the album
  const qAlbumArtist = normalize(extractArtistName(qobuzRawTrack.album?.artist));
  // performers = long string with ALL artists (main + featured)
  const qPerformersStr = qobuzRawTrack.performers || '';
  const qAlbum      = normalize(qobuzRawTrack.album?.title || '');
  const qDurSec     = qobuzRawTrack.duration || 0;

  if (debug) {
    console.log(`  [SCORE] Apple: "${aTitle}" / "${aArtist}" / album:"${aAlbum}" (${aDurSec}s)`);
    console.log(`  [SCORE] Qobuz: "${qTitle}" / performer:"${qPerformer}" / albumArtist:"${qAlbumArtist}" / album:"${qAlbum}" (${qDurSec}s)`);
  }

  // 1. MANDATORY CHECK: the title must match
  const tSim = titleSimilarity(appleTrack.attributes?.name || '', qobuzRawTrack.title || '');
  if (tSim === 0) return 0;

  // Base score proportional to the quality of the title match:
  // 80 = perfect/good match, 32 = acceptable substring, 8 = doubtful substring
  let score = Math.round(80 * tSim);
  if (score < 10) return 0; // Substring too weak: discard

  // 2. Artist match — three levels:
  //    a) performer.name (main track artist) — direct match, maximum bonus
  //    b) album.artist.name — album artist match
  //    c) performers (long string) — catches featured artists
  if (isSimilar(aArtist, qPerformer)) {
    score += 60; // Main artist: full score
  } else if (isSimilar(aArtist, qAlbumArtist)) {
    score += 50; // Album artist: almost the same
  } else if (artistInPerformers(aArtistRaw, qPerformersStr)) {
    score += 30; // Artist is featured: reduced score, but do NOT discard
  } else {
    // Artist does not appear anywhere: discard
    if (debug) console.log(`  [SCORE] → DISCARDED: artist "${aArtist}" not found in any field`);
    return 0;
  }

  // 3. Album match (high-priority bonus)
  if (aAlbum && qAlbum && isSimilar(aAlbum, qAlbum)) {
    score += 50;
  }

  // 4. Similar duration (+/- 5 seconds)
  if (aDurSec > 0 && qDurSec > 0 && Math.abs(aDurSec - qDurSec) <= 5) {
    score += 20;
  } else if (aDurSec > 0 && qDurSec > 0 && Math.abs(aDurSec - qDurSec) > 30) {
    score -= 20;
  }

  if (debug) console.log(`  [SCORE] → final score: ${score}`);
  return score;
};


/**
 * Shows a dialog for manually picking a track.
 * Triggered when the automatic match fails.
 * Returns a Promise that resolves with the chosen track or null (skip).
 */
const showManualPicker = (appleTrack, initialResults) => {
  return new Promise((resolve) => {
    const aTitle   = appleTrack.attributes?.name || '—';
    const aArtist  = appleTrack.attributes?.artistName || '—';
    const aAlbum   = appleTrack.attributes?.albumName || '—';
    const aCover   = appleTrack.attributes?.artwork?.url
      ?.replace('{w}', '48').replace('{h}', '48') || '';

    const pickerId = 'manual-picker-' + Date.now();

    const renderResults = (tracks) => {
      const container = document.getElementById(pickerId + '-results');
      if (!container) return;
      if (!tracks || tracks.length === 0) {
        container.innerHTML = '<p style="color:var(--text2);font-size:13px;text-align:center;padding:16px 0;">No results found.</p>';
        return;
      }
      container.innerHTML = tracks.map((t, idx) => {
        const cover = t.album?.image?.small || t.album?.image?.thumbnail || '';
        const title  = t.title || '—';
        const artist = extractArtistName(t.performer) || extractArtistName(t.album?.artist) || '—';
        const album  = t.album?.title || '—';
        const dur    = t.duration ? `${Math.floor(t.duration/60)}:${String(t.duration%60).padStart(2,'0')}` : '';
        const qual   = (t.maximum_bit_depth >= 24) ? '·Hi-Res' : (t.maximum_bit_depth >= 16 ? '·FLAC' : '');
        return `
          <div data-idx="${idx}"
            style="display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:8px;
                   cursor:pointer;transition:background .15s;"
            onmouseenter="this.style.background='var(--bg2)'"
            onmouseleave="this.style.background='transparent'"
            onclick="window._manualPickerSelect(${idx})">
            ${cover ? `<img src="${cover}" style="width:40px;height:40px;border-radius:4px;object-fit:cover;flex-shrink:0;">` : '<div style="width:40px;height:40px;border-radius:4px;background:var(--bg2);flex-shrink:0;"></div>'}
            <div style="flex:1;min-width:0;">
              <div style="font-size:13px;font-weight:600;color:var(--text1);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${title}</div>
              <div style="font-size:11px;color:var(--text2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${artist} — ${album}</div>
            </div>
            <div style="font-size:11px;color:var(--text2);flex-shrink:0;">${dur}${qual}</div>
          </div>`;
      }).join('');
    };

    // Keep the current results in a closure for the selection
    let currentTracks = [...initialResults];

    // Expose the selection function globally (cleaned up afterwards)
    window._manualPickerSelect = (idx) => {
      const chosen = currentTracks[idx];
      cleanup();
      resolve(chosen ? transformTrack(chosen) : null);
    };

    const cleanup = () => {
      delete window._manualPickerSelect;
      const el = document.getElementById(pickerId);
      if (el) el.remove();
    };

    // Build the inline modal (does not use modal(), for full control)
    const overlay = document.createElement('div');
    overlay.id = pickerId;
    overlay.style.cssText = `
      position:fixed;inset:0;z-index:9999;
      background:rgba(0,0,0,.6);backdrop-filter:blur(4px);
      display:flex;align-items:center;justify-content:center;padding:16px;`;

    overlay.innerHTML = `
      <div style="background:var(--bg1);border:1px solid var(--border);border-radius:14px;
                  width:100%;max-width:520px;max-height:80vh;display:flex;flex-direction:column;overflow:hidden;">

        <!-- Header: brano Apple da trovare -->
        <div style="padding:16px 18px 12px;border-bottom:1px solid var(--border);flex-shrink:0;">
          <div style="font-size:11px;color:var(--text2);text-transform:uppercase;letter-spacing:.06em;margin-bottom:8px;">
            No automatic matches — select manually
          </div>
          <div style="display:flex;align-items:center;gap:10px;">
            ${aCover ? `<img src="${aCover}" style="width:40px;height:40px;border-radius:6px;object-fit:cover;flex-shrink:0;">` : ''}
            <div style="min-width:0;">
              <div style="font-size:14px;font-weight:700;color:var(--text1);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${aTitle}</div>
              <div style="font-size:12px;color:var(--text2);">${aArtist} · ${aAlbum}</div>
            </div>
          </div>
        </div>

        <!-- Search bar per ri-cercare -->
        <div style="padding:10px 18px;border-bottom:1px solid var(--border);flex-shrink:0;display:flex;gap:8px;">
          <input id="${pickerId}-input" type="text" value="${aTitle} ${aArtist}"
            placeholder="Search on Qobuz..."
            style="flex:1;background:var(--bg2);border:1px solid var(--border);color:var(--text1);
                   padding:8px 12px;border-radius:8px;font-size:13px;outline:none;"
            onkeydown="if(event.key==='Enter') window._manualPickerSearch()">
          <button onclick="window._manualPickerSearch()"
            style="background:var(--accent);color:#fff;border:none;border-radius:8px;
                   padding:8px 14px;font-size:13px;cursor:pointer;flex-shrink:0;">Search</button>
        </div>

        <!-- Lista risultati scrollabile -->
        <div id="${pickerId}-results"
          style="flex:1;overflow-y:auto;padding:8px 8px;min-height:120px;">
        </div>

        <!-- Footer -->
        <div style="padding:10px 18px;border-top:1px solid var(--border);flex-shrink:0;display:flex;justify-content:flex-end;gap:8px;">
          <button onclick="window._manualPickerSkip()"
            style="background:transparent;border:1px solid var(--border);color:var(--text2);
                   border-radius:8px;padding:8px 16px;font-size:13px;cursor:pointer;">
            Skip this song
          </button>
        </div>
      </div>`;

    document.body.appendChild(overlay);
    renderResults(currentTracks);

    // Re-search function
    window._manualPickerSearch = async () => {
      const q = document.getElementById(pickerId + '-input')?.value?.trim();
      if (!q) return;
      const container = document.getElementById(pickerId + '-results');
      if (container) container.innerHTML = '<p style="color:var(--text2);font-size:13px;text-align:center;padding:16px 0;">Search in progress...</p>';
      try {
        const res = await searchTracks(q, 20, 0);
        currentTracks = res || [];
        renderResults(currentTracks);
      } catch {
        if (container) container.innerHTML = '<p style="color:var(--text2);font-size:13px;text-align:center;padding:16px 0;">Search error.</p>';
      }
    };

    window._manualPickerSkip = () => {
      cleanup();
      resolve(null);
    };

    // Focus the input
    setTimeout(() => document.getElementById(pickerId + '-input')?.select(), 80);
  });
};

export const AppleImporter = {

  showModal() {
    modal('Import from Apple Music',
      `<p style="color:var(--text2); font-size:13px; line-height:1.5; margin-bottom:16px;">
        Paste Apple Music link or Playlist ID.<br>
        V4 Algorithm: Match on Title, Artist, Album and Duration.
      </p>
      <input id="apple-link-input" type="text" placeholder="Link Apple Music..."
        style="width:100%;background:var(--bg2);border:1px solid var(--border);color:var(--text1);
               padding:10px 14px;border-radius:8px;font-size:14px;outline:none;box-sizing:border-box;"
        onkeydown="if(event.key==='Enter') window.appleImporter.process()">`,
      [
        { label: 'Cancel', class: 'btn-ghost',   action: 'window.ui.removeModal()' },
        { label: 'Import', class: 'btn-primary', action: 'window.appleImporter.process()' },
      ]
    );
    setTimeout(() => document.getElementById('apple-link-input')?.focus(), 80);
  },

  async process() {
    const input = document.getElementById('apple-link-input');
    let link = input?.value?.trim();
    if (!link) return;

    let storefront = 'it';
    let playlistId = link;

    if (link.includes('apple.com')) {
      const match = link.match(/apple\.com\/([a-z]{2})\/playlist\/.*?([a-zA-Z0-9.\-]+)(\?|$)/);
      if (match) {
        storefront = match[1];
        playlistId = match[2];
      }
    } else if (link.includes('/')) {
      playlistId = link.split('?')[0].split('/').pop();
    }

    removeModal();
    const dlg = progressDialog('Apple Playlist Analysis...');

    const safeFetchApi = async (url) => {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(res.status);
        return await res.json();
      } catch (e) { return null; }
    };

    try {
      // 1. FETCH APPLE DATA
      let initialUrl = `${API_BASE}/apple/playlist?playlist_id=${playlistId}&country=${storefront}`;
      let plData = await safeFetchApi(initialUrl);

      if (!plData || !plData.data) throw new Error('Playlist not found.');

      const playlistName = plData.data[0].attributes.name;
      let appleTracks = plData.data[0].relationships.tracks.data || [];
      let nextUrl = plData.data[0].relationships.tracks.next;

      while (nextUrl) {
        if (document.getElementById('dl-progress-text'))
          document.getElementById('dl-progress-text').textContent = `read ${appleTracks.length} songs...`;

        const fullUrl = nextUrl.startsWith('http') ? nextUrl : `https://api.music.apple.com${nextUrl}`;
        const res = await safeFetchApi(`${API_BASE}/apple/playlist?playlist_id=_&next_url=${encodeURIComponent(fullUrl)}`);
        if (res && res.data) {
          appleTracks.push(...res.data);
          nextUrl = res.next;
        } else { nextUrl = null; }
      }

      // 2. SET UP THE LOCAL PLAYLIST
      let localPls = JSON.parse(localStorage.getItem('local_playlists') || '[]');
      let newPl = {
        id: 'local_' + Date.now(),
        name: playlistName,
        tracks: [],
      };
      localPls.push(newPl);

      const saveToDisk = () => {
        const current = JSON.parse(localStorage.getItem('local_playlists') || '[]');
        const idx = current.findIndex(p => p.id === newPl.id);
        if (idx !== -1) {
          current[idx] = newPl;
        } else {
          current.push(newPl);
        }
        localStorage.setItem('local_playlists', JSON.stringify(current));
      };
      saveToDisk();

      // 3. SCORED SEARCH (ALBUM CHECK)
      let foundCount = 0;

      for (let i = 0; i < appleTracks.length; i++) {
        const aTrack = appleTracks[i];
        dlg.update(i + 1, appleTracks.length);

        const aTitle        = aTrack.attributes?.name || '';
        const aSearchArtist = getSearchArtist(aTrack.attributes?.artistName || '');
        const primaryQuery  = `${aTitle} ${aSearchArtist}`.trim();

        try {
          // MULTI-QUERY STRATEGY:
          // 1. "Title Artist" — main query
          // 2. "Title" only — fallback if the artist pollutes the results
          // 3. "Artist Title" — reversed order, Qobuz sometimes answers better
          // Collect up to 20 unique results, then go through all of them.

          // "Leet" version of the artist for names like "bl4ir" → "blair"
          const aSearchArtistLeet = normalizeLeet(aSearchArtist);
          const aTitleLeet        = normalizeLeet(aTitle);
          const hasLeet = aSearchArtistLeet !== aSearchArtist || aTitleLeet !== aTitle;

          const queries = [
            `${aTitle} ${aSearchArtist}`.trim(),                          // "hustle capo plaza"
            aTitle,                                                        // "hustle"
            `${aSearchArtist} ${aTitle}`.trim(),                          // "capo plaza hustle"
            ...(hasLeet ? [
              `${aTitleLeet} ${aSearchArtistLeet}`.trim(),                // "bl4ir" → "blair"
              aSearchArtistLeet,                                           // leet artist only
            ] : []),
          ].filter((q, idx, arr) => q && arr.indexOf(q) === idx);         // remove duplicates

          const seenIds = new Set();
          let rawResults = [];

          for (const q of queries) {
            if (rawResults.length >= 20) break;
            try {
              const res = await searchTracks(q, 20, 0);
              if (res && res.length > 0) {
                for (const r of res) {
                  if (!seenIds.has(r.id)) {
                    seenIds.add(r.id);
                    rawResults.push(r);
                  }
                }
              }
              // Short pause between multiple queries to avoid hammering the API
              await new Promise(r => setTimeout(r, 150));
            } catch { /* ignore errors on a single query */ }
          }

          if (rawResults.length > 0) {
            const scoredResults = rawResults
              .map(rawTrack => ({
                raw: rawTrack,
                score: calculateScore(aTrack, rawTrack, false),
              }))
              .filter(item => item.score > 0)
              .sort((a, b) => b.score - a.score);

            if (scoredResults.length > 0) {
              const topScore   = scoredResults[0].score;
              const secondScore = scoredResults[1]?.score || 0;
              // LOW CONFIDENCE: trigger manual selection if
              //   a) low score (< 130 = title + artist but no album match)
              //   b) or there are 2+ candidates with very close scores (ambiguity)
              const isAmbiguous = scoredResults.length > 1 && (topScore - secondScore) < 20;
              const isLowScore  = topScore < 130;

              if (isLowScore || isAmbiguous) {
                console.log(`[?] "${aTitle}" — ambiguous match (top:${topScore}, second:${secondScore}), ask for confirmation`);
                const allCandidates = scoredResults.map(s => s.raw);
                const chosen = await showManualPicker(aTrack, allCandidates);
                if (chosen) {
                  newPl.tracks.push(chosen);
                  foundCount++;
                  console.log(`[✓ manual] "${aTitle}" → "${chosen.title}"`);
                } else {
                  console.log(`[skip] "${aTitle}" skip from user`);
                }
              } else {
                const winner = transformTrack(scoredResults[0].raw);
                console.log(`[✓ auto] "${aTitle}" → "${winner.title}" by "${winner.artist?.name}" (score: ${topScore})`);
                newPl.tracks.push(winner);
                foundCount++;
              }
            } else {
              console.log(`[✗] "${aTitle}" — ${rawResults.length} results found, none valid`);
              // No automatic match: pause and ask the user
              const chosen = await showManualPicker(aTrack, rawResults);
              if (chosen) {
                newPl.tracks.push(chosen);
                foundCount++;
                console.log(`[✓ manual] "${aTitle}" → "${chosen.title}"`);
              } else {
                console.log(`[skip] "${aTitle}" skip from user`);
              }
            }
          } else {
            console.log(`[✗] "${aTitle}" — no results from the API`);
            const chosen = await showManualPicker(aTrack, []);
            if (chosen) {
              newPl.tracks.push(chosen);
              foundCount++;
              console.log(`[✓ manual] "${aTitle}" → "${chosen.title}"`);
            }
          }
        } catch (e) {
          console.warn(`Error on "${aTitle}":`, e);
        }

        if (i % 5 === 0) saveToDisk();
        await new Promise(r => setTimeout(r, 200));
      }

      saveToDisk();
      dlg.close();
      toast(`Import completed: ${foundCount}/${appleTracks.length}.`, 'success');

      if (window.app && window.app._loadSidebarPlaylists) {
        await window.app._loadSidebarPlaylists();
        window.app.navigate('playlist', newPl.id);
      }

    } catch (e) {
      dlg.close();
      toast('Error: ' + e.message, 'error');
    }
  }
};