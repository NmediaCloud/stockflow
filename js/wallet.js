// ============================================
// wallet.js - Updated with duplicate purchase check (no price in messages)
// ============================================

let currentUser = {
    email: null,
    wallet: 0,
    isLoggedIn: false,
    purchases: [] // Track user's purchased videos
};

// Apps Script endpoints cold-start and occasionally drop a request. Retry a
// couple of times with short backoff so a transient blip doesn't surface as a
// "wallet error" or wipe a known-good balance to $0.
async function apiFetch(url, tries = 3) {
    let lastErr;
    for (let i = 0; i < tries; i++) {
        try {
            const r = await fetch(url);
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r;
        } catch (e) {
            lastErr = e;
            if (i < tries - 1) await new Promise(res => setTimeout(res, 500 * (i + 1)));
        }
    }
    throw lastErr;
}

// ---- SESSION CACHE ----
// Every gallery page is its own static HTML file, so navigating re-runs this
// script and (previously) re-hit the Apps Script API for the wallet on EVERY
// page, a query storm that Google throttles, which then read back as $0 and
// broke purchases. We now cache the session in localStorage: each page shows
// the wallet INSTANTLY from cache with zero API calls, and only revalidates
// occasionally / at purchase time. Pages stay static → no SEO impact.
const SF_SESSION_KEY = 'sf_session_v2';
const SF_OLD_SESSION_KEY = 'sf_session_v1';
const SF_SESSION_TTL = 10 * 60 * 1000;
const SF_DL_POLL_MS = 4000;
const SF_DL_MAX_MS = 3 * 60 * 1000;

try { localStorage.removeItem(SF_OLD_SESSION_KEY); } catch (e) {}

function sfEscapeHtml(s) {
    return String(s === null || s === undefined ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function sfUuid() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
        const r = Math.random() * 16 | 0;
        const v = c === 'x' ? r : (r & 0x3 | 0x8);
        return v.toString(16);
    });
}

async function shopCall(action, data, _retried) {
    if (typeof window.getShopToken !== 'function') {
        throw new Error('Please refresh the page and sign in again.');
    }
    const idToken = await window.getShopToken(!!_retried);
    if (!idToken) {
        return { success: false, code: 'BAD_TOKEN', error: 'Please sign in first.' };
    }
    const payload = Object.assign({ api: 2, action: action, idToken: idToken }, data || {});
    const retryReads = (action === 'getUser' || action === 'getPurchases' || action === 'getDownload' || action === 'createUser');
    const maxTries = retryReads ? 3 : 1;
    let lastErr;
    for (let i = 0; i < maxTries; i++) {
        try {
            const res = await fetch(CONFIG.API_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'text/plain' },
                body: JSON.stringify(payload)
            });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const out = await res.json();
            if (out && out.code === 'BAD_TOKEN' && !_retried) {
                return shopCall(action, data, true);
            }
            return out;
        } catch (err) {
            lastErr = err;
            if (i < maxTries - 1) await new Promise(r => setTimeout(r, 500 * (i + 1)));
        }
    }
    throw lastErr;
}
window.shopCall = shopCall;

function showEmailVerifyPrompt() {
    let modal = document.getElementById('verifyEmailModal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'verifyEmailModal';
        modal.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.7);display:flex;align-items:center;justify-content:center;z-index:11020;';
        modal.innerHTML = `<div style="position:relative;background:#1F2933;color:#F3F4F6;border:2px solid #F97316;border-radius:12px;padding:24px;max-width:420px;margin:16px;text-align:center;">
            <button type="button" id="sfCloseVerify" aria-label="Close" style="position:absolute;top:8px;right:10px;background:transparent;color:#9CA3AF;border:0;font-size:22px;cursor:pointer;">&times;</button>
            <p style="margin:8px 0 12px;font-size:15px;line-height:1.5;">Please confirm your email address first. We can send the link again.</p>
            <p id="sfVerifyStatus" style="margin:0 0 14px;font-size:13px;color:#A0400C;"></p>
            <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;">
                <button type="button" id="sfResendVerify" style="background:#F97316;color:#fff;border:0;padding:10px 16px;border-radius:8px;font-weight:600;cursor:pointer;">Send again</button>
                <button type="button" id="sfConfirmedVerify" style="background:#374151;color:#fff;border:0;padding:10px 16px;border-radius:8px;font-weight:600;cursor:pointer;">I have confirmed it</button>
            </div>
        </div>`;
        document.body.appendChild(modal);
        const closeBtn = document.getElementById('sfCloseVerify');
        if (closeBtn) closeBtn.onclick = () => { modal.style.display = 'none'; };
        const resendBtn = document.getElementById('sfResendVerify');
        if (resendBtn) resendBtn.onclick = () => {
            if (typeof window.sendVerificationAgain === 'function') window.sendVerificationAgain();
        };
        const confBtn = document.getElementById('sfConfirmedVerify');
        if (confBtn) confBtn.onclick = async () => {
            const statusEl = document.getElementById('sfVerifyStatus');
            if (typeof window.reloadShopAccount === 'function') {
                const ok = await window.reloadShopAccount();
                if (ok) { modal.remove(); }
                else if (statusEl) { statusEl.textContent = 'We cannot see the confirmation yet. Please open the link in the email first.'; }
            }
        };
    }
    modal.style.display = 'flex';
}

