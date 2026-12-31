// ============================================
// videos.js - PERFORMANCE OPTIMIZED
// - Uniform 16:9 containers (same height)
// - Original aspect ratios preserved inside (object-contain)
// - NO video previews on hover (images only)
// - Fast loading with optimized thumbnails
// - Collection-level deep linking (?collection=)
// ============================================
let allVideos = [];
let filteredVideos = [];
let displayedVideos = [];
let currentVideo = null;
let currentLoadIndex = 0;
let categories = new Set();
let subcategories = {};
let subs = {};
let selectedCategory = null;
let selectedSubcategory = null;
let selectedSub = null;
let selectedFormat = '16:9';
// --- NEW: TIER 1 DYNAMIC FORMAT TRACKER ---
let currentAssetFormat = 'All';
// VF (user, 2026-12-27): Videos are the default. The Sheet's name for the video format, and whether the visitor
// picked All or Photos themselves; their own pick stays until they change it or reload the page.
let videoFormatName = null;
let formatChosen = false;
function videosFirst() { return !!videoFormatName && !formatChosen; }
// Same for the shape: Wide 16:9 until the visitor picks another one
const DEFAULT_SHAPE = '16:9';
const SHAPE_NAMES = { '16:9': 'wide 16:9', '9:16': 'vertical 9:16', '1:1': 'square 1:1' };
let shapeChosen = false;
// What to show, in this order, until something is found: [format, shape]. A visitor's own pick is never changed.
function viewSteps() {
    const f = videosFirst() ? videoFormatName : currentAssetFormat;
    const shapes = shapeChosen ? [selectedFormat] : [DEFAULT_SHAPE, 'all'];
    const steps = shapes.map(x => [f, x]);
    if (videosFirst()) shapes.forEach(x => steps.push(['All', x]));
    return steps;
}
function inStep(v, step) {
    return (step[0] === 'All' || (v.assetFormat || '').trim().toUpperCase() === step[0].toUpperCase())
        && (step[1] === 'all' || (v.format || '') === step[1]);
}
let viewStep = 0;      // 0 = the default (or the visitor's pick) had results
function useStep(steps, i) {
    viewStep = i;
    currentAssetFormat = steps[i][0];
    selectedFormat = steps[i][1];
    markFormatButtons();
}
// "120" videos, or "16 photos" where there are no videos
function stepLabel(n, step) {
    return n.toLocaleString() + (n && videosFirst() && step[0] === 'All' ? ' photos' : '');
}
function assetWord() {
    return currentAssetFormat === 'All' ? 'Assets' : formatLabel(currentAssetFormat);
}
function markFormatButtons() {
    document.querySelectorAll('.asset-format-btn').forEach(btn => {
        const on = btn.getAttribute('data-format') === currentAssetFormat;
        btn.classList.toggle('active', on);
        btn.classList.toggle('border-orange-500', on);
        btn.classList.toggle('text-orange-500', on);
        btn.classList.toggle('border-gray-700', !on);
        btn.classList.toggle('text-gray-400', !on);
    });
    document.querySelectorAll('.format-btn[data-name]').forEach(btn => {
        btn.classList.toggle('active', btn.getAttribute('data-name') === selectedFormat);
    });
}
// Claude 2026-12-27 (user, FT-1/FT-3): what visitors read. The Sheet title stays in video.title for search and orders.
function shownTitle(v) { return (v && (v.seo_title || v.title)) || ''; }
// Cards only (N1): without the collection words before the first colon, so neighbouring cards read differently
function cardTitle(v) {
    const full = shownTitle(v);
    const short = full.replace(/^[^:]{1,80}: /, '');
    return short.charAt(0).toUpperCase() + short.slice(1);
}
function escHtml(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`); }
function isVideoAsset(v) { return /\.(mp4|mov|m4v|webm)$/i.test((v.preview || '').split('?')[0]); }
const FORMAT_LABELS = { 'all assets': 'All Assets', 'jpeg (high res)': 'Photos', 'mp4 (high res)': 'Videos' };
function formatLabel(name) { return FORMAT_LABELS[String(name).trim().toLowerCase()] || name; }
// Automatically builds the buttons based on your Google Sheet Data
function generateAssetFormatBar() {
    const container = document.getElementById('assetsFormatBar');
    if (!container) return;
    // 1. Extract unique formats, preserving EXACT sheet casing
    const formatsMap = new Map();
    allVideos.forEach(video => {
        if (video.assetFormat && video.assetFormat.trim() !== "") {
            const rawString = video.assetFormat.trim();
            const lowerKey = rawString.toLowerCase();

            // This prevents duplicate buttons (Mp4 vs mp4) but keeps your exact casing
            if (!formatsMap.has(lowerKey)) {
                formatsMap.set(lowerKey, rawString);
            }
        }
    });
    // 2. Convert to array and sort alphabetically
    const sortedFormats = Array.from(formatsMap.values()).sort();
    // 3. Build the HTML string (DeepSeek 2026-12-21: counts filled by updateFilterCounts; data-name keeps the
    // label/active matching stable once the counts are added)
    let html = `<button onclick="filterByAssetFormat('All')" data-format="All" data-name="All Assets" class="asset-format-btn active border border-orange-500 text-orange-500 bg-black/40 px-4 py-2 rounded transition-colors cursor-pointer" data-count-el></button>`;
    // 4. Add the dynamic buttons exactly as they appear in the sheet
    sortedFormats.forEach(fmt => {
        html += `<button onclick="filterByAssetFormat('${fmt}')" data-format="${fmt}" data-name="${fmt}" class="asset-format-btn border border-gray-700 text-gray-400 bg-black/40 px-4 py-2 rounded hover:text-white hover:border-gray-500 transition-colors cursor-pointer" data-count-el></button>`;
    });
    // 5. Inject into the page
    container.innerHTML = html;
    const besideResults = document.getElementById('resultFormatBar');
    if (besideResults) besideResults.innerHTML = html;
    videoFormatName = formatsMap.get('mp4 (high res)') || null;
    if (videosFirst()) currentAssetFormat = videoFormatName;
    markFormatButtons();
    // Claude 2026-12-21: fill labels/counts now; the Catalog first view never runs filterVideos()
    if (typeof updateFilterCounts === 'function') updateFilterCounts();
}
// Handles the click and highlighting
function filterByAssetFormat(format) {
    currentAssetFormat = format;
    formatChosen = format !== videoFormatName;
    markFormatButtons();
    // DeepSeek 2026-12-21 (user): rebuild the chip counts for the newly chosen format and re-mark the active
    // selection, clearing it if it now has 0 rows. If no category is chosen (Catalog view), re-render catalog
    // totals with format-aware counts. Then re-filter the grid.
    if (selectedCategory !== null) {
        buildSubcategoryButtons(selectedCategory);
        // re-mark the active subcategory chip (it was rebuilt)
        document.querySelectorAll('.subcategory-btn').forEach(btn => {
            btn.classList.toggle('active', btn.getAttribute('data-name') === `${selectedSubcategory}`);
        });
    }
    if (selectedSubcategory) {
        const cnt = allVideos.filter(v => v.category === selectedCategory && v.subcategory === selectedSubcategory
            && matchesAssetFormat(v)).length;
        if (cnt === 0 && !videosFirst()) {
            selectedSubcategory = null;
            selectedSub = null;
            const subSection = document.getElementById('subSection');
            if (subSection) subSection.classList.add('hidden');
        } else {
            const catSubKey = `${selectedCategory}|${selectedSubcategory}`;
            buildSubButtons(catSubKey);
            // re-mark the active Sub chip (it was rebuilt)
            document.querySelectorAll('.sub-btn').forEach(btn => {
                btn.classList.toggle('active', btn.getAttribute('data-name') === `${selectedSub}`);
            });
        }
    }
    // CRITICAL FIX: Directly call your master rendering function!
    filterVideos();
}
// ===============================
// ---- SEARCH (Claude 2026-12-27, user, FT-4) ----
// Whole words in any order, best matches first. "cat" no longer finds "catering", "cake chocolate" finds chocolate cake.
// Fallbacks: beginnings of words (while typing), then assets with only some of the words, marked as "closest results".
const SEARCH_SKIP = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'in', 'on', 'at', 'to', 'for', 'with', 'by']);
// Same meaning in a search (both ways); the word the visitor typed is always ranked first
const SEARCH_SAME = [['cosmetics', 'makeup'], ['laptop', 'computer'], ['drone', 'aerial'], ['gym', 'fitness']];
const SEARCH_IRREGULAR = [['man', 'men'], ['woman', 'women'], ['child', 'children']];
// Action words in every form: clip titles say "Barista pours milk", visitors type "pouring". Only listed words,
// because a general rule would turn "dressing" into "dresses".
['pour', 'float', 'drift', 'swirl', 'splash', 'glow', 'ripple', 'glide', 'prepare', 'bubble', 'stir', 'drizzle', 'sprinkle'].forEach(w => {
    const stem = w.endsWith('e') ? w.slice(0, -1) : (w === 'stir' ? 'stirr' : w);
    SEARCH_IRREGULAR.push([w, w === 'splash' ? 'splashes' : w + 's', stem + 'ed', stem + 'ing']);
});
// Words that exist only in the tags: show these names first
const SEARCH_PREFER = { workout: [' sportswear ', ' activewear '] };
function wordForms(w) {
    const f = new Set([w, w + 's', w + 'es']);
    if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) f.add(w.slice(0, -1));
    if (w.length > 4 && w.endsWith('es')) f.add(w.slice(0, -2));
    if (w.length > 4 && w.endsWith('ies')) f.add(w.slice(0, -3) + 'y');
    if (w.length > 3 && w.endsWith('y')) f.add(w.slice(0, -1) + 'ies');
    if (w.length > 4 && w.endsWith('ves')) { f.add(w.slice(0, -3) + 'f'); f.add(w.slice(0, -3) + 'fe'); }   // leaves, knives
    if (w.length > 3 && w.endsWith('f')) f.add(w.slice(0, -1) + 'ves');
    if (w.length > 3 && w.endsWith('fe')) f.add(w.slice(0, -2) + 'ves');
    SEARCH_IRREGULAR.forEach(p => { if (p.includes(w)) p.forEach(x => f.add(x)); });
    return Array.from(f);
}
function sameWords(w) {
    const own = wordForms(w);
    return SEARCH_SAME.filter(p => p.some(x => own.includes(x))).flat().flatMap(wordForms).filter(x => !own.includes(x));
}
let searchState = { query: null, words: [], hits: null, exact: true };
function searchWords(text) {
    return String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}
function shortFileName(name) {
    let s = String(name || '').trim();
    s = s.replace(/\.[A-Za-z0-9]{2,5}$/i, '');
    s = s.replace(/^\d{8}_\d{3,6}_/i, '');
    s = s.replace(/_+(?:jpe?g|png|webp|mp4|mov|tiff?)(?:_+ups)?_*$/i, '');
    s = s.replace(/_\d{3,5}x\d{3,5}(?=_|$)/gi, '');
    return s.replace(/^[_ ]+|[_ ]+$/g, '');
}
function fileSearchText(v) {
    if (v._ft === undefined) {
        Object.defineProperty(v, '_ft', { value: ` ${searchWords(v.file).join(' ')} ` });
    }
    return v._ft;
}
function fileNameHits(query) {
    const words = searchWords(shortFileName(query));
    if (words.length < 2) return null;
    const joined = ` ${words.join(' ')} `;
    const prefix = ` ${words.join(' ')}`;
    const exact = new Map();
    const hits = new Map();
    for (const v of allVideos) {
        const line = fileSearchText(v);
        if (line.length <= 2) continue;
        if (line === joined) exact.set(v, 3);
        else if (line.includes(prefix)) hits.set(v, 3);
    }
    if (exact.size) return exact;
    return hits.size ? hits : null;
}
function searchTexts(v) {
    if (!v._st) {
        const line = (...parts) => ` ${searchWords(parts.join(' ')).join(' ')} `;
        const name = line(v.seo_title, v.sub);
        const main = name + line(v.description, v.category, v.subcategory);
        // not enumerable: the asset object itself stays as loaded
        Object.defineProperty(v, '_st', { value: [name, main, main + line(v.title, v.tags, v.id), line(v.title, v.id)] });
    }
    return v._st;
}
function runSearch(query) {
    if (searchState.query === query && searchState.count === allVideos.length) return searchState;
    let words = searchWords(query);
    const useful = words.filter(w => !SEARCH_SKIP.has(w));
    if (useful.length) words = useful;
    // FT-9: a full new collection name ("Juices & Soft Drinks") opens that collection's clips
    const named = words.length > 1 && Object.keys(shownNames).find(s => searchWords(shownNames[s]).join(' ') === words.join(' '));
    if (named) words = searchWords(named);
    const st = { query, count: allVideos.length, words, hits: null, exact: true };
    if (words.length) {
        const rawQuery = String(query || '').trim();
        const isFileId = /^\d{8}_\d{3,6}$/.test(rawQuery);
        const hasUnderscore = rawQuery.includes('_');
        if (hasUnderscore && !isFileId) {
            const fh = fileNameHits(rawQuery);
            if (fh) {
                st.hits = fh;
                st.exact = true;
                searchState = st;
                return st;
            }
        }
        // one word in its usual forms: cake, cakes / dishes, dish / berries, berry
        const own = words.map(wordForms);
        const forms = own.map((f, i) => f.concat(sameWords(words[i])));
        const hasSame = forms.some((f, i) => f.length > own[i].length);
        const prefer = words.flatMap(w => SEARCH_PREFER[w] || []);
        const whole = (text, i) => forms[i].some(f => text.includes(` ${f} `));
        const typed = (text, i) => own[i].some(f => text.includes(` ${f} `));
        const start = (text, i) => text.includes(` ${words[i]}`);
        const phrase = ` ${words.join(' ')} `;        // an old Sheet name or a File_ID, typed in full
        const collect = (test, field = 2) => {      // field 0 = names only
            const hits = new Map();
            let strong = false;
            for (const v of allVideos) {
                const t = searchTexts(v);
                if (!words.every((w, i) => test(t[field], i))) continue;
                let score = (words.every((w, i) => test(t[0], i)) || t[3].includes(phrase)) ? 3 : words.every((w, i) => test(t[1], i)) ? 2 : 1;
                const other = hasSame && !words.every((w, i) => typed(t[2], i));   // found by a similar word only
                if (score > 1 && !other) strong = true;
                if (other) score -= 0.5;
                if (prefer.some(p => t[0].includes(p))) score += 0.25;
                hits.set(v, score);
            }
            return { hits, strong };
        };
        let r = collect(whole);
        // nothing with the whole words: the visitor may still be typing
        if (!r.hits.size && words[words.length - 1].length > 2) r = collect((t, i) => whole(t, i) || (i === words.length - 1 && start(t, i)), 0);
        // a file name typed with spaces (Wedding Dresses V 17) also wins over matches found only in the tags
        const likeFileName = /(^|[\s-])[svw][\s-]?\d/i.test(rawQuery);
        if ((!r.hits.size || (likeFileName && !r.strong)) && !hasUnderscore && !isFileId && /\d/.test(rawQuery)) {
            const fh = fileNameHits(rawQuery);
            if (fh) {
                st.hits = fh;
                st.exact = true;
                searchState = st;
                return st;
            }
        }
        st.hits = r.hits;
        st.exact = r.strong;             // found only in the tags = related, not what was asked for
        if (!r.hits.size && words.length > 1) {
            const some = new Map();
            let top = 0;
            for (const v of allVideos) {
                const t = searchTexts(v);
                const n = words.filter((w, i) => whole(t[0], i)).length;   // titles only: descriptions gave odd matches
                if (n) { some.set(v, n); top = Math.max(top, n); }
            }
            some.forEach((n, v) => { if (n < top) some.delete(v); });
            st.hits = some;
        }
    }
    searchState = st;
    return st;
}
// N3 (user, 2026-12-27): best matches first; inside each match level photos and videos take turns.
// Found by name or by description = one level (many clips say it only in the description); found by tags = after that.
function mixPhotosAndVideos(list, hits) {
    const levels = new Map();
    const ranked = list.slice().sort((a, b) => hits.get(b) - hits.get(a));
    for (const v of ranked) {
        const score = Math.min(hits.get(v), 1.5);
        if (!levels.has(score)) levels.set(score, []);
        levels.get(score).push(v);
    }
    const out = [];
    Array.from(levels.keys()).sort((a, b) => b - a).forEach(score => {
        const group = levels.get(score);
        const firstIsVideo = isVideoAsset(group[0]);
        const a = group.filter(v => isVideoAsset(v) === firstIsVideo);
        const b = group.filter(v => isVideoAsset(v) !== firstIsVideo);
        for (let i = 0; i < Math.max(a.length, b.length); i++) {
            if (i < a.length) out.push(a[i]);
            if (i < b.length) out.push(b[i]);
        }
    });
    return out;
}
function currentSearch() { return (document.getElementById('searchInput')?.value || '').trim().toLowerCase(); }
// Line above the results when nothing (or only something related) was found, with the categories we do cover
function showSearchNote() {
    const note = document.getElementById('searchNote');
    if (!note) return;
    const s = searchState;
    const q = currentSearch();
    if (viewStep > 0 && filteredVideos.length && (!q || !s.words.length || (s.exact && s.hits.size))) {
        const where = q ? `for "${document.getElementById('searchInput').value.trim()}"` : 'here';
        const noVideos = videosFirst() && currentAssetFormat === 'All';
        const shape = shapeChosen && selectedFormat !== 'all' ? `${SHAPE_NAMES[selectedFormat] || selectedFormat} ` : '';
        const only = document.createElement('p');
        only.className = 'search-note-line';
        only.textContent = noVideos ? `No ${shape}videos ${where} yet. Showing photos:`
            : `No wide 16:9 ${assetWord().toLowerCase()} ${where} yet. Showing other shapes:`;
        note.replaceChildren(only);
        note.classList.remove('hidden');
        return;
    }
    if (!q || !s.words.length || (s.exact && s.hits.size)) { note.classList.add('hidden'); note.innerHTML = ''; return; }
    const line = document.createElement('p');
    line.className = 'search-note-line';
    const typedText = document.getElementById('searchInput').value.trim();
    const near = filteredVideos.length > 0;
    line.textContent = near ? `No exact match for "${typedText}". Closest results:` : `No match for "${typedText}". Browse our collections:`;
    const cats = document.createElement('div');
    cats.className = 'search-note-cats';
    const label = document.createElement('span');
    label.textContent = 'We cover:';
    if (near) cats.appendChild(label);
    Array.from(categories).sort().forEach(c => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = c;
        b.onclick = () => { document.getElementById('searchInput').value = ''; selectCategoryByName(c); goToResults(); };
        cats.appendChild(b);
    });
    note.replaceChildren(line, cats);
    note.classList.remove('hidden');
}
// Search button and Enter: bring the first results into view, below the fixed bars
function goToResults() {
    const target = document.getElementById('status-text');
    if (!target) return;
    let top = 0;
    ['nav', '#offerBanner'].forEach(sel => {
        const el = document.querySelector(sel);
        if (el && getComputedStyle(el).position === 'fixed' && el.offsetHeight) top = Math.max(top, el.getBoundingClientRect().bottom);
    });
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top: target.getBoundingClientRect().top + window.scrollY - top - 12, behavior: calm ? 'auto' : 'smooth' });
}
function submitSearch() {
    const input = document.getElementById('searchInput');
    if (!input.value.trim()) { input.focus(); return; }
    input.blur();          // closes the phone keyboard
    if (!allVideos.length) return;
    filterVideos();
    goToResults();
}
window.submitSearch = submitSearch;
// Links in older blog and social posts use names the site does not have (?cat=Biriyani, "Food Beverage").
// When a link matches no asset, look it up in data/old_links.json, then compare names ignoring upper/lower
// case (help site buttons write "Bokeh Gold Dots" for "Bokeh Gold dots"), and open the right place.
// Links that work are never touched, and other parameters (utm_...) stay in the address.
async function repairOldLink() {
    try {
        const url = new URL(window.location.href);
        const names = ['cat', 'sub', 'collection'];
        const old = names.map(n => (url.searchParams.get(n) || '').trim());
        if (!old[0]) return;
        const works = allVideos.some(v => v.category === old[0]
            && (!old[1] || v.subcategory === old[1]) && (!old[2] || v.sub === old[2]));
        if (works) return;
        const low = old.map(x => x.toLowerCase());
        let target = null;
        try {
            const res = await fetch('data/old_links.json', { cache: 'no-cache' });
            if (res.ok) target = (await res.json())[low.join('|')];
        } catch (e) { /* no list: still try the names below */ }
        if (!target) {
            const found = {};   // names that differ only by case: the one with the most assets wins
            allVideos.forEach(v => {
                const has = [v.category, v.subcategory, v.sub].map((x, i) => old[i] ? (x || '') : '');
                if (has.every((x, i) => x.trim().toLowerCase() === low[i])) {
                    const key = JSON.stringify(has);
                    found[key] = (found[key] || 0) + 1;
                }
            });
            const best = Object.keys(found).sort((a, b) => found[b] - found[a])[0];
            target = best && JSON.parse(best);
        }
        if (!target) return;
        names.forEach((n, i) => target[i] ? url.searchParams.set(n, target[i]) : url.searchParams.delete(n));
        window.history.replaceState({}, '', url);
    } catch (e) { /* the link then opens as before */ }
}
async function init() {
    console.log('🎬 Initializing Stockflow...');

    document.getElementById('status-text').innerHTML =
        '<span class="inline-block w-2 h-2 bg-orange-500 rounded-full animate-pulse mr-2"></span>Loading content...';

    // INSTANT PAINT: tiny static catalog (few KB) renders category tiles
    // immediately while the full asset data loads in the background.
    try {
        const c = await fetch('data/catalog.json', { cache: 'no-cache' });
        if (c.ok) {
            catalogData = await c.json();
            renderCatalog();
        }
    } catch (e) { /* no catalog yet, grid stays empty until data loads */ }

    try {
        await loadVideosFromSheet();

        allVideos.sort((a, b) => {
            if (a.featured && !b.featured) return -1;
            if (!a.featured && b.featured) return 1;
            return a.id.localeCompare(b.id);
        });

        buildCategoryButtons();
        generateAssetFormatBar();
        await repairOldLink();
        // Default view = Catalog (category tiles). Deep links still take over below.
        const urlParams0 = new URLSearchParams(window.location.search);
        const hasDeepLink = urlParams0.get('cat') || urlParams0.get('v') || urlParams0.get('collection') || urlParams0.get('sub');
        if (hasDeepLink) {
            filterVideos();
        } else {
            renderCatalog();
        }
        // --- DEEP LINKING: CATEGORIES, SUBCATEGORIES, COLLECTIONS & VIDEOS ---
        const urlParams = new URLSearchParams(window.location.search);
        const catToOpen = urlParams.get('cat');
        const subToOpen = urlParams.get('sub');
        const collectionToOpen = urlParams.get('collection');
        const videoIdToOpen = urlParams.get('v');

        // 1. Handle Category/Subcategory Deep Links
       if (catToOpen) {
            console.log("🔗 Category Deep Link:", catToOpen);
            selectedCategory = catToOpen;
            if (subToOpen) selectedSubcategory = subToOpen;

            // Re-build buttons to show the correct sub-row
            buildCategoryButtons();

            // Find the category button and click it safely (DeepSeek 8-A3: match data-name, not visible text,
            // which now carries a count)
            const catBtn = Array.from(document.querySelectorAll('.category-btn')).find(b => b.getAttribute('data-name') === catToOpen.trim());
            if (catBtn) {
                selectCategory(catToOpen, { currentTarget: catBtn });
            }

            if (subToOpen) {
                // Find the subcategory button using data-name (ignore the count text)
                const subBtn = Array.from(document.querySelectorAll('.subcategory-btn')).find(b => b.getAttribute('data-name') === subToOpen.trim());

                // Run IMMEDIATELY (no timeout) so the URL and videos don't break.
                // Pass the subBtn if found for the highlight, or null as a safe fallback.
                selectSubcategory(subToOpen, subBtn ? { currentTarget: subBtn } : null);
            }

            // 1b. Handle Collection Deep Links (third level)
            if (collectionToOpen) {
                console.log("🔗 Collection Deep Link:", collectionToOpen);
                const collBtn = Array.from(document.querySelectorAll('.sub-btn')).find(b => b.getAttribute('data-name') === collectionToOpen.trim());
                selectSub(collectionToOpen, collBtn ? { currentTarget: collBtn } : null);
            }
        }
        // 2. Handle Individual Video Deep Links
        if (videoIdToOpen) {
            const targetVideo = allVideos.find(v => v.id == videoIdToOpen);
            if (targetVideo) {
                console.log("🔗 Video Deep Link: Auto-opening", targetVideo.title);
                openModal(targetVideo);   // open instantly on a deep link (no delay)
            }
        }
        const featuredCount = allVideos.filter(v => v.featured).length;
        console.log(`✅ Loaded ${allVideos.length} Assets (${featuredCount} featured)`);

    } catch (error) {
        console.error('❌ Init error:', error);
        document.getElementById('status-text').innerHTML =
            `<span class="text-red-500 flex items-center gap-1.5"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="w-4 h-4"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" /></svg> Error loading Assets. Please refresh the page.</span>`;
        document.getElementById('video-grid').innerHTML = `
            <div class="col-span-full bg-red-50 p-8 rounded-xl">
                <h3 class="text-red-800 font-bold text-xl mb-3">Error Loading Assets</h3>
                <p class="text-red-600 mb-3">${error.message}</p>
                <p class="text-sm text-gray-600">Check browser console (F12) for details.</p>
            </div>
        `;
    }
}
// ---- CATALOG VIEW: instant category tiles (from tiny data/catalog.json) ----
// Painted BEFORE the asset data arrives, so visitors browse immediately.
let catalogData = null;
function buildCatalogFromVideos() {
    const map = new Map();
    allVideos.forEach(v => {
        if (!v.category) return;
        // DeepSeek 2026-12-21 (user): catalog counts follow the chosen format.
        if (!matchesAssetFormat(v)) return;
        if (!map.has(v.category)) map.set(v.category, { name: v.category, cover: v.thumbnail, count: 0 });
        const c = map.get(v.category);
        c.count++;
        if (v.featured && !c.hasFeaturedCover) { c.cover = v.thumbnail; c.hasFeaturedCover = true; }
    });
    return Array.from(map.values());
}
function renderCatalog() {
    const grid = document.getElementById('video-grid');
    document.getElementById('searchNote')?.classList.add('hidden');
    document.getElementById('resultFormatBar')?.classList.add('hidden');
    document.getElementById('resultShapeBar')?.classList.add('hidden');
    // DeepSeek 2026-12-21 (user): when a specific format is chosen the catalog tiles must show format-aware
    // counts, so rebuild from the live videos (the cached snapshot is used only for the 'All' view).
    // VF: usual covers, counts for the chosen format and shape; a photo-only category shows its photos
    const loaded = allVideos.length > 0;
    let data = (catalogData && catalogData.length) ? catalogData : buildCatalogFromVideos();
    const steps = viewSteps();
    if (loaded) {
        useStep(steps, 0);
        data = data.map(c => {
            for (const step of steps) {
                const n = allVideos.filter(v => v.category === c.name && inStep(v, step)).length;
                if (n) return { ...c, badge: step[0] === 'All' && videosFirst() ? stepLabel(n, step) : `${n.toLocaleString()} ${assetWord().toLowerCase()}` };
            }
            return null;
        }).filter(Boolean);
    }
    if (!data || !data.length) return false;
    grid.innerHTML = data.map(c => `
        <div class="group cursor-pointer" onclick="selectCategoryByName('${c.name.replace(/'/g, "\\'")}')">
            <div class="relative rounded-lg overflow-hidden border border-[#3A3F46] bg-[#2A2F36] transition-all duration-200 group-hover:-translate-y-1 group-hover:border-orange-500 group-hover:shadow-xl">
                <div class="relative aspect-[4/3] bg-[#0b0b0b] overflow-hidden">
                    <img src="${c.cover}" alt="${c.name} stock assets" loading="lazy" decoding="async"
                         class="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105">
                    ${loaded ? `<span class="absolute bottom-2 right-2 bg-black/70 text-white text-[11px] font-semibold px-2.5 py-1 rounded-md">${c.badge}</span>` : ''}
                </div>
                <div class="p-3">
                    <h3 class="text-[15px] font-bold text-gray-100">${c.name}</h3>
                    <p class="text-[12px] text-orange-500 font-semibold mt-0.5">Browse collection →</p>
                </div>
            </div>
        </div>`).join('');
    const lm = document.getElementById('loadMoreSection');
    if (lm) lm.classList.add('hidden');
    const total = loaded ? allVideos.length : data.reduce((s, c) => s + c.count, 0);
    const rc = document.getElementById('resultCount');
    if (rc) rc.textContent = `${total.toLocaleString()} Assets`;      // the whole library
    const st = document.getElementById('status-text');
    const shown = loaded ? allVideos.filter(v => inStep(v, steps[0])).length : total;
    const what = (loaded && selectedFormat !== 'all' ? `${SHAPE_NAMES[selectedFormat] || selectedFormat} ` : '') + (loaded ? assetWord().toLowerCase() : 'assets');
    if (st) st.innerHTML = `<span class="inline-block w-2 h-2 bg-orange-500 rounded-full mr-2"></span>Catalog, pick a category to explore ${shown.toLocaleString()} ${what}`;
    if (loaded) updateFilterCounts();
    return true;
}
function selectCategoryByName(name) {
    // DeepSeek 8-A3: match by data-name (the label now carries a count)
    const btn = Array.from(document.querySelectorAll('.category-btn')).find(b => b.getAttribute('data-name') === name.trim());
    selectCategory(name, btn ? { currentTarget: btn } : null);
}
window.selectCategoryByName = selectCategoryByName;

