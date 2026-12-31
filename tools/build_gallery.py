"""
build_gallery.py — Generate the crawlable static /gallery/ for stockflow.media.

Why this exists: the storefront is a JS SPA, so crawlers see zero images.
This reads the SAME Google Sheet the storefront uses and emits fully static,
SEO-complete HTML — a gallery landing page, one page per category, one per
subcategory (paginated), and ONE PAGE PER ASSET — where every asset is a real
<img> and every buy action deep-links to the storefront modal (?v=<File_ID>).

Every page carries: unique <title>/description/canonical/OG, BreadcrumbList,
and ImageObject/VideoObject JSON-LD with license + copyrightNotice +
acquireLicensePage. Asset pages add Product+Offer JSON-LD with the real price.

Outputs (repo root):
  gallery/index.html                     landing (category tiles)
  gallery/<cat>/index.html               category (collection tiles)
  gallery/<cat>/<sub>/index.html…        asset grids (paginated ×PER_PAGE)
  gallery/a/<File_ID>.html               per-asset landing pages
  gallery/gallery.css
  sitemap-gallery.xml                    category/subcategory page URLs
  sitemap-assets.xml                     per-asset page URLs
  sitemap-images-gallery.xml             Google image sitemap
  robots.txt

Usage:  python tools/build_gallery.py             (fetch sheet + build)
        python tools/build_gallery.py --csv x.csv (build from a saved CSV)

Files are only rewritten when content changed, so repeat syncs keep git fast.
"""
from __future__ import annotations

import argparse
import csv
import datetime
import html
import io
import json
import re
import sys
import urllib.request
from collections import OrderedDict
from pathlib import Path

from asset_titles import DANGLING, make_titles
import make_llms

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

ROOT = Path(__file__).resolve().parent.parent
SITE = "https://stockflow.media"
SHEET_CSV_URL = ("https://docs.google.com/spreadsheets/d/"
                 "12eyXAI9-hT0TFSx2HhVDUWHXo4X9QVT-vSPmGQBx6c8/export?format=csv&gid=65282458")
LICENSE_URL = "https://help.stockflow.media/license/"
COPYRIGHT = "© Nmediaservices & Stockflow.media. All rights reserved."
CREDIT = "Stockflow.media"
PER_PAGE = 200          # assets per subcategory page (keeps HTML + JSON-LD lean)
RELATED_N = 8           # related assets shown on each asset page
# Claude 2026-12-27 (FT-9, user OK): what visitors read for these collections. Display only: web
# addresses, filter values and the Sheet keep the old names, and search still finds them.
COLLECTION_NAMES = {
    "Beverages_Alc_Cocktails": "Cocktails",
    "Beverages_Alc_Spritzes": "Beer, Wine & Kombucha",
    "Beverages_All_Time": "Juices & Soft Drinks",
    "Beverages_Regular": "Coffee, Tea & Shakes",
    "Apparel Fashion 1": "Fashion & Apparel",
    "Dna": "DNA",
}
MADE_WITH = "Made with AI tools, then selected and finished by the Stockflow team."   # videos only
# {File_ID: {len, sec, fps, mb}}, measured by the Meta & SEO lead. No row or no value = not shown.
_facts_file = Path(__file__).resolve().parent / "clip_facts.json"
CLIP_FACTS = json.loads(_facts_file.read_text(encoding="utf-8")) if _facts_file.exists() else {}
_texts_file = Path(__file__).resolve().parent / "collection_texts.json"
_texts_raw = json.loads(_texts_file.read_text(encoding="utf-8")) if _texts_file.exists() else []
COLLECTION_TEXTS = {(e["category"], e["collection"]): e for e in _texts_raw}
MICROSCOPIC_DISCLAIMER = COLLECTION_TEXTS.get(("Microscopic", None), {}).get("disclaimer", "")


def shown(sub):
    return COLLECTION_NAMES.get(sub, sub.replace("_", " "))   # not in the list: the real name without underscores


def shown_tags(keywords):
    return ", ".join(shown(k.strip()) for k in (keywords or "").split(",") if k.strip())


def clip_facts(fid, video):
    """The facts of one clip for the shop: only those that are known."""
    f = CLIP_FACTS.get(fid) if video else None
    return {k: f[k] for k in ("len", "fps", "mb") if f.get(k)} if f else {}


def clip_seconds(fid, video):
    """Whole seconds for Google, or 0 when the length is not known."""
    sec = (CLIP_FACTS.get(fid) or {}).get("sec") if video else 0
    return max(1, round(sec)) if sec else 0


VIDEO_EXTS = (".mp4", ".mov", ".m4v", ".webm")

_written = {"new": 0, "same": 0}


def wfile(path: Path, content: str):
    """Write only when changed — keeps git status/commits cheap on re-syncs."""
    if path.exists():
        try:
            if path.read_text(encoding="utf-8") == content:
                _written["same"] += 1
                return
        except Exception:
            pass
    path.write_text(content, encoding="utf-8")
    _written["new"] += 1