function clearShopAccount() {
    clearSession();
    currentUser = { email: null, wallet: 0, isLoggedIn: false, purchases: [] };
    updateWalletDisplay();
}
window.clearShopAccount = clearShopAccount;

function saveSession() {
    try {
        if (!currentUser.isLoggedIn || !currentUser.email) return;
        const cleanPurchases = (currentUser.purchases || []).map(p => ({
            id: p.id, videoId: p.videoId, title: p.title, amount: p.amount, date: p.date
        }));
        localStorage.setItem(SF_SESSION_KEY, JSON.stringify({
            email: currentUser.email,
            wallet: currentUser.wallet,
            purchases: cleanPurchases,
            t: Date.now()
        }));
        localStorage.removeItem(SF_OLD_SESSION_KEY);
    } catch (e) {}
}
function readSession() {
    try {
        const s = JSON.parse(localStorage.getItem(SF_SESSION_KEY) || 'null');
        if (s && s.email) return s;
    } catch (e) {}
    return null;
}
function sessionFresh(email) {
    const s = readSession();
    return !!(s && s.email === email && (Date.now() - s.t) < SF_SESSION_TTL);
}
function restoreSession() {
    const s = readSession();
    if (!s) return false;
    currentUser.email = s.email;
    currentUser.wallet = typeof s.wallet === 'number' ? s.wallet : 0;
    currentUser.purchases = Array.isArray(s.purchases) ? s.purchases.map(p => ({
        id: p.id, videoId: p.videoId, title: p.title, amount: p.amount, date: p.date
    })) : [];
    currentUser.isLoggedIn = true;
    return true;
}
function clearSession() {
    try {
        localStorage.removeItem(SF_SESSION_KEY);
        localStorage.removeItem(SF_OLD_SESSION_KEY);
    } catch (e) {}
}

// ---- DISPLAY ----

function updateWalletDisplay() {
    const loginButton = document.getElementById('loginButton');
    const walletDisplay = document.getElementById('walletDisplay');
    const walletAmount = document.getElementById('walletAmount');
    const userEmailDisplay = document.getElementById('userEmailDisplay');
    if (!loginButton || !walletDisplay) return;   // header not on this page

    if (currentUser.isLoggedIn) {
        loginButton.style.display = 'none';
        walletDisplay.style.display = 'block';
        if (walletAmount) walletAmount.textContent = '$' + Number(currentUser.wallet || 0).toFixed(2);
        if (userEmailDisplay) userEmailDisplay.textContent = currentUser.email || '';
    } else {
        loginButton.style.display = 'block';
        walletDisplay.style.display = 'none';
    }
}

// Instant paint from cache the moment this script loads (before Firebase/API).
(function () {
    if (restoreSession()) {
        try { updateWalletDisplay(); } catch (e) {}
    }
})();
// ---- MANUAL WALLET REFRESH ----
async function refreshWalletBalance() {
    // Only run if the user is actually logged in
    if (!currentUser.isLoggedIn || !currentUser.email) return;

    const walletAmountEl = document.getElementById('walletAmount');
    if (!walletAmountEl) return;

    // 1. Give immediate visual feedback that it's loading
    const originalText = walletAmountEl.textContent;
    walletAmountEl.textContent = '↻...';
    walletAmountEl.style.opacity = '0.7';

    try {
        // 2. Fetch the absolute latest data from Google Sheets
        await loadUserData(currentUser.email);
        
        // 3. Update the UI with the fresh data
        updateWalletDisplay();
        walletAmountEl.style.opacity = '1';
        
        if (typeof window.showNotification === 'function') {
            window.showNotification('Wallet balance synced', 'success');
        }
    } catch (error) {
        console.error('Error refreshing wallet:', error);
        // Revert the text if it fails
        walletAmountEl.textContent = originalText;
        walletAmountEl.style.opacity = '1';
        if (typeof window.showNotification === 'function') {
            window.showNotification('Failed to sync wallet', 'error');
        }
    }
}