// FT-9: what visitors read for a collection; data-name, links and filters keep the Sheet name
let shownNames = {};
function shownCollection(sub) { return shownNames[sub] || sub; }
// Build the category/subcategory/sub indexes from allVideos (used by both load paths)
function indexVideos() {
    categories = new Set();
    subcategories = {};
    subs = {};
    shownNames = {};
    allVideos.forEach(video => {
        if (video.subName) shownNames[video.subcategory] = video.subName;
        if (!video.category) return;
        categories.add(video.category);
        if (!subcategories[video.category]) subcategories[video.category] = new Set();
        if (video.subcategory) subcategories[video.category].add(video.subcategory);
        const catSubKey = `${video.category}|${video.subcategory}`;
        if (!subs[catSubKey]) subs[catSubKey] = new Set();
        if (video.sub) subs[catSubKey].add(video.sub);
    });
}
async function loadVideosFromSheet() {
    allVideos = [];

    // LIVE CHECK: ?live=1 reads the Google Sheet directly (slower), so new rows can be checked
    // right after they are pasted, before the gallery/snapshot is rebuilt and published.
    const liveSheet = new URLSearchParams(location.search).get('live') === '1';
    if (liveSheet) console.log('🟢 Live mode (?live=1): reading the Google Sheet directly, skipping the snapshot');

    // FAST PATH: static snapshot published with the site (same-origin CDN, gzipped,
    // ~5x smaller than the sheet CSV export). cache:'no-cache' revalidates via ETag,
    // so visitors always get fresh data right after a publish, at 304-speed otherwise.
    if (!liveSheet) try {
        const snap = await fetch('data/assets.json', { cache: 'no-cache' });
        if (snap.ok) {
            const data = await snap.json();
            if (Array.isArray(data) && data.length > 0) {
                allVideos = data;
                indexVideos();
                console.log(`⚡ Loaded ${allVideos.length} assets from static snapshot`);
                return;
            }
        }
    } catch (e) {
        console.warn('⚠️ Static snapshot unavailable, falling back to Sheet CSV:', e);
    }

    const csvUrl = CONFIG.SHEET_CSV_URL;

    console.log('📡 Fetching from:', csvUrl);

    try {
        const response = await fetch(csvUrl);
        if (!response.ok) throw new Error('Failed to fetch sheet: HTTP ' + response.status);

        const csvText = await response.text();
        console.log('📄 CSV received, length:', csvText.length);

        if (!csvText || csvText.trim().length === 0) {
            throw new Error('Sheet returned empty data');
        }

        const rows = parseCSV(csvText);
        console.log('📊 Parsed rows:', rows.length);

        if (rows.length < 2) {
            throw new Error('Sheet has no data rows');
        }

        console.log('📋 Column count:', rows[0].length);

        const hasFeaturedColumn = rows[0].length >= 15;
        console.log('⭐ Has Featured column:', hasFeaturedColumn);

        for (let i = 1; i < rows.length; i++) {
            const row = rows[i];
            const hrFileName = (row[12] || '').toString().trim();
            const formatMatch = hrFileName.match(/_([^_]+)_\.[a-z0-9]+$/i);
            const technicalExtension = formatMatch ? formatMatch[1] : "";

            const video = {
                id: (row[0] || '').toString().trim(),
                title: (row[1] || '').toString().trim(),
                file: shortFileName(hrFileName),
                category: (row[2] || '').toString().trim(),
                subcategory: (row[3] || '').toString().trim(),
                sub: (row[4] || '').toString().trim(),
                description: (row[5] || '').toString().trim(),
                thumbnail: (row[6] || '').toString().trim(),
                preview: (row[7] || '').toString().trim(),
                price: parseFloat(row[8]) || 1,
                format: (row[9] || '16:9').toString().trim(),
                resolution: (row[10] || '').toString().trim(),
                tags: (row[11] || '').toString().trim(),
                featured: hasFeaturedColumn ? (row[14] === 'TRUE' || row[14] === 'true' || row[14] === true) : false,
                fileFormat: technicalExtension,
                assetFormat: (row[20] || '').toString().trim()
            };

            if (video.id && video.title && video.thumbnail && video.preview) {
                allVideos.push(video);

                if (video.category) {
                    categories.add(video.category);

                    if (!subcategories[video.category]) {
                        subcategories[video.category] = new Set();
                    }
                    if (video.subcategory) {
                        subcategories[video.category].add(video.subcategory);
                    }

                    const catSubKey = `${video.category}|${video.subcategory}`;
                    if (!subs[catSubKey]) {
                        subs[catSubKey] = new Set();
                    }
                    if (video.sub) {
                        subs[catSubKey].add(video.sub);
                    }
                }
            }
        }

        if (allVideos.length === 0) {
            throw new Error('No valid Assets found in sheet');
        }

        console.log(`✅ Successfully loaded ${allVideos.length} Assets`);

    } catch (error) {
        console.error('❌ Error loading Assets:', error);
        throw error;
    }
}
function parseCSV(text) {
    const rows = [];
    let currentRow = [];
    let currentCell = '';
    let insideQuotes = false;

    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        const nextChar = text[i + 1];

        if (char === '"') {
            if (insideQuotes && nextChar === '"') {
                currentCell += '"';
                i++;
            } else {
                insideQuotes = !insideQuotes;
            }
        } else if (char === ',' && !insideQuotes) {
            currentRow.push(currentCell.trim());
            currentCell = '';
        } else if ((char === '\n' || char === '\r') && !insideQuotes) {
            if (char === '\r' && nextChar === '\n') i++;
            if (currentCell || currentRow.length > 0) {
                currentRow.push(currentCell.trim());
                rows.push(currentRow);
                currentRow = [];
                currentCell = '';
            }
        } else {
            currentCell += char;
        }
    }

    if (currentCell || currentRow.length > 0) {
        currentRow.push(currentCell.trim());
        rows.push(currentRow);
    }

    return rows;
}
function buildCategoryButtons() {
    const container = document.getElementById('categoryButtons');
    container.innerHTML = '';

    const catalogBtn = document.createElement('button');
    catalogBtn.setAttribute('data-name', 'Catalog');
    catalogBtn.className = 'category-btn active px-4 py-2 rounded-lg text-sm font-medium transition shadow-sm';
    catalogBtn.innerHTML = `<span class="flex items-center gap-1.5"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="w-4 h-4 text-orange-500"><path stroke-linecap="round" stroke-linejoin="round" d="M3.75 6A2.25 2.25 0 016 3.75h2.25A2.25 2.25 0 0110.5 6v2.25a2.25 2.25 0 01-2.25 2.25H6a2.25 2.25 0 01-2.25-2.25V6zM3.75 15.75A2.25 2.25 0 016 13.5h2.25a2.25 2.25 0 012.25 2.25V18a2.25 2.25 0 01-2.25 2.25H6A2.25 2.25 0 013.75 18v-2.25zM13.5 6a2.25 2.25 0 012.25-2.25H18A2.25 2.25 0 0120.25 6v2.25A2.25 2.25 0 0118 10.5h-2.25a2.25 2.25 0 01-2.25-2.25V6zM13.5 15.75a2.25 2.25 0 012.25-2.25H18a2.25 2.25 0 012.25 2.25V18A2.25 2.25 0 0118 20.25h-2.25A2.25 2.25 0 0113.5 18v-2.25z" /></svg> Catalog</span>`;
    catalogBtn.onclick = (e) => selectCategory(null, e);
    container.appendChild(catalogBtn);

    const sortedCategories = Array.from(categories).sort();
    sortedCategories.forEach(cat => {
        const btn = document.createElement('button');
        btn.setAttribute('data-name', cat);
        btn.className = 'category-btn px-4 py-2 rounded-lg text-sm font-medium transition shadow-sm';
        btn.textContent = cat;
        btn.onclick = (e) => selectCategory(cat, e);

        container.appendChild(btn);
    });
}
function selectCategory(category, e) {
    const newUrl = new URL(window.location.href);
    if (category) {
        newUrl.searchParams.set('cat', category);
        newUrl.searchParams.delete('sub');
        newUrl.searchParams.delete('collection');
    } else {
        newUrl.searchParams.delete('cat');
        newUrl.searchParams.delete('sub');
        newUrl.searchParams.delete('collection');
    }
    window.history.pushState({}, '', newUrl);
    selectedCategory = category;
    selectedSubcategory = null;
    selectedSub = null;
    document.querySelectorAll('.category-btn').forEach(btn => btn.classList.remove('active'));

    const evt = e || window.event;
    if (evt && (evt.currentTarget || evt.target)) {
        const targetBtn = evt.currentTarget || evt.target;
        targetBtn.classList.add('active');
    }

    const subSection = document.getElementById('subcategorySection');
    const subSubSection = document.getElementById('subSection');

    if (category === null) {
        if (subSection) subSection.classList.add('hidden');
        if (subSubSection) subSubSection.classList.add('hidden');
    } else if (subcategories[category] && subcategories[category].size > 0) {
        buildSubcategoryButtons(category);
        if (subSection) subSection.classList.remove('hidden');
    } else {
        if (subSection) subSection.classList.add('hidden');
    }

    if (subSubSection) {
        subSubSection.classList.add('hidden');
    }

    if (category === null) {
        renderCatalog();          // Catalog button -> back to category tiles
    } else {
        filterVideos();
    }
}
function buildSubcategoryButtons(category) {
    const container = document.getElementById('subcategoryButtons');
    const title = document.getElementById('subcategoryTitle');

    container.innerHTML = '';
    title.textContent = `${category} Types`;

    const sortedSubs = Array.from(subcategories[category]).sort((a, b) => shownCollection(a) < shownCollection(b) ? -1 : 1);
    sortedSubs.forEach(sub => {
        // DeepSeek 2026-12-21 (user): count only rows in the chosen format; hide chips with 0 in it.
        const count = allVideos.filter(v => v.category === category && v.subcategory === sub && matchesAssetFormat(v)).length;
        if (count === 0 && !videosFirst()) return;

        const btn = document.createElement('button');
        btn.setAttribute('data-name', sub);
        btn.className = 'subcategory-btn px-3 py-1.5 rounded-lg text-xs font-medium transition shadow-sm';
        btn.textContent = `${shownCollection(sub)} (${count})`;
        btn.onclick = (e) => selectSubcategory(sub, e);

        container.appendChild(btn);
    });
}
function selectSubcategory(subcategory, e) {
    const newUrl = new URL(window.location.href);
    newUrl.searchParams.set('sub', subcategory);
    newUrl.searchParams.delete('collection');
    window.history.pushState({}, '', newUrl);

    selectedSubcategory = subcategory;
    selectedSub = null;
    document.querySelectorAll('.subcategory-btn').forEach(btn => btn.classList.remove('active'));

    const evt = e || window.event;
    if (evt && (evt.currentTarget || evt.target)) {
        const targetBtn = evt.currentTarget || evt.target;
        targetBtn.classList.add('active');
    }

    const catSubKey = `${selectedCategory}|${subcategory}`;
    const subSection = document.getElementById('subSection');

    if (subs[catSubKey] && subs[catSubKey].size > 0) {
        buildSubButtons(catSubKey);
        subSection.classList.remove('hidden');
    } else {
        subSection.classList.add('hidden');
    }

    filterVideos();
}
function buildSubButtons(catSubKey) {
    const container = document.getElementById('subButtons');
    if (!container) return;

    container.innerHTML = '';

    const sortedSubs = Array.from(subs[catSubKey]).sort();
    sortedSubs.forEach(sub => {
        // DeepSeek 2026-12-21 (user): show the count in the chosen format and hide 0-count subs, matching the
        // sub within selectedCategory + selectedSubcategory exactly as filterVideos() does.
        const count = allVideos.filter(v => v.category === selectedCategory && v.subcategory === selectedSubcategory
            && v.sub === sub && matchesAssetFormat(v)).length;
        if (count === 0 && !videosFirst()) return;

        const btn = document.createElement('button');
        btn.setAttribute('data-name', sub);
        btn.className = 'sub-btn px-3 py-1.5 rounded-lg text-xs font-medium transition shadow-sm bg-black/40 text-gray-400 border border-gray-700 hover:text-white';
        btn.textContent = `${sub} (${count})`;
        btn.onclick = (e) => selectSub(sub, e);
        container.appendChild(btn);
    });
}
function selectSub(sub, e) {
    selectedSub = sub;

    // Update URL with collection parameter for deep linking
    const newUrl = new URL(window.location.href);
    if (sub) {
        newUrl.searchParams.set('collection', sub);
    } else {
        newUrl.searchParams.delete('collection');
    }
    window.history.pushState({}, '', newUrl);

    document.querySelectorAll('.sub-btn').forEach(btn => {
        btn.classList.remove('active');
    });

    const evt = e || window.event;
    if (evt && (evt.currentTarget || evt.target)) {
        const targetBtn = evt.currentTarget || evt.target;
        targetBtn.classList.add('active');
    }

    filterVideos();
}
// DeepSeek 2026-12-21 (user): All matches every asset; otherwise a case-insensitive compare of the asset's
// format against the chosen All / Jpeg (High Res) / Mp4 (High Res) filter. Used everywhere a count or a row
// must respect the chosen format, so chip / Sub / catalog counts follow the filter.
function matchesAssetFormat(v) {
    if (currentAssetFormat === 'All') return true;
    return ((v.assetFormat || '').trim().toUpperCase() === (currentAssetFormat || '').toUpperCase());
}
function filterVideos() {
    const searchTerm = currentSearch();
    const search = searchTerm ? runSearch(searchTerm) : null;

    // VF: home without a search = the category tiles, whatever format is chosen
    if (selectedCategory === null && !searchTerm && renderCatalog()) return;
    // VF: nothing here in the default format and shape: widen step by step instead of an empty page
    const steps = viewSteps();
    const found = steps.map(() => false);
    for (const v of allVideos) {
        if (selectedCategory !== null && v.category !== selectedCategory) continue;
        if (selectedSubcategory && v.subcategory !== selectedSubcategory) continue;
        if (selectedSub && v.sub !== selectedSub) continue;
        if (search && search.hits && !search.hits.has(v)) continue;
        steps.forEach((step, i) => { if (!found[i] && inStep(v, step)) found[i] = true; });
        if (found[0]) break;
    }
    useStep(steps, Math.max(0, found.indexOf(true)));

    filteredVideos = allVideos.filter(video => {
        // No category picked: show featured only, EXCEPT when searching,
        // a search from the Catalog view must cover the whole library.
        if (selectedCategory === null && !searchTerm) {
            const hasFeatured = allVideos.some(v => v.featured);
            if (hasFeatured && !video.featured) return false;
        }

        if (selectedCategory !== null && video.category !== selectedCategory) return false;
        if (selectedSubcategory && video.subcategory !== selectedSubcategory) return false;
        if (selectedSub && video.sub !== selectedSub) return false;
        if (selectedFormat !== 'all' && video.format !== selectedFormat) return false;

        if (!matchesAssetFormat(video)) return false;

        if (search && search.hits && !search.hits.has(video)) return false;

        return true;
    });
    if (search && search.hits) filteredVideos = mixPhotosAndVideos(filteredVideos, search.hits);
    document.getElementById('resultFormatBar')?.classList.toggle('hidden', !searchTerm || (search.hits && !search.hits.size));
    document.getElementById('resultShapeBar')?.classList.toggle('hidden', !searchTerm || (search.hits && !search.hits.size));

    currentLoadIndex = 0;
    displayedVideos = [];
    document.getElementById('video-grid').innerHTML = '';

    loadMore();

    document.getElementById('resultCount').textContent = `${filteredVideos.length.toLocaleString()} ${assetWord()}`;

    const statusEl = document.getElementById('status-text');
    if (filteredVideos.length === 0) {
        statusEl.innerHTML = `<span class="text-gray-400 flex items-center gap-1.5"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="w-4 h-4"><path stroke-linecap="round" stroke-linejoin="round" d="M3.75 9.776c.112-.017.227-.026.344-.026h15.812c.117 0 .232.009.344.026m-16.5 0a2.25 2.25 0 00-1.883 2.542l.857 6a2.25 2.25 0 002.227 1.932H19.05a2.25 2.25 0 002.227-1.932l.857-6a2.25 2.25 0 00-1.883-2.542m-16.5 0V6A2.25 2.25 0 016 3.75h3.879a1.5 1.5 0 011.06.44l2.122 2.12a1.5 1.5 0 001.06.44H18A2.25 2.25 0 0120.25 9v.776" /></svg> No Assets match your filters</span>`;
    } else {
        // THE FIX: Removed the duplicate } else { that was right here!
        statusEl.innerHTML = `<span class="inline-block w-2 h-2 bg-orange-500 rounded-full mr-2"></span>${displayedVideos.length} of ${filteredVideos.length} ${assetWord().toLowerCase()} loaded`;
    }
    showSearchNote();
    updateFilterCounts();
}
// DeepSeek batch 8-A3 (user): show the number of assets on EVERY filter button. The count on each button is
// "what you would get if you clicked it" - rows matching all current filters EXCEPT that button's own group.
// Groups: asset format, category, subcategory, sub (Types), aspect (v.format), search text. Counts span the
// whole library (the "featured only" rule is NOT applied). Labels are written from data-name so the active
// matching stays correct once a count is present. Catalog / aspect buttons keep an icon and get a count span.
// VF: each number is what the visitor gets after clicking, including the widening above ("16 photos" = no videos there).
function updateFilterCounts() {
    const st = currentSearch();
    const hits = st ? runSearch(st).hits : null;
    const pickedCat = v => selectedCategory === null || v.category === selectedCategory;
    const pickedSubcat = v => !selectedSubcategory || v.subcategory === selectedSubcategory;
    const pickedSub = v => !selectedSub || v.sub === selectedSub;
    const inSearch = hits ? allVideos.filter(v => hits.has(v)) : allVideos;
    const inCat = inSearch.filter(pickedCat);
    const inSubcat = inCat.filter(pickedSubcat);
    const here = inSubcat.filter(pickedSub);

    const steps = viewSteps();
    // rows per name and step, in one pass
    function tally(rows, key) {
        const out = new Map();
        for (const v of rows) {
            const k = key(v);
            if (!out.has(k)) out.set(k, steps.map(() => 0));
            const n = out.get(k);
            for (let i = 0; i < steps.length; i++) if (inStep(v, steps[i])) n[i]++;
        }
        return out;
    }
    const best = n => {
        const i = n ? n.findIndex(x => x > 0) : -1;
        return i < 0 ? '0' : stepLabel(n[i], steps[i]);
    };
    const first = (rows, list) => {
        for (const step of list) {
            const n = rows.filter(v => inStep(v, step)).length;
            if (n) return stepLabel(n, step);
        }
        return '0';
    };

    // 1. Assets format bar buttons
    const shapes = shapeChosen ? [selectedFormat] : [DEFAULT_SHAPE, 'all'];
    document.querySelectorAll('.asset-format-btn[data-name]').forEach(btn => {
        const nm = btn.getAttribute('data-name');
        const f = btn.getAttribute('data-format');
        const n = shapes.map(x => here.filter(v => inStep(v, [f, x])).length).find(x => x > 0) || 0;
        btn.textContent = `${formatLabel(nm)} (${n.toLocaleString()})`;
    });
    // 2. Category buttons (+ Catalog = total)
    const cats = tally(inSearch, v => v.category);
    const everything = tally(inSearch, () => 'x').get('x');
    document.querySelectorAll('.category-btn[data-name]').forEach(btn => {
        const nm = btn.getAttribute('data-name');
        const c = best(nm === 'Catalog' ? everything : cats.get(nm));
        // keep the Catalog icon: the .flex span holds svg + the count go in the span
        const flex = btn.querySelector('span.flex');
        if (flex) {
            let sc = flex.querySelector('.btn-count');
            if (!sc) { sc = document.createElement('span'); sc.className = 'btn-count'; flex.appendChild(sc); }
            sc.textContent = ` (${c})`;
        } else btn.textContent = `${nm} (${c})`;
        if (nm !== 'Catalog') btn.style.display = (c === '0' && nm !== selectedCategory) ? 'none' : '';
    });
    // 3. Subcategory chips and 4. Sub (Types) chips (hide 0 except active)
    const chips = (selector, counts, active) => document.querySelectorAll(selector).forEach(btn => {
        const nm = btn.getAttribute('data-name');
        const c = best(counts.get(nm));
        btn.style.display = (c === '0' && nm !== active) ? 'none' : '';
        btn.textContent = `${selector.startsWith('.subcategory') ? shownCollection(nm) : nm} (${c})`;
    });
    chips('.subcategory-btn[data-name]', tally(inCat, v => v.subcategory), selectedSubcategory);
    chips('.sub-btn[data-name]', tally(inSubcat, v => v.sub), selectedSub);
    // 5. Aspect buttons (static in index.html; keep the icon, show count in .btn-count)
    const f = steps[0][0];
    const otherShapes = here.some(v => inStep(v, [f, 'all']));
    document.querySelectorAll('.format-btn[data-name]').forEach(btn => {
        const nm = btn.getAttribute('data-name');
        const list = [[f, nm]];
        // 16:9 is the default: it shows other video shapes before photos, so its own number is then 0
        if (videosFirst() && !(nm === DEFAULT_SHAPE && otherShapes)) list.push(['All', nm]);
        const sc = btn.querySelector('.btn-count');
        const label = first(here, list);
        // the row beside the results stays on one line: the note above it already says these are photos
        if (sc) sc.textContent = ` (${btn.closest('#resultShapeBar') ? label.replace(/ photos$/, '') : label})`;
    });
}
function filterByFormat(format, e) {
    selectedFormat = format;
    shapeChosen = format !== DEFAULT_SHAPE;
    markFormatButtons();

    filterVideos();
}
function loadMore() {
    const grid = document.getElementById('video-grid');
    const loadMoreBtn = document.getElementById('loadMoreSection');

    const endIndex = Math.min(currentLoadIndex + CONFIG.ITEMS_PER_LOAD, filteredVideos.length);
    const videosToLoad = filteredVideos.slice(currentLoadIndex, endIndex);

    videosToLoad.forEach(video => {
        const card = createVideoCard(video);
        grid.appendChild(card);
        displayedVideos.push(video);
    });

    currentLoadIndex = endIndex;

    if (currentLoadIndex < filteredVideos.length) {
        loadMoreBtn.classList.remove('hidden');
    } else {
        loadMoreBtn.classList.add('hidden');
    }

    document.getElementById('status-text').innerHTML =
        `<span class="inline-block w-2 h-2 bg-orange-500 rounded-full mr-2"></span>${displayedVideos.length} of ${filteredVideos.length} ${assetWord().toLowerCase()} loaded`;
}
function createVideoCard(video) {
    // Gallery-style card: dark tile, object-cover image, orange accents, quick lazy load.
    // Click still opens the buy/preview modal (storefront behaviour unchanged).
    const card = document.createElement('div');
    card.className = 'group cursor-pointer';
    card.onclick = () => openModal(video);
    const isVideo = isVideoAsset(video);
    const title = escHtml(shownTitle(video));
    const fmtBadge = video.format
        ? `<span class="absolute top-2 left-2 bg-black/70 text-white px-2 py-0.5 rounded text-[11px] font-medium">${video.format}</span>`
        : '';
    const playBadge = isVideo
        ? `<span class="absolute bottom-2 left-2 bg-black/70 text-white px-2 py-0.5 rounded text-[11px] font-medium">▶︎ Video${video.len ? ` · ${escHtml(video.len)}` : ''}</span>`
        : '';
    const ext = video.fileFormat
        ? `<span class="ml-1.5 text-[10px] text-gray-500 uppercase">${video.fileFormat}</span>`
        : '';
    card.innerHTML = `
        <div class="relative rounded-lg overflow-hidden border border-[#3A3F46] bg-[#2A2F36] transition-all duration-200 group-hover:-translate-y-1 group-hover:border-orange-500 group-hover:shadow-xl">
            <div class="relative aspect-[4/3] bg-[#0b0b0b] overflow-hidden">
                ${fmtBadge}${playBadge}
                <img src="${video.thumbnail}" alt="${title}" loading="lazy" decoding="async"
                     class="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105">
                <span class="absolute top-2 right-2 bg-orange-500 text-white text-[11px] font-bold px-2.5 py-1 rounded-md shadow opacity-95 group-hover:opacity-100">License</span>
            </div>
            <div class="p-2.5">
                <h3 class="text-[13px] font-semibold text-gray-100 leading-snug line-clamp-3 sm:line-clamp-2" title="${title}">${escHtml(cardTitle(video))}</h3>
                <div class="flex items-center justify-between mt-1.5">
                    <span class="text-[11.5px] text-gray-400">${video.resolution || ''}${ext}</span>
                    <span class="text-orange-500 font-bold text-sm">$${video.price}</span>
                </div>
            </div>
        </div>
    `;
    return card;
}
window.init = init;
window.filterVideos = filterVideos;
window.filterByFormat = filterByFormat;
window.loadMore = loadMore;
// --- MODAL TRIGGER ---
function openModal(video) {
    window.currentVideo = video;
    if (typeof window.showPreviewModal === 'function') {
        window.showPreviewModal(video);
    } else {
        console.log("Opening modal for:", video.title, "Format:", video.fileFormat);
    }
}
window.openModal = openModal;
// ---- NOTIFICATION SYSTEM ----
function showNotification(message, type = 'success') {
    const toast = document.getElementById('notification');
    const msgEl = document.getElementById('notificationMessage');

    if (!toast || !msgEl) {
        console.log(`Notification (${type}): ${message}`);
        return;
    }
    msgEl.textContent = message;

    if (type === 'error') {
        toast.style.backgroundColor = '#EF4444';
    } else if (type === 'info') {
        toast.style.backgroundColor = '#3B82F6';
    } else {
        toast.style.backgroundColor = '#F97316';
    }
    toast.style.display = 'block';
    toast.classList.remove('hidden');
    setTimeout(() => {
        toast.style.display = 'none';
        toast.classList.add('hidden');
    }, 4000);
}
window.showNotification = showNotification;