# ---------------------------------------------------------------- helpers
def slug(text: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", (text or "").lower())
    return s.strip("-") or "misc"


def esc(s: str) -> str:
    return html.escape(str(s or ""), quote=True)


def is_video(url: str) -> bool:
    return (url or "").split("?")[0].lower().endswith(VIDEO_EXTS)


def short_file_name(name: str) -> str:
    s = (name or "").strip()
    s = re.sub(r"\.[A-Za-z0-9]{2,5}$", "", s, flags=re.I)
    s = re.sub(r"^\d{8}_\d{3,6}_", "", s, flags=re.I)
    s = re.sub(r"_+(?:jpe?g|png|webp|mp4|mov|tiff?)(?:_+ups)?_*$", "", s, flags=re.I)
    s = re.sub(r"_\d{3,5}x\d{3,5}(?=_|$)", "", s, flags=re.I)
    return s.strip("_ ")


def _pub(url: str) -> str:
    """storage.cloud.google.com is the LOGIN-GATED console host (302 → sign-in), so
    <video>/<img> and VideoObject.contentUrl can't be fetched by Google or logged-out
    visitors. Rewrite to the PUBLIC host that serves the object directly."""
    return (url or "").replace("storage.cloud.google.com", "storage.googleapis.com")


def upload_date(file_id: str) -> str:
    m = re.match(r"(\d{4})(\d{2})(\d{2})", file_id or "")
    return f"{m.group(1)}-{m.group(2)}-{m.group(3)}" if m else "2026-01-01"


def lowest_price(items):
    """The lowest price among these files, written $0.10, $0.50, $1, $3."""
    low = min(float(re.sub(r"[^0-9.]", "", a["price"]) or 1) for a in items)
    return f"${low:.0f}" if low == int(low) else f"${low:.2f}"


def short_desc(name, items, page=1):
    """Description for a gallery page without its own text (wording approved 2026-12-29)."""
    kinds = [k for k, has in (("videos", any(a["video"] for a in items)),
                              ("images", any(not a["video"] for a in items))) if has]
    return (f"{name}{f', page {page}' if page > 1 else ''}: {len(items):,} royalty-free {' and '.join(kinds)}. "
            f"From {lowest_price(items)} per file. No subscription.")


def price_fmt(p: str) -> str:
    try:
        return f"${float(p):,.2f}"
    except Exception:
        return p


def fetch_rows(csv_path: str | None):
    if csv_path:
        text = Path(csv_path).read_text(encoding="utf-8-sig")
    else:
        print("Fetching sheet CSV…", flush=True)
        req = urllib.request.Request(SHEET_CSV_URL, headers={"User-Agent": "Mozilla/5.0"})
        text = urllib.request.urlopen(req, timeout=120).read().decode("utf-8-sig")
    rows = list(csv.DictReader(io.StringIO(text)))
    print(f"Sheet rows: {len(rows)}", flush=True)
    return rows


# ================================================================
# SEO metadata module — clean, keyword-rich title / alt / description /
# keywords built from the structured Sheet fields (Category, Sub, Resolution).
# Rule-based (no AI/cost). Emitted to data/metadata_seo.csv for reuse by the
# file exporter later, and consumed in-process by the gallery build below.
# ================================================================
def res_label(res):
    """Max pixel dimension -> '8K'/'4K'/'2K' marketing label (or '')."""
    nums = [int(x) for x in re.findall(r"\d+", res or "")]
    if not nums:
        return ""
    mx = max(nums)
    if mx >= 6500:
        return "8K"
    if mx >= 3500:
        return "4K"
    if mx >= 1900:
        return "2K"
    return ""


def orientation(res):
    """First two dims -> 'landscape'/'portrait'/'square' (or '')."""
    nums = re.findall(r"\d+", res or "")
    if len(nums) >= 2:
        w, h = int(nums[0]), int(nums[1])
        if w > h * 1.05:
            return "landscape"
        if h > w * 1.05:
            return "portrait"
        return "square"
    return ""


def cut_words(text, limit):
    """Shorten to at most `limit` characters at a sentence or word end, closed with a full stop."""
    text = (text or "").strip()
    if len(text) > limit:
        text = text[:limit + 1].rsplit(" ", 1)[0]
        whole = text.rfind(". ")
        if whole >= 60:
            text = text[:whole]                 # a complete sentence reads best
        else:
            words = text.split()
            while len(words) > 2 and words[-1].strip(",;").lower() in DANGLING:
                words.pop()
            text = " ".join(words)
    return text.rstrip(" ,;:.-") + "."


def _title_case_subject(s):
    """'fruit-tarts' / 'wine_champagne' -> 'Fruit Tarts' / 'Wine Champagne'."""
    s = re.sub(r"[_\-]+", " ", (s or "")).strip()
    s = re.sub(r"\s+", " ", s)
    return " ".join(w if (w.isupper() and len(w) > 1) else w.capitalize() for w in s.split())


def _cap(s):
    s = (s or "").strip().rstrip(". ").strip()
    return (s[:1].upper() + s[1:]) if s else ""


_EMDASH = "—"
_EMDASH_PDASH = re.compile(r"\.[ \t]+" + _EMDASH + r"[ \t]+([A-Za-z])")
_EMDASH_ANY = re.compile(r"[ \t]*" + _EMDASH + r"[ \t]*")


def _deemdash(s):
    """Strip em-dashes (—) from AI-sourced Sheet text so generated pages never
    read as AI-written. ". — X" -> ". X"; every other "—" -> ", " (matches the
    one-time cleanup applied to the already-generated HTML)."""
    if not s or _EMDASH not in s:
        return s
    s = _EMDASH_PDASH.sub(lambda m: ". " + m.group(1).upper(), s)
    return _EMDASH_ANY.sub(", ", s)


def build_seo(r, cat, sub, kind, res):
    """Return clean, keyword-rich {title, alt, desc, keywords} for one asset.

    Reuses the AI vision metadata already in the Sheet (Description/Meta_Description
    and Tags/Keywords, from the Stage-5 gpt-4o-mini pass) — no regeneration cost —
    and falls back to rule-based text for blanks (videos, untagged new uploads).
    `kind` is 'Image'/'Video'."""
    is_vid = (kind == "Video")
    rl = res_label(res)
    orient = orientation(res)
    subject = _title_case_subject((r.get("Sub") or "").strip() or sub)
    medium = "footage" if is_vid else "photo"          # correct word per medium
    catl = cat.lower()

    # AI vision content already sitting in the Sheet (paid for once, reuse forever)
    ai_desc = _deemdash(_cap(r.get("Meta_Description") or r.get("Description")))
    ai_tags = _deemdash((r.get("Keywords") or r.get("Tags") or "").strip())

    # Title — clean rule-based ("Fruit Tarts — 8K Royalty-Free Food & Beverage Stock
    # Image"); the Sheet's SEO_Title is a dimension template, so ours is richer.
    tbits = [subject + ","] + ([rl] if rl else []) + ["Royalty-Free", cat, "Stock", kind]
    title = " ".join(b for b in tbits if b)

    # Alt — the AI visual description IS the ideal alt; add light SEO context.
    ctx = " ".join(([rl] if rl else []) + ["royalty-free", catl, "stock", medium])
    if ai_desc:
        alt = f"{ai_desc}, {ctx}"
    else:
        alt = f"{subject}, {ctx}" + (f", {orient} orientation" if orient else "")

    # Meta description — AI description + a conversion line; rule-based fallback.
    rlp = (rl + " ") if rl else ""
    if ai_desc:
        desc = (f"{ai_desc}. {rlp}Royalty-free {cat} stock {medium}, "
                f"pay once, use forever in one project, instant download from Stockflow.media.")
    else:
        desc = (f"{subject}, {rlp}royalty-free {cat} stock {medium}. "
                f"Pay once, use forever in one project, with an instant full-resolution download from Stockflow.media.")

    # Keywords — AI vision tags first, then structured taxonomy terms, deduped.
    raw = [k.strip() for k in re.split(r"[,;]", ai_tags) if k.strip()]
    raw += [subject, sub, cat, catl, (f"{rl} {medium}" if rl else medium),
            f"royalty-free stock {medium}", "royalty-free", "stock", orient]
    seen, kws = set(), []
    for k in raw:
        k = re.sub(r"\s+", " ", (k or "")).strip()
        if k and k.lower() not in seen:
            seen.add(k.lower())
            kws.append(k)
    return {"title": title, "alt": alt, "desc": desc, "keywords": ", ".join(kws)}


def titles_by_id(rows):
    """One different, readable title per File_ID (first row wins), for asset pages and the storefront."""
    by_id = {}
    for r in rows:
        if (r.get("File_ID") or "").strip():
            by_id.setdefault(r["File_ID"].strip(), r)
    return make_titles(list(by_id.values()))


def load_assets(rows):
    """Rows -> asset dicts, grouped Category -> Subcategory -> [assets]."""
    tree: "OrderedDict[str, OrderedDict[str, list]]" = OrderedDict()
    skipped = 0
    seen_ids = set()
    titles = titles_by_id(rows)
    for r in rows:
        fid = (r.get("File_ID") or "").strip()
        thumb = (r.get("Thumbnail_URL") or "").strip()
        preview = (r.get("Preview_URL") or "").strip()
        cat = (r.get("Category") or "").strip()
        sub = (r.get("Catagory_Sub") or "").strip()
        if not (fid and (thumb or preview) and cat and sub) or fid in seen_ids:
            skipped += 1
            continue
        seen_ids.add(fid)
        _res = (r.get("Resolution") or "").strip()
        _kind = "Video" if is_video(preview) else "Image"
        _seo = build_seo(r, cat, sub, _kind, _res)
        a = {
            "id": fid,
            "title": titles[fid],
            "desc": _seo["desc"],
            "alt": _seo["alt"],
            "thumb": _pub(thumb or preview),
            "preview": _pub(preview or thumb),
            "keywords": _seo["keywords"],
            "price": (r.get("Price") or "").strip(),
            "res": (r.get("Resolution") or "").strip(),
            "fmt": (r.get("Format") or "").strip(),
            "leaf": (r.get("Sub") or "").strip(),
            "featured": (r.get("Featured") or "").strip().lower() in ("1", "true", "yes", "y"),
            "video": is_video(preview),
            "buy": f"{SITE}/?v={fid}",
            "page": f"{SITE}/gallery/a/{fid}.html",
        }
        m = re.search(r"_([^_]+)_\.[a-z0-9]+$", (r.get("HighRes_Filename") or "").strip(), re.I)
        a["filefmt"] = m.group(1) if m else ""
        a["file"] = short_file_name(r.get("HighRes_Filename") or "")
        a["facts"] = clip_facts(fid, a["video"])
        a["sec"] = clip_seconds(fid, a["video"])
        tree.setdefault(cat, OrderedDict()).setdefault(sub, []).append(a)
    if skipped:
        print(f"Skipped {skipped} rows (missing id/urls/category or duplicate id)", flush=True)
    return tree


# ---------------------------------------------------------------- json-ld
def media_node(a):
    node = {
        "@type": "VideoObject" if a["video"] else "ImageObject",
        "name": a["title"],
        "description": a["desc"] or a["title"],
        "contentUrl": a["preview"],
        "thumbnailUrl": a["thumb"],
        "url": a["page"],
        "acquireLicensePage": a["page"],
        "license": LICENSE_URL,
        "copyrightNotice": COPYRIGHT,
        "creditText": CREDIT,
        "creator": {"@type": "Organization", "name": CREDIT},
    }
    if a["keywords"]:
        node["keywords"] = a["keywords"]
    if a["video"]:
        node["uploadDate"] = upload_date(a["id"])
        if a["sec"]:
            node["duration"] = f"PT{a['sec']}S"
    return node


def product_node(a):
    try:
        price = f"{float(a['price']):.2f}"
    except Exception:
        return None
    return {
        "@type": "Product",
        "name": a["title"],
        "image": a["preview"],
        "description": a["desc"] or a["title"],
        "sku": a["id"],
        "brand": {"@type": "Brand", "name": CREDIT},
        "offers": {
            "@type": "Offer",
            "url": a["buy"],
            "price": price,
            "priceCurrency": "USD",
            "availability": "https://schema.org/InStock",
        },
    }


def jsonld_breadcrumb(parts):
    return {"@type": "BreadcrumbList", "itemListElement": [
        {"@type": "ListItem", "position": i, "name": n, "item": u}
        for i, (n, u) in enumerate(parts, 1)]}


# ---------------------------------------------------------------- markup
NAV_HTML = ""   # the REAL site header, extracted from index.html by extract_site_nav()


def extract_site_nav():
    """Slice the storefront's <nav> out of index.html so every gallery page
    carries the IDENTICAL header (logo, Gallery link, search, wallet widget) —
    same markup, same ids, so js/wallet.js + auth.js light it up exactly like
    on the homepage. Asset paths are made root-absolute."""
    global NAV_HTML
    src = ROOT / "index.html"
    html_text = src.read_text(encoding="utf-8")
    start = html_text.find('<nav class="bg-white')
    end = html_text.find("</nav>", start)
    if start == -1 or end == -1:
        print("WARN: site <nav> not found in index.html — gallery keeps previous header", flush=True)
        return
    NAV_HTML = html_text[start:end + len("</nav>")].replace('src="./assets/', 'src="/assets/')
    print(f"site nav extracted: {len(NAV_HTML)/1024:.1f} KB (inlined into every gallery page)", flush=True)


def account_bar():
    """Two-row gallery header (approved sample). Row 1 = logo + account chips +
    Browse&Buy; ids match js/wallet.js so the eager-loaded stack lights it up.
    All chips are grey (wallet-display theme); no bright-orange buttons."""
    search_svg = ('<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" fill="none" '
                  'viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" '
                  'stroke-linejoin="round" stroke-width="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"/></svg>')
    return f"""<div class="g-banner">
  <a class="g-brand" href="{SITE}/gallery/">
    <img src="/assets/logo_SF.webp" alt="Stockflow.media logo" onerror="this.style.display='none'">
    <span>Stockflow<b>.media</b></span>
  </a>
  <a class="g-chip g-navbtn" href="{SITE}/" title="Search all assets">{search_svg} Search</a>
  <div class="g-spacer"></div>
  <div class="g-acct">
    <button id="loginButton" class="g-chip" onclick="shopOpen('login')">Sign In</button>
    <div id="walletDisplay" style="display:none;">
      <div class="g-acct-in">
        <div class="g-chip" onclick="shopOpen('refresh')" title="Click to refresh balance">
          <span class="lbl">Wallet</span><span id="walletAmount" class="amt">$0.00</span>
        </div>
        <button class="g-chip" onclick="shopOpen('history')" title="My Purchases &amp; downloads">My Purchases</button>
        <button class="g-chip accent" onclick="shopOpen('topup')"><span class="plus">＋</span> Add Funds</button>
        <div style="position:relative;">
          <button id="userMenuButton" class="g-chip" onclick="toggleUserMenu()">
            <span id="userEmailDisplay" class="email"></span> ▾
          </button>
          <div id="userMenu" style="display:none;position:absolute;right:0;top:100%;margin-top:5px;background:#1F2933;border:1px solid #3A3F46;border-radius:6px;box-shadow:0 6px 14px rgba(0,0,0,0.4);min-width:170px;z-index:100;">
            <a href="#" onclick="logout();return false;" style="display:block;padding:10px 15px;color:#EF4444;text-decoration:none;font-size:13px;">Logout</a>
          </div>
        </div>
      </div>
    </div>
  </div>
</div>"""


def page_shell(*, title, desc, canonical, og_image, breadcrumb, body, extra_graph=None,
               prev_url=None, next_url=None, depth=2, head_extra="", pager_html=""):
    rel = "../" * depth
    graph = [jsonld_breadcrumb(breadcrumb)]
    if extra_graph:
        graph.extend(extra_graph)
    ld = json.dumps({"@context": "https://schema.org", "@graph": graph}, ensure_ascii=False)
    links = ""
    if prev_url:
        links += f'<link rel="prev" href="{esc(prev_url)}">\n  '
    if next_url:
        links += f'<link rel="next" href="{esc(next_url)}">\n  '
    return f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#EDD5C3">
  {head_extra}<title>{esc(title)}</title>
  <meta name="description" content="{esc(desc)}">
  <link rel="canonical" href="{esc(canonical)}">
  {links}<meta property="og:type" content="website">
  <meta property="og:title" content="{esc(title)}">
  <meta property="og:description" content="{esc(desc)}">
  <meta property="og:url" content="{esc(canonical)}">
  <meta property="og:image" content="{esc(og_image)}">
  <meta property="og:site_name" content="Stockflow.media">
  <meta name="twitter:card" content="summary_large_image">
  <link rel="icon" href="{rel}assets/SF_Favicon.webp">
  <link rel="stylesheet" href="/css/styles.css?v=4">
  <link rel="stylesheet" href="/css/theme.css?v=4">
  <link rel="stylesheet" href="{rel}gallery/gallery.css?v=6">
  <link rel="stylesheet" href="{rel}gallery/shop.css?v=3">
  <link rel="stylesheet" href="/css/tailwind.css?v=1">
  <script src="/gallery/shop.js?v=9" defer></script>
  <script type="application/ld+json">{ld}</script>
</head>
<body>
{account_bar()}
<div class="g-subbar">
  <nav class="g-crumbs">{" <span>›</span> ".join(f'<a href="{esc(u)}">{esc(n)}</a>' for n, u in breadcrumb)}</nav>
  {pager_html}
</div>
<main class="g-main">
{body}
</main>
<footer class="g-foot">
  <p>
    <a href="https://help.stockflow.media/mission/" onclick="shopOpen('about');return false;">About</a> ·
    <a href="{LICENSE_URL}" onclick="shopOpen('license');return false;">License Terms</a> ·
    <a href="https://help.stockflow.media/">Help</a> ·
    <a href="https://help.stockflow.media/features/">Features</a> ·
    <a href="https://help.stockflow.media/browsing-and-buying/">How to Buy</a> ·
    <a href="https://smithery.ai/servers/nmedia-cloud/stockflow-mcp">AI / MCP</a> ·
    <a href="{SITE}/">Search &amp; Buy</a>
  </p>
  <p>All previews &amp; thumbnails {esc(COPYRIGHT)} Instant download, royalty-free.</p>
</footer>
</body>
</html>
"""


def card(a):
    """Grid card: image+caption -> asset page (SEO), License pill -> buy modal."""
    badge = f'<span class="g-badge">▶ video{" · " + a["facts"]["len"] if a["facts"].get("len") else ""}</span>' if a["video"] else ""
    meta_bits = " · ".join(b for b in (a["res"], a["fmt"].upper() if a["fmt"] else "") if b)
    price = f'<span class="g-price">{esc(price_fmt(a["price"]))}</span>' if a["price"] else ""
    return f"""<div class="g-card">
  <a class="g-img" href="{esc(a['page'])}"><img src="{esc(a['thumb'])}" alt="{esc(a['alt'] or a['title'])}" loading="lazy" decoding="async">{badge}</a>
  <a class="g-lic" href="{esc(a['page'])}" title="View &amp; license this asset">License</a>
  <a class="g-cap" href="{esc(a['page'])}"><span class="g-t">{esc(a['title'])}</span><span class="g-m">{esc(meta_bits)}{price}</span></a>
</div>"""


def tile(name, url, cover, count, kind):
    return f"""<a class="g-tile" href="{esc(url)}">
  <img src="{esc(cover)}" alt="{esc(name)}, {kind} preview" loading="lazy" decoding="async">
  <span class="g-cap"><span class="g-t">{esc(name)}</span><span class="g-m">{count} assets</span></span>
</a>"""


def list_name(view, p):
    """File name of page p: index.html, page-2.html; photos.html, photos-2.html; videos.html, ..."""
    if view:
        return f"{view}.html" if p == 1 else f"{view}-{p}.html"
    return "index.html" if p == 1 else f"page-{p}.html"


def pager(base_url, page, pages, view=""):
    if pages <= 1:
        return ""
    links = []
    for p in range(1, pages + 1):
        u = base_url if p == 1 and not view else base_url + list_name(view, p)
        cls = ' class="on"' if p == page else ""
        links.append(f'<a{cls} href="{esc(u)}">{p}</a>')
    return f'<nav class="g-pager">Page: {" ".join(links)}</nav>'


def asset_body(a, cat, cat_url, sub, sub_url, related):
    kind = "4K Stock Video" if a["video"] else "Stock Image"
    chips = "".join(f"<span>{esc(shown(k.strip()))}</span>"
                    for k in (a["keywords"] or "").split(",") if k.strip())
    facts = a["facts"]
    file_style = ' style="overflow-wrap:anywhere"'
    meta_rows = "".join(
        f'<tr><td>{esc(k)}</td><td{file_style if k == "File name" else ""}>{esc(v)}</td></tr>'
        for k, v in (("Asset ID", a["id"]), ("File name", a.get("file", "")), ("Resolution", a["res"]),
                     ("Format", a["fmt"].upper()), ("Type", "Video" if a["video"] else "Image"),
                     ("Length", facts.get("len")),
                     ("Frame rate", f"{facts['fps']} fps" if facts.get("fps") else ""),
                     ("File size", f"{facts['mb']} MB" if facts.get("mb") else ""),
                     ("Collection", a["leaf"] or shown(sub))) if v)
    made = f'<p class="g-note">{esc(MADE_WITH)}</p>\n    ' if a["video"] else ""
    price_line = f', <b>{esc(price_fmt(a["price"]))}</b>' if a["price"] else ""
    # controlsList="nodownload" + blocked context menu: hide the browser's native
    # "Download" from the player controls AND the right-click menu (same protection
    # the SPA modal player has). A determined scraper can still fetch the preview
    # URL directly — this closes the casual/one-click door, not the network one.
    media = (f'<video controls controlsList="nodownload" disablepictureinpicture '
             f'oncontextmenu="return false;" preload="metadata" '
             f'poster="{esc(a["thumb"])}" src="{esc(a["preview"])}"></video>'
             if a["video"] else
             f'<img src="{esc(a["preview"])}" alt="{esc(a["alt"] or a["title"])}" '
             f'oncontextmenu="return false;" fetchpriority="high">')
    rel_cards = "".join(card(r) for r in related)
    rel_block = (f'<h2 class="g-sec">Related assets in {esc(shown(sub))}</h2>'
                 f'<div class="g-grid">{rel_cards}</div>') if related else ""
    # Full SPA-shaped video object so js/modals.js openModal() renders the SAME
    # purchase modal as the storefront (wallet.js handlePurchase reads it too)
    asset_json = json.dumps({
        "id": a["id"], "title": a["title"],
        **({"file": a["file"]} if a.get("file") else {}),
        "price": a["price"] or "1",
        "category": cat, "subcategory": sub, "sub": a["leaf"],
        "description": a["desc"], "thumbnail": a["thumb"], "preview": a["preview"],
        "format": a["fmt"], "resolution": a["res"], "tags": shown_tags(a["keywords"]),
        "fileFormat": a.get("filefmt", ""),
        **({"subName": shown(sub)} if shown(sub) != sub else {}), **facts,
    }, ensure_ascii=False).replace("</", "<\\/")
    return f"""<div class="g-hero">
  <div class="g-media">{media}</div>
  <div class="g-info">
    <h1>{esc(a['title'])}</h1>
    <p class="lead">{esc(a['desc'] or a['title'])}</p>
    <a class="g-buy" id="buyBtn" href="{esc(a['buy'])}">License this {('clip' if a['video'] else 'image')}{price_line}</a>
    <p class="g-note">Royalty-free · pay once, use forever in one project · instant full-resolution download ·
    <a href="{LICENSE_URL}" onclick="shopOpen('license');return false;">license terms</a></p>
    <table class="g-meta">{meta_rows}</table>
    {made}<p class="g-note">Browse more: <a href="{esc(sub_url)}">{esc(shown(sub))}</a> · <a href="{esc(cat_url)}">{esc(cat)}</a></p>
  </div>
</div>
<div class="g-chips">{chips}</div>
{rel_block}
<script type="application/json" id="assetData">{asset_json}</script>"""


GALLERY_CSS = """/* Stockflow gallery — static. Soft Executive Orange, with the
   media stage left dark: the asset itself is the product, and it reads
   stronger against black than against a warm white. Everything around
   it — banner, breadcrumb, info panel, footer — is light.
   --acch is a DARKER hover here; on the old dark theme it was lighter. */
:root{--bg:#FAF8F5;--panel:#F3E7DC;--card:#FFFFFF;--line:#DDD6CF;--txt:#4E4A46;--mut:#6E6862;--acc:#BF4E10;--acch:#A0400C;--stage:#2A2622;--ink:#000000}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--txt);font-family:ui-sans-serif,system-ui,"Segoe UI",sans-serif}
/* styles.css adds body padding-top for the home's fixed nav — gallery has no fixed nav, kill the blank gap */
body{padding-top:0 !important}
a{color:var(--acc);text-decoration:none}a:hover{color:var(--acch)}
/* styles.css pins every <nav> fixed+white (site header) — our navs must stay in flow */
nav.g-crumbs,nav.g-pager{position:static !important;top:auto !important;width:auto !important;height:auto !important;background:transparent !important;box-shadow:none !important;z-index:auto !important;border:0 !important}
/* ROW 1 — brand banner (above all) */
.g-banner{display:flex;align-items:center;gap:10px 14px;padding:11px 24px;background:#0b0b0b;border-bottom:1px solid var(--line);position:sticky;top:0;z-index:20;flex-wrap:wrap}
.g-brand{display:flex;align-items:center;gap:9px;color:var(--txt);font-size:18px;font-weight:700;white-space:nowrap}
.g-brand img{height:32px;width:auto}.g-brand b{color:var(--acc)}
.g-spacer{flex:1}
.g-acct{display:flex;align-items:center;gap:8px;flex-wrap:nowrap}
.g-acct-in{display:flex;align-items:center;gap:8px;flex-wrap:nowrap}
/* every account control = grey chip (wallet-display theme); no bright-orange buttons */
.g-chip{display:inline-flex;align-items:center;gap:6px;background:var(--card);border:1px solid var(--line);color:var(--txt);padding:7px 13px;font-size:12.5px;font-weight:600;border-radius:7px;cursor:pointer;white-space:nowrap;line-height:1}
.g-chip:hover{border-color:var(--acc)}
.g-chip .lbl{font-size:11px;color:var(--mut);text-transform:uppercase;letter-spacing:.4px}
.g-chip .amt{color:var(--acc);font-size:14px;font-weight:700}
/* actionable chips (Add Funds) = grey WALLET theme with orange text */
.g-chip.accent{color:var(--acc)}
.g-chip.accent .plus{font-size:15px;font-weight:800;line-height:1}
.g-acct .email{max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* Search nav-button — grey chip, white text + lens line icon (matches My Purchases / home Gallery button) */
.g-navbtn{color:var(--txt) !important;text-decoration:none}
.g-navbtn svg{display:block}
/* ROW 2 — breadcrumb (left) + pager (right) */
.g-subbar{display:flex;align-items:center;gap:14px;padding:8px 24px;background:var(--panel);border-bottom:1px solid var(--line);flex-wrap:wrap}
.g-crumbs{flex:1;font-size:13px;color:var(--mut);display:flex;gap:6px;flex-wrap:wrap;align-items:center}.g-crumbs span{color:var(--mut)}
.g-main{max-width:1500px;margin:0 auto;padding:26px 24px 40px}
.g-main h1{font-size:26px;margin:0 0 6px}.g-main .lead{color:var(--mut);font-size:14px;margin:0 0 22px;max-width:900px}
.g-sec{font-size:19px;margin:30px 0 12px;border-left:4px solid var(--acc);padding-left:10px}
.g-tabs{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 20px}
.g-tabs a{background:var(--card);border:1px solid var(--line);color:var(--txt);padding:5px 20px;border-radius:16px;font-size:13px}
.g-kind{margin-top:-8px}
.g-tabs a.on,.g-tabs a:hover{background:var(--acc);border-color:var(--acc);color:#fff}
.g-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:14px}
.g-card,.g-tile{position:relative;display:block;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden;transition:transform .15s,border-color .15s}
.g-card:hover,.g-tile:hover{transform:translateY(-3px);border-color:var(--acc)}
.g-img{display:block;position:relative}
.g-card img,.g-tile img{width:100%;aspect-ratio:4/3;object-fit:cover;display:block;background:#0b0b0b}
.g-lic{position:absolute;top:8px;right:8px;background:var(--acc);color:#fff !important;font-size:11px;font-weight:700;padding:4px 10px;border-radius:6px;z-index:2;opacity:.92}
.g-lic:hover{background:var(--acch)}
.g-cap{display:block;padding:9px 11px}
.g-t{display:block;color:var(--txt);font-size:13px;font-weight:600;line-height:1.35;max-height:2.7em;overflow:hidden}
.g-m{display:block;color:var(--mut);font-size:11.5px;margin-top:3px}
.g-price{color:var(--acc);font-weight:700;margin-left:8px}
.g-badge{position:absolute;top:8px;left:8px;background:rgba(0,0,0,.72);color:#fff;font-size:11px;padding:3px 8px;border-radius:6px}
.g-pager{font-size:13px;color:var(--mut);display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.g-pager a{background:var(--card);border:1px solid var(--line);color:var(--txt);padding:4px 12px;border-radius:6px}
.g-pager a.on{background:var(--acc);border-color:var(--acc);color:#fff}
.g-main .g-pager{margin:24px 0 4px}   /* the copy at the bottom of long grids */
.g-foot{border-top:1px solid var(--line);color:var(--mut);font-size:12.5px;padding:18px 24px;text-align:center}.g-foot a{color:#E8834A}.g-foot a:hover{color:#F97316}
/* asset landing page */
.g-hero{display:grid;grid-template-columns:minmax(0,7fr) minmax(300px,4fr);gap:26px;align-items:start}
@media(max-width:900px){.g-hero{grid-template-columns:1fr}}
.g-media img,.g-media video{width:100%;border:1px solid var(--line);border-radius:12px;background:#0b0b0b;display:block}
.g-info h1{font-size:24px;line-height:1.3}
.g-buy{display:inline-block;background:var(--acc);color:#fff !important;font-size:17px;font-weight:800;padding:14px 26px;border-radius:10px;margin:10px 0 4px}
.g-buy:hover{background:var(--acch)}
.g-buy b{font-weight:800}
.g-note{color:var(--mut);font-size:12.5px;margin:8px 0}
.g-meta{border-collapse:collapse;margin:14px 0;font-size:13px;width:100%}
.g-meta td{border:1px solid var(--line);padding:7px 10px}.g-meta td:first-child{color:var(--mut);width:38%}
.g-chips{display:flex;gap:7px;flex-wrap:wrap;margin:22px 0 4px}
.g-chips span{background:var(--card);border:1px solid var(--line);color:var(--mut);font-size:12px;padding:4px 11px;border-radius:14px}

/* ---- light theme: the values above that are hardcoded, not variable ---- */
/* theme.css sets body background/color with !important and its own dark
   variables, and it loads before this file — so these two need !important
   to land at all. */
body{background:var(--bg) !important;color:var(--txt) !important}
.g-banner{background:#FFFFFF !important;border-bottom:1px solid var(--line)}
.g-brand{color:var(--ink)}
.g-main h1,.g-info h1,.g-sec{color:var(--ink)}
/* theme.css styles bare `footer`/`footer a` with !important, and .g-foot IS a
   <footer>, so these need !important too — same reason as body above. */
.g-foot{background:var(--panel) !important;color:var(--mut) !important;border-top:1px solid var(--line) !important}
.g-foot a{color:var(--acch) !important}.g-foot a:hover{color:var(--acc) !important}
.g-badge{background:rgba(0,0,0,.72);color:#fff}      /* sits on the image — stays */

/* ---- the middle stays dark ---- */
/* The asset sits on a black stage with a hairline, so the media is framed
   rather than floating on the page colour. Thumbnails keep a dark well too,
   which is what shows through when a 4:3 crop letterboxes. */
/* A thin warm-dark frame rather than a 10px black one — enough to seat the
   asset, not enough to read as a black slab on a light page. */
.g-media{background:var(--stage);border:1px solid var(--line);border-radius:10px;padding:1px}
.g-media img,.g-media video{border:0;border-radius:8px;background:#0b0b0b}
.g-card img,.g-tile img{background:#0b0b0b}

/* ---- buttons: the same SF-orange overlay used across the site ---- */
/* #loginButton is styled by theme.css at id level with that file's own dark
   --orange-primary; gallery.css never redefines theme.css's variables, so it
   arrives as solid #F97316 with 3.13:1 text. Matching the id reclaims it. */
.g-buy,.g-tabs a.on,.g-pager a.on,.g-chip.accent,.g-lic,#loginButton{
  background:rgba(255,112,1,.12) !important;border:1px solid var(--acc) !important;
  color:var(--acch) !important;font-weight:700}
.g-buy:hover,.g-tabs a:hover,.g-pager a.on:hover,.g-chip.accent:hover,.g-lic:hover,#loginButton:hover{
  background:rgba(255,112,1,.24) !important;border-color:var(--acch) !important;color:#8F3A0B !important}
.g-tabs a:hover{color:var(--acch) !important}
.g-chip{color:var(--txt)}
.g-navbtn{color:var(--txt) !important}

/* ---- signed-in account bar ----
   theme.css styles these at id level using ITS OWN dark variables:
     #walletDisplay > div > div:first-child { background: var(--bg-section) }  -> #1F2933
     #userMenuButton                        { background: var(--bg-card) }     -> #2A2F36
     #userMenu, #walletAmount, ...
   which is why the Wallet pill and the account dropdown stayed dark while
   "My Purchases" went light (its selector, button[onclick="showPurchaseHistory()"],
   does not match the gallery's shopOpen('history') markup).

   Re-pointing theme.css's variables on the banner fixes all of them at once.
   --orange-primary is #A0400C rather than #BF4E10 because it is used as text
   on a white pill (#walletAmount), where it needs 4.5:1. */
.g-banner{
  --bg-main:#FAF8F5;--bg-section:#FFFFFF;--bg-card:#FFFFFF;--bg-border:#DDD6CF;
  --text-primary:#4E4A46;--text-secondary:#6E6862;
  --orange-primary:#A0400C;--orange-burnt:#8F3A0B;--orange-hover:#BF4E10}

/* The dropdown carries background:#1F2933 inline; theme.css's !important
   already beats it, and the variable above now resolves light. The logout
   link is #EF4444 inline, which is 3.76:1 on white. */
#userMenu a[style*="#EF4444" i]{color:#C81E1E !important}

/* ---- phones: Claude 2026-12-27 (FT-8). One-row header, and the buy button
   sits straight under the asset, on the first screen. ---- */
@media(max-width:900px){
  .g-hero{display:flex;flex-direction:column;align-items:stretch;gap:0}
  .g-info{display:contents}
  .g-info>*{order:2}
  .g-info>#buyBtn{order:1;display:block;text-align:center;margin:12px 0 14px}
  .g-media img,.g-media video{max-height:52vh;object-fit:contain}
}
@media(max-width:640px){
  .g-banner{padding:10px 12px;gap:8px}
  .g-brand{font-size:16px;gap:6px}.g-brand img{height:26px}
  .g-subbar{padding:8px 12px}
  .g-crumbs{flex:1 1 100%;min-width:0;display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .g-main{padding:14px 12px 32px}
}
"""


# ---------------------------------------------------------------- build
def build(tree):
    out = ROOT / "gallery"
    out.mkdir(exist_ok=True)
    wfile(out / "gallery.css", GALLERY_CSS)
    adir = out / "a"
    adir.mkdir(exist_ok=True)

    page_urls = []
    asset_urls = []
    img_entries = []
    total_assets = 0

    home_crumb = ("Home", f"{SITE}/")
    gal_crumb = ("Gallery", f"{SITE}/gallery/")

    cat_tiles = []
    for cat, subs in tree.items():
        cslug = slug(cat)
        cat_url = f"{SITE}/gallery/{cslug}/"
        cat_assets = [a for lst in subs.values() for a in lst]
        total_assets += len(cat_assets)
        cover = next((a["thumb"] for a in cat_assets if a["featured"]), cat_assets[0]["thumb"])
        cat_tiles.append(tile(cat, cat_url, cover, len(cat_assets), "category"))

        # ---- category page: subcategory tiles
        sub_tiles = []
        for sub, assets in subs.items():
            sub_url = f"{SITE}/gallery/{cslug}/{slug(sub)}/"
            scover = next((a["thumb"] for a in assets if a["featured"]), assets[0]["thumb"])
            sub_tiles.append(tile(shown(sub), sub_url, scover, len(assets), "collection"))
        cat_entry = COLLECTION_TEXTS.get((cat, None))
        cat_lead = (esc(cat_entry["text"]) if cat_entry and cat_entry.get("text")
                    else f'Browse {len(cat_assets):,} royalty-free {esc(cat)} assets across '
                         f'{len(subs)} collections. Pay once, use forever in one project. Instant download at Stockflow.media.')
        cat_desc = (cat_entry["meta"] if cat_entry and cat_entry.get("meta")
                    else short_desc(cat, cat_assets))
        cat_disc = (f'<p style="margin:-4px 0 18px;font-size:13px;opacity:.8">{esc(MICROSCOPIC_DISCLAIMER)}</p>'
                    if cat == "Microscopic" and MICROSCOPIC_DISCLAIMER else "")
        body = (f"<h1>{esc(cat)}, Stock Images &amp; Footage</h1>"
                f'<p class="lead">{cat_lead}</p>{cat_disc}'
                f'<div class="g-grid">{"".join(sub_tiles)}</div>')
        pg = page_shell(
            title=f"{cat} Stock Images & Footage, Royalty-Free | Stockflow.media",
            desc=cat_desc,
            canonical=cat_url, og_image=cover,
            breadcrumb=[home_crumb, gal_crumb, (cat, cat_url)],
            body=body, depth=2)
        d = out / cslug
        d.mkdir(exist_ok=True)
        wfile(d / "index.html", pg)
        page_urls.append(cat_url)

        # ---- subcategory pages + per-asset pages
        sub_names = list(subs.keys())
        for sub, assets in subs.items():
            sslug = slug(sub)
            base = f"{SITE}/gallery/{cslug}/{sslug}/"
            sd = d / sslug
            sd.mkdir(exist_ok=True)
            photos = [a for a in assets if not a["video"]]
            videos = [a for a in assets if a["video"]]
            on_attr = ' class="on"'
            tabs = "".join(
                f'<a{on_attr if s == sub else ""} href="{SITE}/gallery/{cslug}/{slug(s)}/">{esc(shown(s))}</a>'
                for s in sub_names)
            # All / Photos / Videos: own static pages, so the switch covers every page of the collection.
            # They point search engines to the main page (canonical) and stay out of the sitemap.
            views = [("", "All", assets)]
            if photos and videos:
                views += [("photos", "Photos", photos), ("videos", "Videos", videos)]
            wanted = set()
            for view, label, items in views:
                pages = max(1, -(-len(items) // PER_PAGE))
                switch = "" if len(views) == 1 else '<div class="g-tabs g-kind">' + "".join(
                    f'<a{on_attr if v == view else ""} href="{base}{list_name(v, 1) if v else ""}">{n} ({len(x):,})</a>'
                    for v, n, x in views) + "</div>"
                what = {"": "images &amp; clips", "photos": "photos", "videos": "video clips"}[view]
                heading = f"{esc(shown(sub))}, {esc(cat)} Stock " + ("Assets" if not view else label)
                for p in range(1, pages + 1):
                    chunk = items[(p - 1) * PER_PAGE: p * PER_PAGE]
                    name = list_name(view, p)
                    wanted.add(name)
                    url_of = lambda n: base if n == 1 and not view else base + list_name(view, n)
                    url = url_of(p)
                    prev_u = None if p == 1 else url_of(p - 1)
                    next_u = url_of(p + 1) if p < pages else None
                    suffix = f", Page {p}" if p > 1 else ""
                    pgr = pager(base, p, pages, view)   # goes in the header subbar (top-right)
                    sub_entry = COLLECTION_TEXTS.get((cat, sub)) if (view == "" and p == 1) else None
                    sub_lead = (esc(sub_entry["text"]) if sub_entry and sub_entry.get("text")
                                else f'{len(items):,} royalty-free {esc(shown(sub))} {what} (up to 8K). '
                                     f'Open any preview for details, or hit License to buy it instantly.')
                    sub_desc = (sub_entry["meta"] if sub_entry and sub_entry.get("meta")
                                else short_desc(shown(sub), items, p))
                    sub_disc = (f'<p style="margin:-4px 0 18px;font-size:13px;opacity:.8">{esc(MICROSCOPIC_DISCLAIMER)}</p>'
                                if cat == "Microscopic" and MICROSCOPIC_DISCLAIMER else "")
                    body = (f"<h1>{heading}{suffix}</h1>"
                            f'<p class="lead">{sub_lead}</p>{sub_disc}'
                            f'<div class="g-tabs">{tabs}</div>{switch}'
                            f'<div class="g-grid">{"".join(card(a) for a in chunk)}</div>'
                            f'{pgr}')
                    kinds = "Images & Videos" if not view else label
                    pg = page_shell(
                        title=f"{shown(sub)}, {cat} Stock {kinds}{suffix} | Stockflow.media",
                        desc=sub_desc,
                        canonical=url if not view else base, og_image=chunk[0]["preview"],
                        breadcrumb=[home_crumb, gal_crumb, (cat, cat_url), (shown(sub), base)],
                        body=body, extra_graph=None if view else [media_node(a) for a in chunk],
                        prev_url=prev_u, next_url=next_u, depth=3, pager_html=pgr)
                    wfile(sd / name, pg)
                    if not view:
                        page_urls.append(url)
                        img_entries.append((url, [(a["thumb"], a["title"], a["desc"] or a["alt"]) for a in chunk if not a["video"]]))
            for f in list(sd.glob("photos*.html")) + list(sd.glob("videos*.html")):
                if f.name not in wanted:
                    f.unlink()

            # ---- per-asset landing pages
            by_leaf = {}
            for a in assets:
                by_leaf.setdefault(a["leaf"], []).append(a)
            for i, a in enumerate(assets):
                rel = [r for r in by_leaf.get(a["leaf"], []) if r["id"] != a["id"]]
                if len(rel) < RELATED_N:
                    rel += [r for r in assets if r["id"] != a["id"] and r not in rel]
                related = rel[:RELATED_N]
                graph = [media_node(a)]
                pn = product_node(a)
                if pn:
                    graph.append(pn)
                pg = page_shell(
                    title=f"{a['title']} | Stockflow.media",
                    desc=cut_words(a["desc"] or a["title"], 150) + f" Royalty-free {shown(sub)} stock, instant download.",
                    canonical=a["page"], og_image=a["preview"],
                    breadcrumb=[home_crumb, gal_crumb, (cat, cat_url), (shown(sub), base), (a["title"], a["page"])],
                    body=asset_body(a, cat, cat_url, sub, base, related),
                    extra_graph=graph, depth=2)
                wfile(adir / f"{a['id']}.html", pg)
                asset_urls.append(a["page"])

    # ---- gallery landing page
    body = ("<h1>Stock Image &amp; Footage Gallery</h1>"
            f'<p class="lead">Explore {total_assets:,} premium royalty-free assets, 8K images, 4K footage, backgrounds, '
            f'food &amp; beverage, microscopy, retail and more. Pick a category; every preview links straight to its '
            f'licensing page.</p>'
            f'<div class="g-grid">{"".join(cat_tiles)}</div>')
    first_cover = next(iter(tree.values()))
    first_cover = next(iter(first_cover.values()))[0]["thumb"]
    pg = page_shell(
        title=f"Stock Gallery, {total_assets:,} Royalty-Free 8K Images & 4K Videos | Stockflow.media",
        desc=f"Browse {total_assets:,} royalty-free stock videos and images by collection: food, weddings, science, "
             f"backgrounds and fashion. From {lowest_price([a for s in tree.values() for x in s.values() for a in x])}, no subscription.",
        canonical=f"{SITE}/gallery/",
        og_image=first_cover,
        breadcrumb=[home_crumb, gal_crumb], body=body, depth=1)
    wfile(out / "index.html", pg)
    page_urls.insert(0, f"{SITE}/gallery/")

    # prune asset pages for ids no longer in the sheet
    live = {u.rsplit("/", 1)[1] for u in asset_urls}
    pruned = 0
    for f in adir.glob("*.html"):
        if f.name not in live:
            f.unlink()
            pruned += 1
    if pruned:
        print(f"Pruned {pruned} stale asset pages", flush=True)

    return page_urls, asset_urls, img_entries, total_assets


def write_assets_json(rows):
    """Slim static snapshot of the Sheet for the storefront SPA (data/assets.json).

    The SPA used to download the ENTIRE sheet CSV (26+ MB, slow on-demand
    export from docs.google.com) on every visit. This snapshot keeps only the
    fields js/videos.js actually uses, in the exact object shape it builds,
    and is served same-origin from the GitHub Pages CDN (gzipped, cacheable).
    """
    out = []
    titles = titles_by_id(rows)
    for r in rows:
        fid = (r.get("File_ID") or "").strip()
        title = (r.get("Title") or "").strip()
        thumb = (r.get("Thumbnail_URL") or "").strip()
        preview = (r.get("Preview_URL") or "").strip()
        if not (fid and title and thumb and preview):
            continue
        hr_name = (r.get("HighRes_Filename") or "").strip()
        short_name = short_file_name(hr_name)
        m = re.search(r"_([^_]+)_\.[a-z0-9]+$", hr_name, re.I)
        try:
            price = float((r.get("Price") or "").strip())
        except Exception:
            price = 1
        sub = (r.get("Catagory_Sub") or "").strip()
        out.append({
            "id": fid,
            "title": _deemdash(title),      # Sheet name: search and order records use it
            **({"file": short_name} if short_name else {}),
            "seo_title": titles[fid],       # what cards and the pop-up show
            "category": (r.get("Category") or "").strip(),
            "subcategory": sub,
            **({"subName": shown(sub)} if shown(sub) != sub else {}),
            "sub": (r.get("Sub") or "").strip(),
            "description": _deemdash((r.get("Description") or "").strip()),
            "thumbnail": thumb,
            "preview": preview,
            "price": price,
            "format": (r.get("Format") or "16:9").strip(),
            "resolution": (r.get("Resolution") or "").strip(),
            "tags": _deemdash((r.get("Tags") or "").strip()),
            "featured": (r.get("Featured") or "").strip().lower() in ("true", "1"),
            "fileFormat": m.group(1) if m else "",
            "assetFormat": (r.get("Assets Format") or "").strip(),
            **clip_facts(fid, is_video(preview)),
        })
    ddir = ROOT / "data"
    ddir.mkdir(exist_ok=True)
    payload = json.dumps(out, ensure_ascii=False, separators=(",", ":"))
    wfile(ddir / "assets.json", payload)
    print(f"data/assets.json: {len(out):,} assets · {len(payload.encode('utf-8'))/1e6:.1f} MB raw", flush=True)


def sync_index_meta(total):
    """Keep index.html's SEO copy in step with the real catalogue size.

    The <title>, meta description and the og:/twitter: pairs each carry an
    asset count. They are crawler-facing, so they have to be real text in the
    HTML — setting document.title from JS is not a substitute. That means they
    drift the moment the catalogue grows, which is how they ended up claiming
    15,000+ against a catalogue of 18,084.

    The figure is rounded DOWN to the nearest thousand and written with a "+".
    An exact number would be wrong again after a single upload; "18,000+" stays
    true all the way to 19,000, so a stale build understates rather than
    overstates. The precise count is still shown on the page itself, where it
    is read live from data/assets.json.
    """
    src = ROOT / "index.html"
    if not src.exists():
        print("WARN: index.html not found — meta counts not synced", flush=True)
        return
    text = src.read_text(encoding="utf-8")
    split = text.find("</head>")
    if split == -1:
        print("WARN: no </head> in index.html — meta counts not synced", flush=True)
        return
    head, body = text[:split], text[split:]
    claim = f"{total // 1000 * 1000:,}+"
    new_head, n = re.subn(r"\d{1,3},\d{3}\+", claim, head)
    if n == 0:
        print("WARN: no count token found in index.html <head> — nothing synced", flush=True)
        return
    if new_head == head:
        print(f"index.html meta counts already at {claim}", flush=True)
        return
    wfile(src, new_head + body)
    print(f"index.html: {n} meta count(s) -> {claim} (catalogue {total:,})", flush=True)


def collections_block(tree):
    cols = []
    for cat, subs in tree.items():
        cat_url = f"{SITE}/gallery/{slug(cat)}/"
        n_cat = sum(len(a) for a in subs.values())
        links = "".join(
            f'<li><a href="{cat_url}{slug(sub)}/">{esc(shown(sub))}</a> <span>({len(items):,})</span></li>'
            for sub, items in sorted(subs.items(), key=lambda x: shown(x[0]).lower()))
        cols.append(f'<div class="sfc-group"><h3><a href="{cat_url}">{esc(cat)}</a> <span>({n_cat:,})</span></h3>'
                    f'<ul>{links}</ul></div>')
    css = ("<style>"
           ".sfc{max-width:1200px;margin:56px auto 0;padding:32px 20px 0;border-top:1px solid #DDD6CF;color:#4E4A46}"
           ".sfc h2{font-size:22px;font-weight:700;margin:0 0 20px}"
           ".sfc h3{font-size:15px;font-weight:700;margin:0 0 8px}"
           ".sfc ul{list-style:none;margin:0 0 24px;padding:0;columns:4 220px;column-gap:28px}"
           ".sfc li{break-inside:avoid;font-size:14px;line-height:1.35;padding:5px 0}"
           ".sfc a{color:inherit;text-decoration:none}"
           ".sfc a:hover,.sfc a:focus-visible{text-decoration:underline}"
           ".sfc span{color:#6E6862;font-size:12px;font-weight:400}"
           "body:not(.nm-light) .sfc{color:#F3F4F6;border-color:#3A3F46}"
           "body:not(.nm-light) .sfc span{color:#9CA3AF}"
           "@media (max-width:640px){.sfc ul{columns:2;column-gap:18px}.sfc li{padding:9px 0}}"
           "</style>")
    return (f'{css}<section class="sfc" aria-labelledby="sfc-title"><h2 id="sfc-title">Browse all collections</h2>'
            f'{"".join(cols)}</section>')


def sync_collections_block(tree):
    """Fill the space between the two markers in index.html. Everything else stays untouched."""
    a, b = "<!-- COLLECTIONS START -->", "<!-- COLLECTIONS END -->"
    src = ROOT / "index.html"
    text = src.read_text(encoding="utf-8")
    if text.count(a) != 1 or text.count(b) != 1 or text.index(a) > text.index(b):
        raise SystemExit("STOP: the collections markers in index.html are missing or doubled")
    wfile(src, text[:text.index(a) + len(a)] + "\n" + collections_block(tree) + "\n" + text[text.index(b):])


def extract_shop_ui():
    """Pull the modal stack (login/top-up/download/history/help/about/license…)
    out of browse.html into gallery/shop-ui.html, so the gallery's purchase
    layer always uses the SAME markup as the browse app — single source, no
    drift. Inline <script> blocks are stripped (shop.js re-implements them)."""
    src = ROOT / "index.html"
    if not src.exists():
        print("WARN: index.html not found — shop-ui.html not regenerated", flush=True)
        return
    html_text = src.read_text(encoding="utf-8")
    start = html_text.find('<div id="previewModal"')
    n_anchor = html_text.find('id="notificationMessage"')
    if start == -1 or n_anchor == -1:
        print("WARN: modal markers not found in index.html — shop-ui.html not regenerated", flush=True)
        return
    end = html_text.find("</div>", html_text.find("</p>", n_anchor)) + len("</div>")
    chunk = html_text[start:end]
    chunk = re.sub(r"<script\b.*?</script>", "", chunk, flags=re.S)
    wfile(ROOT / "gallery" / "shop-ui.html",
          "<!-- AUTO-GENERATED from browse.html by tools/build_gallery.py, do not edit -->\n" + chunk)
    print(f"gallery/shop-ui.html: {len(chunk)/1024:.0f} KB extracted from index.html", flush=True)


def write_catalog_json(tree):
    """Tiny category index (name/cover/count) — the storefront paints these
    tiles instantly on load while the full assets.json arrives in background."""
    cats = []
    for cat, subs in tree.items():
        assets = [a for lst in subs.values() for a in lst]
        cover = next((a["thumb"] for a in assets if a["featured"]), assets[0]["thumb"])
        cats.append({"name": cat, "cover": cover, "count": len(assets)})
    ddir = ROOT / "data"
    ddir.mkdir(exist_ok=True)
    wfile(ddir / "catalog.json", json.dumps(cats, ensure_ascii=False, separators=(",", ":")))
    print(f"data/catalog.json: {len(cats)} categories", flush=True)


def xml_esc(s):
    return (str(s or "").replace("&", "&amp;").replace("<", "&lt;")
            .replace(">", "&gt;").replace('"', "&quot;"))


def write_sitemaps(page_urls, asset_urls, img_entries):
    def urlset(urls, freq):
        lines = ['<?xml version="1.0" encoding="UTF-8"?>',
                 '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">']
        for u in urls:
            lines.append(f"  <url><loc>{xml_esc(u)}</loc><changefreq>{freq}</changefreq></url>")
        lines.append("</urlset>")
        return "\n".join(lines)

    wfile(ROOT / "sitemap-gallery.xml", urlset(page_urls, "weekly"))
    wfile(ROOT / "sitemap-assets.xml", urlset(asset_urls, "monthly"))
    idx_lines = ['<?xml version="1.0" encoding="UTF-8"?>',
                 '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">']
    for name in ("sitemap-pages.xml", "sitemap-gallery.xml", "sitemap-assets.xml",
                 "sitemap-images-gallery.xml", "sitemap-videos.xml"):
        idx_lines.append(f"  <sitemap><loc>{xml_esc(f'{SITE}/{name}')}</loc></sitemap>")
    idx_lines.append("</sitemapindex>")
    wfile(ROOT / "sitemap.xml", "\n".join(idx_lines))

    lines = ['<?xml version="1.0" encoding="UTF-8"?>',
             '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"',
             '        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">']
    n = 0
    for page_url, imgs in img_entries:
        if not imgs:
            continue
        lines.append(f"  <url>\n    <loc>{xml_esc(page_url)}</loc>")
        for img, title, caption in imgs:
            lines.append("    <image:image>")
            lines.append(f"      <image:loc>{xml_esc(img)}</image:loc>")
            if title:
                lines.append(f"      <image:title>{xml_esc(title)}</image:title>")
            if caption:
                lines.append(f"      <image:caption>{xml_esc(caption)}</image:caption>")
            lines.append("    </image:image>")
            n += 1
        lines.append("  </url>")
    lines.append("</urlset>")
    wfile(ROOT / "sitemap-images-gallery.xml", "\n".join(lines))
    return n


def write_video_sitemap(tree):
    """Video sitemap — each VIDEO asset page is its own watch page (one prominent
    <video> player + VideoObject + Product/Offer). Diverts video search straight to
    the sales page. content_loc = public mp4. No player_loc: Google
    reports an error on every entry when it is the page itself (2026-12-29)."""
    lines = ['<?xml version="1.0" encoding="UTF-8"?>',
             '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"',
             '        xmlns:video="http://www.google.com/schemas/sitemap-video/1.1">']
    n = 0
    for cat, subs in tree.items():
        for sub, assets in subs.items():
            for a in assets:
                if not a["video"]:
                    continue
                pub = upload_date(a["id"])
                lines.append("  <url>")
                lines.append(f"    <loc>{xml_esc(a['page'])}</loc>")
                lines.append("    <video:video>")
                lines.append(f"      <video:thumbnail_loc>{xml_esc(a['thumb'])}</video:thumbnail_loc>")
                lines.append(f"      <video:title>{xml_esc(a['title'])}</video:title>")
                lines.append(f"      <video:description>{xml_esc(a['desc'] or a['title'])}</video:description>")
                lines.append(f"      <video:content_loc>{xml_esc(a['preview'])}</video:content_loc>")
                if a["sec"]:
                    lines.append(f"      <video:duration>{a['sec']}</video:duration>")
                if pub:
                    lines.append(f"      <video:publication_date>{pub}</video:publication_date>")
                lines.append("      <video:family_friendly>yes</video:family_friendly>")
                lines.append("      <video:live>no</video:live>")
                lines.append("    </video:video>")
                lines.append("  </url>")
                n += 1
    lines.append("</urlset>")
    wfile(ROOT / "sitemap-videos.xml", "\n".join(lines))
    print(f"sitemap-videos.xml: {n} video watch pages", flush=True)
    return n


def write_search_index(tree):
    """Compact search index for AI agents / the stockflow-mcp server.
    Short keys keep it ~4x smaller than assets.json:
      i=id t=title k=keywords c=category s=subcategory f=aspect r=resolution
      v=is_video pr=price th=thumbnail p=preview u=asset(purchase) page"""
    out = []
    for cat, subs in tree.items():
        for sub, assets in subs.items():
            for a in assets:
                out.append({
                    "i": a["id"], "t": a["title"], "k": a["keywords"][:400],
                    "c": cat, "s": sub, "f": a.get("fmt", ""), "r": a["res"],
                    "v": 1 if a["video"] else 0, "pr": a["price"] or "1",
                    "th": a["thumb"], "p": a["preview"], "u": a["page"],
                })
    payload = json.dumps(out, ensure_ascii=False, separators=(",", ":"))
    wfile(ROOT / "data" / "search-index.json", payload)
    print(f"data/search-index.json: {len(out):,} assets · {len(payload.encode('utf-8'))/1e6:.1f} MB raw", flush=True)


def write_seo_metadata_csv(tree):
    """Emit data/metadata_seo.csv — the rule-based SEO metadata for every asset,
    keyed on File_ID. Same fields the Sheet/exporter use, so it can later feed the
    file exporter (metadata_runner.py --overrides) or be pushed back to the Sheet."""
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["File_ID", "SEO_Title", "Alt_Text", "Meta_Description", "Keywords",
                "Category", "Catagory_Sub", "Type", "Resolution"])
    n = 0
    for cat, subs in tree.items():
        for sub, assets in subs.items():
            for a in assets:
                w.writerow([a["id"], a["title"], a["alt"], a["desc"], a["keywords"],
                            cat, sub, "video" if a["video"] else "image", a["res"]])
                n += 1
    wfile(ROOT / "data" / "metadata_seo.csv", buf.getvalue())
    print(f"data/metadata_seo.csv: {n:,} rows of rule-based SEO metadata", flush=True)


def write_llms_txt():
    """llms.txt (overview) and llms-full.txt (one line per topic) from the catalogue.
    Text approved by the user 2026-12-28; generator: tools/make_llms.py (08 Meta & SEO)."""
    assets = json.loads((ROOT / "data" / "assets.json").read_text(encoding="utf-8"))
    pages = (Path(__file__).resolve().parent / "help_topic_pages.txt").read_text(encoding="utf-8").split()
    try:
        req = urllib.request.Request("https://help.stockflow.media/sitemap.xml", headers={"User-Agent": "Mozilla/5.0"})
        live = re.findall(r"<loc>\s*(https://[^<\s]*/collections/[^<\s]*)", urllib.request.urlopen(req, timeout=20).read().decode("utf-8"))
        if len(live) >= len(pages) * 0.9:
            pages = live
    except Exception as e:
        print(f"WARN: help page list not refreshed ({e}), saved list used", flush=True)
    short, full, n, missing = make_llms.build(assets, pages)
    wfile(ROOT / "llms.txt", short)
    wfile(ROOT / "llms-full.txt", full)
    print(f"llms.txt + llms-full.txt: {n} topics", flush=True)


def write_main_sitemap(changed):
    """sitemap-pages.xml: the pages outside the gallery (sitemap.xml is the index of all sitemaps). The gallery and every file have their own sitemaps.
    The date only moves when the catalogue really changed, and index.html carries the same date."""
    src = ROOT / "index.html"
    text = src.read_text(encoding="utf-8")
    m = re.search(r'"dateModified": "(\d{4}-\d\d-\d\d)"', text)
    if not m:
        print("WARN: no dateModified in index.html, sitemap-pages.xml not written", flush=True)
        return
    day = datetime.date.today().isoformat() if changed else m.group(1)
    if day != m.group(1):
        wfile(src, text[:m.start(1)] + day + text[m.end(1):])
    wfile(ROOT / "sitemap-pages.xml", "\n".join([
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
        f"  <url><loc>{SITE}/</loc><lastmod>{day}</lastmod></url>",
        f"  <url><loc>{SITE}/about/</loc></url>",
        "</urlset>"]) + "\n")


def write_merchant_feed(tree):
    """Google Merchant Center product feed (RSS 2.0 + g: namespace) -> feed-merchant.xml.
    NB: digital downloads are often unsupported for Shopping ads; submitted for
    free listings — worst case Google disapproves items, nothing breaks."""
    items = []
    for cat, subs in tree.items():
        for sub, assets in subs.items():
            for a in assets:
                try:
                    price = f"{float(a['price'] or 1):.2f}"
                except Exception:
                    price = "1.00"
                kind = "Stock Video Clip" if a["video"] else "Stock Image"
                media = "Video" if a["video"] else "Image"
                rl = res_label(a["res"]) or "HD"
                desc = (a["desc"] or a["title"])[:4900]
                items.append(
                    "  <item>\n"
                    f"    <g:id>{xml_esc(a['id'])}</g:id>\n"
                    f"    <g:title>{xml_esc(a['title'][:150])}</g:title>\n"
                    f"    <g:description>{xml_esc(desc)}</g:description>\n"
                    f"    <g:link>{xml_esc(a['page'])}</g:link>\n"
                    f"    <g:image_link>{xml_esc(a['thumb'] if a['video'] else a['preview'])}</g:image_link>\n"
                    f"    <g:price>{price} USD</g:price>\n"
                    "    <g:availability>in_stock</g:availability>\n"
                    "    <g:condition>new</g:condition>\n"
                    "    <g:brand>Stockflow.media</g:brand>\n"
                    "    <g:identifier_exists>no</g:identifier_exists>\n"
                    "    <g:google_product_category>Media &gt; Digital Goods &amp; Currency</g:google_product_category>\n"
                    f"    <g:product_type>{xml_esc(cat)} &gt; {xml_esc(sub)}</g:product_type>\n"
                    f"    <g:custom_label_0>{xml_esc(kind)}</g:custom_label_0>\n"
                    f"    <g:custom_label_1>{xml_esc(rl)}</g:custom_label_1>\n"
                    f"    <g:custom_label_2>{xml_esc(media)}</g:custom_label_2>\n"
                    f"    <g:custom_label_3>{xml_esc(cat)}</g:custom_label_3>\n"
                    "  </item>")
    feed = ('<?xml version="1.0" encoding="UTF-8"?>\n'
            '<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">\n<channel>\n'
            "  <title>Stockflow.media, Royalty-Free Stock Images &amp; Footage</title>\n"
            f"  <link>{SITE}/</link>\n"
            "  <description>Premium 8K stock images and 4K footage, royalty-free, instant download.</description>\n"
            + "\n".join(items) + "\n</channel>\n</rss>")
    wfile(ROOT / "feed-merchant.xml", feed)
    print(f"feed-merchant.xml: {len(items):,} products", flush=True)


def write_rss(tree, newest_n=100):
    """Plain RSS of the newest assets -> feed.xml (Pinterest auto-publish,
    FeedHive, Zapier, readers). Sorted by File_ID (date-prefixed) descending."""
    flat = [a for subs in tree.values() for assets in subs.values() for a in assets]
    flat.sort(key=lambda a: a["id"], reverse=True)
    items = []
    for a in flat[:newest_n]:
        d = upload_date(a["id"])
        # Larger, tall preview image for pins/social; videos use their still thumbnail.
        img = a["thumb"] if a["video"] else (a["preview"] or a["thumb"])
        items.append(
            "  <item>\n"
            f"    <title>{xml_esc(a['title'])}</title>\n"
            f"    <link>{xml_esc(a['page'])}</link>\n"
            f"    <guid isPermaLink=\"true\">{xml_esc(a['page'])}</guid>\n"
            f"    <description>{xml_esc((a['desc'] or a['title'])[:500])}</description>\n"
            f"    <pubDate>{d}T00:00:00Z</pubDate>\n"
            f"    <enclosure url=\"{xml_esc(img)}\" type=\"image/webp\" length=\"0\"/>\n"
            f"    <media:content url=\"{xml_esc(img)}\" medium=\"image\" type=\"image/webp\"/>\n"
            f"    <media:thumbnail url=\"{xml_esc(a['thumb'])}\"/>\n"
            "  </item>")
    feed = ('<?xml version="1.0" encoding="UTF-8"?>\n'
            '<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">\n<channel>\n'
            "  <title>Stockflow.media, New Stock Assets</title>\n"
            f"  <link>{SITE}/</link>\n"
            "  <description>Newest royalty-free 8K images and 4K footage on Stockflow.media.</description>\n"
            + "\n".join(items) + "\n</channel>\n</rss>")
    wfile(ROOT / "feed.xml", feed)
    print(f"feed.xml: newest {min(newest_n, len(flat))} assets", flush=True)


def write_robots():
    wfile(ROOT / "robots.txt",
          "# Search engines and AI search are welcome.\n"
          "User-agent: *\n"
          "Content-Signal: search=yes,ai-train=no,use=reference\n"
          "Allow: /\n"
          "\n"
          "# These four may also use the public pages for AI training.\n"
          "User-agent: GPTBot\n"
          "User-agent: ClaudeBot\n"
          "User-agent: Google-Extended\n"
          "User-agent: Applebot-Extended\n"
          "Content-Signal: search=yes,ai-train=yes\n"
          "Allow: /\n"
          "\n"
          "# Other AI training crawlers are not allowed.\n"
          "User-agent: Amazonbot\n"
          "User-agent: Bytespider\n"
          "User-agent: CCBot\n"
          "User-agent: Diffbot\n"
          "User-agent: omgili\n"
          "User-agent: anthropic-ai\n"
          "User-agent: Claude-Web\n"
          "User-agent: cohere-ai\n"
          "User-agent: MistralAI-Training\n"
          "User-agent: meta-externalagent\n"
          "User-agent: GoogleOther\n"
          "User-agent: Baiduspider\n"
          "User-agent: PetalBot\n"
          "User-agent: AwarioSmartBot\n"
          "User-agent: AwarioRssBot\n"
          "User-agent: Google-CloudVertexBot\n"
          "User-agent: QualifiedBot\n"
          "User-agent: Cotoyogi\n"
          "User-agent: ICC-Crawler\n"
          "User-agent: atlassian-bot\n"
          "User-agent: FishBot\n"
          "User-agent: BorderxBot\n"
          "User-agent: NavuBot\n"
          "User-agent: SemrushBot-SWA\n"
          "User-agent: WARDBot\n"
          "User-agent: magpie-crawler\n"
          "User-agent: KimiBot\n"
          "User-agent: CitibotSiteCrawler\n"
          "Disallow: /\n"
          "\n"
          f"Sitemap: {SITE}/sitemap.xml\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--csv", default="", help="build from a saved CSV instead of fetching")
    args = ap.parse_args()

    rows = fetch_rows(args.csv or None)
    before = _written["new"]
    write_assets_json(rows)
    catalogue_changed = _written["new"] > before
    tree = load_assets(rows)
    write_catalog_json(tree)
    cats = len(tree)
    subs = sum(len(s) for s in tree.values())
    print(f"Hierarchy: {cats} categories, {subs} subcategories", flush=True)

    page_urls, asset_urls, img_entries, total = build(tree)
    sync_index_meta(total)
    sync_collections_block(tree)
    extract_shop_ui()
    n_imgs = write_sitemaps(page_urls, asset_urls, img_entries)
    n_vids = write_video_sitemap(tree)
    write_merchant_feed(tree)
    write_rss(tree)
    write_search_index(tree)
    write_seo_metadata_csv(tree)
    write_llms_txt()
    write_main_sitemap(catalogue_changed)
    write_robots()
    print(f"DONE: {len(page_urls)} listing pages · {len(asset_urls):,} asset pages · "
          f"{total:,} assets · {n_imgs:,} images in sitemap", flush=True)
    print(f"Files written: {_written['new']:,} changed, {_written['same']:,} unchanged", flush=True)


if __name__ == "__main__":
    main()