// Ensure the HTML can see this new function
window.refreshWalletBalance = refreshWalletBalance;




// ---- LOGIN ----

// Claude 2026-12-27 (user, FT-2): opened from a buy button, the box names the asset and its own price
// Claude 2026-12-27 (FT-6): Google refuses its sign-in inside social apps' built-in
// browsers. There, and only there, email comes first and Google moves below it.
function inAppBrowser() {
    return /Instagram|FBAN|FBAV|FB_IAB|musical_ly|Bytedance|TikTok|trill_|LinkedInApp|Snapchat|Pinterest\/|\[Pinterest|Twitter for|Barcelona|\bLine\/|; wv\)/i.test(navigator.userAgent);
}
window.inAppBrowser = inAppBrowser;

function putEmailFirst() {
    const box = document.getElementById('loginModal');
    const google = box && box.querySelector('button[onclick^="signInWithGoogle"]');
    const email = document.getElementById('authEmail');
    const signIn = box && box.querySelector('button[onclick^="signInWithEmail"]');
    if (!google || !email || !signIn) return;
    let note = document.getElementById('loginInApp');
    if (!note) {
        const or = google.nextElementSibling;   // the "or" line
        note = document.createElement('p');
        note.id = 'loginInApp';
        note.style.cssText = 'font-size:14px;line-height:1.45;margin:0 0 12px;padding:10px 12px;background:#F3E7DC;border-radius:8px;';
        google.parentNode.insertBefore(note, google);
        signIn.after(or, google);
    }
    const buy = window.currentVideo, onGallery = location.pathname.indexOf('/gallery/') === 0;
    const page = location.host + (onGallery ? location.pathname : (buy && buy.id ? '/?v=' + encodeURIComponent(buy.id) : '/'));
    note.innerHTML = 'Google sign-in may not work inside this app. Use your email here, or ' + (/Android/i.test(navigator.userAgent)
        ? '<a style="color:#A0400C;text-decoration:underline;font-weight:600;" href="intent://' + page + '#Intent;scheme=https;action=android.intent.action.VIEW;end">open this page in your browser</a>.'
        : 'open this page in your browser from the app menu.');
}

function showLoginModal(buying) {
    if (inAppBrowser()) putEmailFirst();
    const clip = document.getElementById('loginClip');
    if (clip) {
        const v = buying && window.currentVideo;
        const price = v ? parseFloat(v.price) : NaN;
        clip.textContent = v ? (v.seo_title || v.title || '') + (price > 0 ? ' - $' + price.toFixed(2) : '') : '';
        clip.style.display = v ? 'block' : 'none';
    }
    document.getElementById('loginModal').style.display = 'block';
}

function closeLoginModal() {
    document.getElementById('loginModal').style.display = 'none';
}

async function loadUserData(email) {
    const incoming = String(email || '').toLowerCase().trim();
    const prev = String(currentUser.email || '').toLowerCase().trim();
    // F3: never keep earlier email, balance, or purchases when account changes.
    if (incoming && prev && incoming !== prev) {
        currentUser.email = incoming;
        currentUser.wallet = 0;
        currentUser.purchases = [];
    }
    try {
        const user = await shopCall('getUser', {});
        // A refusal or a busy shop is not an empty wallet: keep the last known balance.
        if (user && user.success === false) throw new Error(user.error || 'Shop not reachable');
        if (user && user.email) {
            currentUser.email = user.email;
            currentUser.wallet = user.wallet || 0;
            currentUser.isLoggedIn = true;
        } else {
            currentUser.email = incoming || null;
            currentUser.wallet = 0;
            currentUser.purchases = [];
            currentUser.isLoggedIn = !!currentUser.email;
        }
        await loadUserPurchases(false);
        saveSession();
    } catch (error) {
        console.error('Error loading user data:', error);
        if (incoming && prev && incoming !== prev) {
            currentUser.wallet = 0;
            currentUser.purchases = [];
        }
        currentUser.email = incoming || currentUser.email;
        currentUser.isLoggedIn = !!currentUser.email;
        if (typeof currentUser.wallet !== 'number') currentUser.wallet = 0;
        if (!Array.isArray(currentUser.purchases)) currentUser.purchases = [];
        showNotification('Wallet sync delayed, using last known balance', 'info');
    }
}

async function loadUserPurchases(showVerifyOnUnverified) {
    try {
        const purchases = await shopCall('getPurchases', {});
        if (purchases && purchases.code === 'EMAIL_NOT_VERIFIED') {
            // F2: only show verify modal on explicit user click, never on page load.
            if (showVerifyOnUnverified) showEmailVerifyPrompt();
            if (!Array.isArray(currentUser.purchases)) currentUser.purchases = [];
            return purchases;
        }
        if (!Array.isArray(purchases)) throw new Error((purchases && purchases.error) || 'Shop not reachable');
        currentUser.purchases = purchases;
        return currentUser.purchases;
    } catch (error) {
        console.error('Error loading purchases:', error);
        if (!Array.isArray(currentUser.purchases)) currentUser.purchases = [];
        return { code: 'LOAD_FAILED' };
    }
}

function logout() {
    localStorage.removeItem(CONFIG.STORAGE_KEY);
    clearShopAccount();
    showNotification('Logged out successfully');
}

// ---- USER MENU ----

function toggleUserMenu() {
    const menu = document.getElementById('userMenu');
    menu.style.display = menu.style.display === 'none' ? 'block' : 'none';
}

document.addEventListener('click', function (event) {
    const menuButton = document.getElementById('userMenuButton');
    const menu = document.getElementById('userMenu');
    if (menu && menuButton && !menuButton.contains(event.target) && !menu.contains(event.target)) {
        menu.style.display = 'none';
    }
});

// ---- TOP-UP ----

function showTopUpModal() {
    if (!currentUser.isLoggedIn) { showLoginModal(); return; }
    document.getElementById('topUpModal').style.display = 'block';
}

function closeTopUpModal() {
    document.getElementById('topUpModal').style.display = 'none';
}

async function addFunds(amount) {
    if (!currentUser.isLoggedIn) { showLoginModal(); return; }
    try {
        showNotification('Creating checkout session...');
        // Never retry createCheckout automatically.
        const result = await shopCall('createCheckout', { amount: Number(amount) });
        if (result && result.success && result.url) {
            window.location.href = result.url;
        } else {
            showNotification('Error: ' + ((result && result.error) || 'Failed to create checkout'), 'error');
        }
    } catch (error) {
        console.error('Checkout error:', error);
        showNotification('Error creating checkout session', 'error');
    }
}

// ---- PURCHASE ----
// ---- PURCHASE ----
// ---- CUSTOM DUPLICATE WARNING MODAL ----
// Dynamically creates a 5-second auto-proceeding warning modal
// ---- CUSTOM DUPLICATE WARNING MODAL (Softer UI) ----
// Dynamically creates a 5-second auto-proceeding warning modal
function promptDuplicateWarning(videoTitle, purchaseDate) {
    return new Promise((resolve) => {
        // 1. Create the modal if it doesn't exist yet
        let modal = document.getElementById('duplicateWarningModal');
        if (!modal) {
            modal = document.createElement('div');
            modal.id = 'duplicateWarningModal';
            modal.style.cssText = 'display:none; position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.6); z-index:999999; align-items:center; justify-content:center; backdrop-filter:blur(3px);';
            modal.innerHTML = `
                <div style="background:white; padding:30px; border-radius:12px; max-width:400px; text-align:center; box-shadow:0 10px 25px rgba(0,0,0,0.15); font-family:sans-serif; margin: 20px;">
                    <h3 style="color:#F97316; font-size:1.4rem; font-weight:800; margin-top:0; margin-bottom:15px;">You already own a license</h3>
                    
                    <p style="margin-bottom:10px; font-size:1rem; color:#374151; line-height:1.5;">For a new project, you need a new license. <br><strong id="dupVideoTitle" style="color:#000;"></strong> <br><span style="font-size:0.85rem; color:#6B7280;">(Purchased on <span id="dupVideoDate"></span>)</span></p>
                    
                    <div style="background:#FFF7ED; border:1px solid #FFEDD5; padding:15px; border-radius:8px; margin-bottom:20px;">
                        <p style="margin:0; font-size:0.85rem; color:#C2410C;">A new license will be bought automatically in:</p>
                        <p id="dupCountdown" style="margin:10px 0 0 0; color:#F97316; font-size:2rem; font-weight:900; line-height:1;">5</p>
                    </div>
                    
                    <button id="dupCancelBtn" style="background:#F3F4F6; color:#4B5563; padding:12px 20px; border-radius:8px; font-weight:bold; font-size:1rem; width:100%; cursor:pointer; border:1px solid #D1D5DB; transition:background 0.2s;">Cancel, do not buy again</button>
                    <p style="margin:14px 0 0 0; font-size:0.85rem; color:#4B5563; line-height:1.5;">Only need the file again? Cancel, then open My Purchases to download it for free.</p>
                </div>
            `;
            
            // Add hover effect for the cancel button
            const style = document.createElement('style');
            style.innerHTML = `#dupCancelBtn:hover { background: #E5E7EB !important; color: #1F2937 !important; }`;
            document.head.appendChild(style);
            
            document.body.appendChild(modal);
        }

        // 2. Populate the text
        document.getElementById('dupVideoTitle').innerText = `"${videoTitle}"`;
        document.getElementById('dupVideoDate').innerText = purchaseDate;
        
        const countdownEl = document.getElementById('dupCountdown');
        const cancelBtn = document.getElementById('dupCancelBtn');
        const warningModal = document.getElementById('duplicateWarningModal');
        
        warningModal.style.display = 'flex'; // Show modal

        let timeLeft = 10; // 5-second grace period
        countdownEl.innerText = timeLeft;

        // 3. Start the timer logic
        const timer = setInterval(() => {
            timeLeft--;
            countdownEl.innerText = timeLeft;
            if (timeLeft <= 0) {
                clearInterval(timer);
                warningModal.style.display = 'none';
                resolve(true); // Timer finished! Auto-proceed with purchase
            }
        }, 1000);

        // 4. Cancel button logic
        cancelBtn.onclick = () => {
            clearInterval(timer);
            warningModal.style.display = 'none';
            resolve(false); // User clicked cancel, abort purchase
        };
    });
}

// ---- PURCHASE ----

const SF_REQ_STORE_KEY = 'sf_req_ids_v1';
function _readReqIds() {
    try { return JSON.parse(sessionStorage.getItem(SF_REQ_STORE_KEY) || '{}') || {}; } catch (e) { return {}; }
}
function _writeReqIds(map) {
    try { sessionStorage.setItem(SF_REQ_STORE_KEY, JSON.stringify(map)); } catch (e) {}
}
function getOrKeepRequestId(videoId) {
    const map = _readReqIds();
    if (map[videoId]) return map[videoId];
    const id = sfUuid();
    map[videoId] = id;
    _writeReqIds(map);
    return id;
}
function clearRequestId(videoId) {
    const map = _readReqIds();
    if (videoId in map) {
        delete map[videoId];
        _writeReqIds(map);
    }
}

const SF_DL_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2.5" stroke="currentColor" style="width:18px;height:18px;"><path stroke-linecap="round" stroke-linejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" /></svg>';
let _dlReqSeq = 0;

function _setDownloadBtnState(linkEl, text, href, disabled) {
    if (!linkEl) return;
    if (href) linkEl.href = href;
    else linkEl.removeAttribute('href');
    linkEl.innerHTML = SF_DL_ICON_SVG + ' ' + sfEscapeHtml(text);
    linkEl.style.pointerEvents = disabled ? 'none' : 'auto';
    linkEl.style.opacity = disabled ? '0.6' : '1';
}

async function prepareAndPollDownload(purchaseId, videoTitle, fromPurchase) {
    const mySeq = ++_dlReqSeq;
    const modal = document.getElementById('downloadModal');
    const headingEl = document.getElementById('downloadModalTitle');
    const titleEl = document.getElementById('downloadVideoTitle');
    const linkEl = document.getElementById('downloadLink');
    if (linkEl) linkEl.onclick = null;
    if (headingEl) headingEl.textContent = 'Preparing your file...';
    if (titleEl) titleEl.textContent = videoTitle || '';
    _setDownloadBtnState(linkEl, 'Preparing your file...', null, true);
    if (modal) modal.style.display = 'block';

    const start = Date.now();
    let lastErrMsg = '';
    while (Date.now() - start < SF_DL_MAX_MS) {
        if (mySeq !== _dlReqSeq) return;
        try {
            const res = await shopCall('getDownload', { purchaseId: purchaseId });
            if (mySeq !== _dlReqSeq) return;
            if (res && res.code === 'EMAIL_NOT_VERIFIED') {
                if (modal) modal.style.display = 'none';
                showEmailVerifyPrompt();
                return;
            }
            if (res && res.success && res.url) {
                if (headingEl) headingEl.textContent = fromPurchase ? 'Purchase Successful!' : 'Your download is ready';
                _setDownloadBtnState(linkEl, 'Download High-Res File', res.url, false);
                return;
            }
            if (res && res.pending) {
                await new Promise(r => setTimeout(r, SF_DL_POLL_MS));
                continue;
            }
            lastErrMsg = (res && (res.error || res.message)) || '';
            break;
        } catch (e) {
            lastErrMsg = '';
            break;
        }
    }
    if (mySeq !== _dlReqSeq) return;
    if (headingEl) headingEl.textContent = 'Your file is not ready yet';
    _setDownloadBtnState(linkEl, 'Try again', null, false);
    if (linkEl) {
        linkEl.onclick = function (ev) {
            ev.preventDefault();
            prepareAndPollDownload(purchaseId, videoTitle, fromPurchase);
        };
    }
    if (typeof window.showNotification === 'function') {
        window.showNotification(lastErrMsg || 'Your purchase is saved. Open My Purchases to download it.', 'info');
    }
}

async function purchaseVideo(videoId, videoTitle, price, purchaseBtn, originalBtnText) {
    const numPrice = parseFloat(price);
    const unlockButton = () => {
        if (purchaseBtn) {
            purchaseBtn.disabled = false;
            purchaseBtn.innerText = originalBtnText;
            purchaseBtn.style.opacity = '1';
            purchaseBtn.style.cursor = 'pointer';
        }
    };
    if (!currentUser.isLoggedIn) {
        unlockButton();
        if (typeof window.closeModal === 'function') window.closeModal();
        showLoginModal(true);
        return;
    }
    try {
        window.showNotification('Checking license & wallet...', 'info');
        const pRes = await loadUserPurchases(true);
        if (pRes && pRes.code === 'EMAIL_NOT_VERIFIED') {
            unlockButton();
            return;
        }
        const purchaseList = Array.isArray(currentUser.purchases) ? currentUser.purchases : [];
        const alreadyOwned = purchaseList.find(p => p.videoId == videoId);
        if (alreadyOwned) {
            const purchaseDate = new Date(alreadyOwned.date).toLocaleDateString();
            const proceed = await promptDuplicateWarning(videoTitle, purchaseDate);
            if (!proceed) {
                unlockButton();
                window.showNotification('Purchase cancelled.', 'info');
                return;
            }
        }
        await loadUserData(currentUser.email);
        if (currentUser.wallet < numPrice) {
            unlockButton();
            const shortage = (numPrice - currentUser.wallet).toFixed(2);
            window.showNotification(`Insufficient funds. You need $${shortage} more.`, 'error');
            if (typeof window.closeModal === 'function') window.closeModal();
            showTopUpModal();
            return;
        }
        window.showNotification('Processing transaction...', 'info');
        const requestId = getOrKeepRequestId(videoId);
        let result = null;
        let lastNetErr = null;
        // F1: retry lost answer up to 3 times automatically with the SAME requestId.
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                result = await shopCall('purchase', {
                    videoId: videoId,
                    videoTitle: videoTitle,
                    amount: numPrice,
                    requestId: requestId
                });
                lastNetErr = null;
                break;
            } catch (netErr) {
                lastNetErr = netErr;
                if (attempt < 2) await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
            }
        }
        unlockButton();
        if (lastNetErr || !result) {
            // Keep requestId in sessionStorage so the next click reuses it!
            window.showNotification('Could not confirm purchase right now. Please try again.', 'error');
            return;
        }
        if (result.code === 'EMAIL_NOT_VERIFIED') {
            showEmailVerifyPrompt();
            return;
        }
        // Only a success ends this requestId. After a refusal it is kept: an earlier
        // try may have been charged although its answer was lost.
        if (result.success) {
            clearRequestId(videoId);
            currentUser.wallet = result.newBalance;
            await loadUserPurchases(false);
            updateWalletDisplay();
            saveSession();
            if (typeof window.closeModal === 'function') window.closeModal();
            window.showNotification('Purchase successful!', 'success');
            prepareAndPollDownload(result.purchaseId, videoTitle, true);
        } else {
            window.showNotification('Error: ' + (result.message || result.error || 'Purchase failed'), 'error');
        }
    } catch (error) {
        console.error('Fulfillment Pipeline Error:', error);
        unlockButton();
        window.showNotification('Could not confirm purchase right now. Please try again.', 'error');
    }
}

// ---- Updated handle purchase DOWNLOAD MODAL ----
function handlePurchase() {
    const purchaseBtn = document.querySelector('[onclick*="handlePurchase"]');
    const originalText = purchaseBtn ? purchaseBtn.innerText : "Download Now";

    if (purchaseBtn) {
        purchaseBtn.disabled = true;
        purchaseBtn.innerText = "⏳ Processing...";
        purchaseBtn.style.opacity = "0.6";
        purchaseBtn.style.cursor = "wait"; 
    }

    if (!window.currentVideo) {
        console.error("❌ No video selected.");
        window.showNotification("Error: No video selected.", "error");
        if (purchaseBtn) {
            purchaseBtn.disabled = false;
            purchaseBtn.innerText = originalText;
            purchaseBtn.style.opacity = "1";
            purchaseBtn.style.cursor = "pointer";
        }
        return;
    }
    
    const videoId = window.currentVideo.id;
    const videoTitle = window.currentVideo.title;
    const priceValue = parseFloat(window.currentVideo.price);

    purchaseVideo(videoId, videoTitle, priceValue, purchaseBtn, originalText);
}



// ---- DOWNLOAD MODAL ----

function showDownloadModal(videoTitle, downloadUrl) {
    document.getElementById('downloadVideoTitle').textContent = videoTitle;
    document.getElementById('downloadLink').href = downloadUrl;
    document.getElementById('downloadModal').style.display = 'block';
}

function closeDownloadModal() {
    _dlReqSeq++;
    const modal = document.getElementById('downloadModal');
    if (modal) modal.style.display = 'none';
}

// ---- PURCHASE HISTORY ----
async function showPurchaseHistory() {
    if (!currentUser.isLoggedIn) { showLoginModal(); return; }
    document.getElementById('historyModal').style.display = 'block';
    const listEl = document.getElementById('historyList');
    listEl.innerHTML = '<p style="color:#9CA3AF; text-align:center;">Loading...</p>';
    const pRes = await loadUserPurchases(true);
    if (pRes && pRes.code === 'EMAIL_NOT_VERIFIED') {
        document.getElementById('historyModal').style.display = 'none';
        return;
    }
    if (pRes && pRes.code === 'LOAD_FAILED' && !currentUser.purchases.length) {
        listEl.innerHTML = '<p style="color:#9CA3AF; text-align:center; padding:24px 0;">We could not load your purchases right now. Please try again in a minute.</p>';
        return;
    }
    if (!currentUser.purchases || currentUser.purchases.length === 0) {
        listEl.innerHTML = `
            <p style="color:#9CA3AF; font-size:13px; margin:0 0 12px;">Links work for 48 hours. You can always get a new one here.</p>
            <div class="text-center py-8 flex flex-col items-center">
                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="w-12 h-12 text-gray-600 mb-3 opacity-50"><path stroke-linecap="round" stroke-linejoin="round" d="M2.25 3h1.386c.51 0 .955.343 1.087.835l.383 1.437M7.5 14.25a3 3 0 00-3 3h15.75m-12.75-3h11.218c1.121-2.3 2.1-4.684 2.924-7.138a60.114 60.114 0 00-16.536-1.84M7.5 14.25L5.106 5.272M6 20.25a.75.75 0 11-1.5 0 .75.75 0 011.5 0zm12.75 0a.75.75 0 11-1.5 0 .75.75 0 011.5 0z" /></svg>
                <p class="text-gray-500 mb-4 font-medium">You have not purchased anything yet.</p>
                <button onclick="closeHistoryModal()" class="bg-gray-900 text-white px-6 py-2 rounded-lg font-medium hover:bg-gray-800 transition-colors">Browse Assets</button>
            </div>`;
        return;
    }
    let html = `
        <p style="color:#9CA3AF; font-size:13px; margin:0 0 12px;">Links work for 48 hours. You can always get a new one here.</p>
        <div style="background: rgba(249, 115, 22, 0.05); border: 1px solid rgba(249, 115, 22, 0.2); border-left: 3px solid #F97316; border-radius: 8px; padding: 12px 16px; margin-bottom: 20px; display: flex; gap: 10px; align-items: flex-start;">
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" style="width: 18px; height: 18px; color: #F97316; flex-shrink: 0; margin-top: 1px;">
                <path stroke-linecap="round" stroke-linejoin="round" d="M11.25 11.25l.041-.02a.75.75 0 011.063.852l-.708 2.836a.75.75 0 001.063.853l.041-.021M21 12a9 9 0 11-18 0 9 9 0 0118 0zm-9-3.75h.008v.008H12V8.25z" />
            </svg>
            <div style="font-size: 13px; color: #9CA3AF; line-height: 1.5; padding-right: 20px;">
                <strong style="color: #F3F4F6;">License Reminder:</strong> Each purchase is licensed for one project. Using in multiple projects? Please purchase again. <a href="#" onclick="showLicenseInfo(); return false;" style="color: #F97316; text-decoration: none; font-weight: 500;">View full license terms</a>
            </div>
        </div>`;
    currentUser.purchases.forEach(function (p) {
        html += `<div style="background: #2A2F36; border: 1px solid #3A3F46; border-radius: 8px; padding: 15px; margin-bottom: 10px;">
            <strong style="color: #F3F4F6;">${sfEscapeHtml(p.title)}</strong>
            <span style="float:right; color:#F97316; font-weight: bold;">$${sfEscapeHtml(p.amount)}</span><br>
            <small style="color:#9CA3AF;">${sfEscapeHtml(new Date(p.date).toLocaleDateString())}</small><br>
            <button type="button" data-dl-pid="${sfEscapeHtml(p.id)}" data-dl-title="${sfEscapeHtml(p.title)}" style="display:inline-flex; align-items:center; gap:6px; margin-top:12px; background:transparent; border:0; padding:6px 12px; border-radius:6px; color:#F97316; font-size:14px; font-weight:600; cursor:pointer;">${SF_DL_ICON_SVG} Download</button>
        </div>`;
    });
    listEl.innerHTML = html;
    listEl.querySelectorAll('[data-dl-pid]').forEach(function (btn) {
        btn.onclick = function () {
            prepareAndPollDownload(btn.dataset.dlPid, btn.dataset.dlTitle, false);
        };
    });
}


// ---- LICENSE INFO ----

function showLicenseInfo() {
    document.getElementById('licenseModal').style.display = 'block';
}

function closeLicenseModal() {
    document.getElementById('licenseModal').style.display = 'none';
}

// ---- PAYMENT SUCCESS HANDLER ----

window.addEventListener('DOMContentLoaded', function () {
    const urlParams = new URLSearchParams(window.location.search);

    if (urlParams.get('success') === 'true') {
        setTimeout(async () => {
            if (currentUser.email) {
                await loadUserData(currentUser.email);
                updateWalletDisplay();
                showNotification('✔️ Payment successful! Wallet updated.', 'success');
            }
        }, 1000);
        window.history.replaceState({}, document.title, window.location.pathname);
    }

    if (urlParams.get('canceled') === 'true') {
        showNotification('Payment canceled', 'error');
        window.history.replaceState({}, document.title, window.location.pathname);
    }

    if (urlParams.get('purchases') === '1') {
        urlParams.delete('purchases');
        const cleanQuery = urlParams.toString();
        window.history.replaceState({}, document.title, window.location.pathname + (cleanQuery ? '?' + cleanQuery : ''));
        (async () => {
            let token = null;
            try { if (typeof window.getShopToken === 'function') token = await window.getShopToken(false); } catch (e) {}
            if (token) {
                if (!currentUser.isLoggedIn) await loadUserData(currentUser.email);
                updateWalletDisplay();
                showPurchaseHistory();
            } else {
                window._openPurchasesAfterSignIn = true;
                showLoginModal();
            }
        })();
    }
});

// ============================================
// EXPOSE FUNCTIONS TO WINDOW
// ============================================
window.showLoginModal = showLoginModal;
window.closeLoginModal = closeLoginModal;
window.showTopUpModal = showTopUpModal;
window.closeTopUpModal = closeTopUpModal;
window.addFunds = addFunds;
window.handlePurchase = handlePurchase;
window.toggleUserMenu = toggleUserMenu;
window.closeDownloadModal = closeDownloadModal;
window.loadUserData = loadUserData;
window.updateWalletDisplay = updateWalletDisplay;
window.sessionFresh = sessionFresh;
window.restoreSession = restoreSession;
window.saveSession = saveSession;
window.logout = logout;
window.showPurchaseHistory = showPurchaseHistory;
window.closeHistoryModal = closeHistoryModal;
window.showLicenseInfo = showLicenseInfo;
window.closeLicenseModal = closeLicenseModal;


// ============================================
// MODAL & UI BRIDGE
// ============================================

/**
 * Acts as the bridge between videos.js (the grid) and the UI.
 * This is triggered whenever a user clicks a video card.
 */
// ============================================
// FINAL CORRECTED BRIDGE
// ============================================


// Add this to the bottom of js/wallet.js
function showAboutModal() {
    const modal = document.getElementById('aboutModal');
    if (modal) {
        modal.style.display = 'flex'; 
    }
}

function closeAboutModal() {
    const modal = document.getElementById('aboutModal');
    if (modal) {
        modal.style.display = 'none';
    }
}


// Function to close the My Purchases modal
function closeHistoryModal() {
    const modal = document.getElementById('historyModal');
    if (modal) {
        modal.style.display = 'none';
    }
}

// Ensure the browser can see it
// Make sure the browser can see them

window.closeHistoryModal = closeHistoryModal;
window.showAboutModal = showAboutModal;
window.closeAboutModal = closeAboutModal;


