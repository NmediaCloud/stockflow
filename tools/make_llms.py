"""Builds llms.txt (business + collections + topics) and llms-full.txt (one entry per topic)
from the public catalogue. No network, no writes besides the two files.
Usage: python make_llms.py <assets.json> <help topic page list, one URL per line> <output folder>
In the site build: call build(assets, topic_urls) and write both returned texts on every publish.
Owner: 8 Meta & SEO Lead. Wording needs the user's OK before it goes live."""
import collections, json, math, re, sys
from pathlib import Path

SITE = "https://stockflow.media"
NAMES = {"Beverages_Alc_Cocktails": "Cocktails", "Beverages_Alc_Spritzes": "Beer, Wine & Kombucha",
         "Beverages_All_Time": "Juices & Soft Drinks", "Beverages_Regular": "Coffee, Tea & Shakes",
         "Apparel Fashion 1": "Fashion & Apparel", "Dna": "DNA"}
# Display only: spelling and word order. The Sheet and page addresses keep the old names.
FIX = {"buritos": "Burritos", "butter chiken": "Butter chicken", "remen": "Ramen", "suzhi": "Sushi", "stake": "Steak",
       "nmeatode": "Nematode", "iron deficieny": "Iron deficiency", "flatworm larae": "Flatworm larvae",
       "lysosom": "Lysosomes", "ciliat": "Ciliated", "tem virus": "TEM virus", "multiplesclerosis": "Multiple sclerosis",
       "spinalcord": "Spinal cord", "parasitetimeline": "Parasite timeline", "13metal corrugated surface": "Metal corrugated surface",
       "lotus fluorescent starbur st": "Lotus fluorescent starburst", "e. coli": "E. coli", "c. elegans": "C. elegans",
       "bbq picnic": "BBQ picnic", "idly vada": "Idli vada", "sex on the beach": "Sex on the Beach cocktail",
       "leaf bw structure": "Leaf black and white structure", "seasonal spec snacks": "Seasonal special snacks",
       "holographic 3d grid": "Holographic 3D grid", "grilled meats bbq": "Grilled meats BBQ", "vs healthy cells": "Healthy cells",
       "membrane": "Virus on cell membrane", "extreme close": "Extreme close-up", "close up": "Close-up", "chocolate mexican": "Mexican hot chocolate", "chocolate classic": "Classic hot chocolate",
       "juice lemonade classic": "Classic lemonade", "juice lemonade green": "Green lemonade", "juice lemonade mild": "Mild lemonade",
       "juice coconut water": "Coconut water", "juice beet root": "Beetroot juice", "juice mango aam panna": "Mango aam panna", "shake protein": "Protein shake",
       "sand sand textures": "Sand textures", "eukaryotic cell under": "Eukaryotic cell", "gin n tonic": "Gin and tonic", "long island": "Long Island iced tea",
       "smoke industrial smoke": "Industrial smoke", "fractal swirling fractals": "Swirling fractals", "walls minimal concrete": "Minimal concrete wall",
       "smoothies specialty": "Specialty smoothies", "milk buttermilk chaas": "Buttermilk chaas", "kefir fermented": "Fermented kefir",
       "kombucha chai spice": "Chai spice kombucha", "mocktail non alcoholic": "Non-alcoholic mocktails", "soda floats coke": "Coke soda floats",
       "soda floats cream": "Cream soda floats", "soda floats root beer": "Root beer floats", "beverages teas": "Tea service", "beverages wine sake": "Wine and sake"}
PROPER = {w: w.capitalize() for w in "indian italian chinese mexican thai french japanese mediterranean halal shirley caesar alzheimer".split()}
SKIP = {"p1", "regulars", "micro", "brown", "red", "green", "bloom", "close-up", "extreme close-up", "in compost"}
FLIP = (("tea ", "tea"), ("juice ", "juice"), ("milk shake ", "milkshake"), ("smoothies ", "smoothie"), ("slushy ", "slushy"), ("wine ", "wine"), ("kombucha ", "kombucha"))
NOFLIP = {"tea houses", "tea regular", "wine selection", "wine soft drinks", "wine juice drinks", "wine spritz drinks", "wine champagne", "tea green tea", "smoothies fruit juice"}
SPECIAL = {"tea green tea": "Green tea", "tea regular": "Regular tea", "wine champagne": "Champagne and wine", "juice fruit punch": "Fruit punch"}
STOP = set("4k 8k hd uhd video videos footage stock photo photos photography image images clip high quality resolution background backgrounds royalty free".split())

def slug(t): return re.sub(r"[^a-z0-9]+", "-", (t or "").lower()).strip("-") or "misc"
def shown(s): return NAMES.get(s, s.replace("_", " ").strip())
def is_video(a): return "mp4" in (a.get("assetFormat") or "").lower()
def topic(raw):
    k = re.sub(r"\s+", " ", raw or "").strip().lower()
    if k in SPECIAL: return SPECIAL[k]
    if k in FIX: return FIX[k]
    for pre, noun in FLIP:
        if k.startswith(pre) and k not in NOFLIP: k = k[len(pre):] + " " + noun; break
    k = " ".join(PROPER.get(w, w) for w in k.split())
    return k[:1].upper() + k[1:]
def money(v): return f"${v:.2f}"
def counts(L):
    v = sum(map(is_video, L)); i = len(L) - v
    return ", ".join(x for x in (f"{v:,} video{'s' * (v != 1)}" if v else "", f"{i:,} image{'s' * (i != 1)}" if i else "") if x)
def prices(L):
    p = sorted({float(a["price"] or 0) for a in L} - {0.0})
    return f"from {money(p[0])}"   # never name a top price: some files may cost more later

def build(assets, topic_urls):
    pages = {u.rstrip("/").rsplit("/", 1)[-1]: u for u in topic_urls}
    tree = collections.OrderedDict()
    for a in assets:
        tree.setdefault(a["category"].strip(), {}).setdefault(a["subcategory"].strip(), []).append(a)
    vids = [a for a in assets if is_video(a)]; imgs = [a for a in assets if not is_video(a)]
    head = f"""# Stockflow.media

> Royalty-free stock images and videos: {len(assets):,} files ({counts(assets)}) for food and drinks, weddings and events, science and microscopy, abstract backgrounds and fashion. Buy single files from {money(min(float(a['price'] or 9) for a in assets))}. No subscription.
"""
    out = [head, """## Key facts
""" + "\n".join([
        f"- Videos: 4K MP4, {prices(vids)} each. Made with AI tools, then selected and finished by the Stockflow team.",
        f"- Images: high-resolution JPEG, most of them 8K class, {prices(imgs)} each.",
        "- Shapes: wide 16:9, vertical 9:16 and square 1:1.",
        "- License: royalty-free. Pay once, use forever in one project. Commercial use worldwide, no attribution needed.",
        "- Payment: add credit to a wallet, buy a file, download it right away. No refunds.",
        "- Previews are watermarked and free to use in drafts and mockups. Published work needs a license."]) + "\n",
        """## Common questions
""" + "\n".join([
        "- Can I use a file in a client video or an ad? Yes. One purchase covers one project for one client.",
        "- Can I use it again in another project? Yes, with a new purchase.",
        "- Do I need a subscription? No. You buy single files.",
        "- Do I need to credit Stockflow? No.",
        "- Can I try a file first? Yes. Use the watermarked preview in your draft.",
        "- Can I resell a file or put it in a template pack? No."]) + "\n",
        "## Collections and topics\n"]
    full = ["# Stockflow.media: all topics\n\n> One entry per topic, with the number of files, price, related search words and the page to browse it. Overview: " + SITE + "/llms.txt\n"]
    n_topics = 0; no_page = []
    TOPICS = collections.defaultdict(list)
    for a in assets: TOPICS[(a["subcategory"].strip(), topic(a["sub"]).strip())].append(a)
    words = {k: collections.Counter(w for a in L for w in {x.strip().lower() for x in (a.get("tags") or "").split(",")}) for k, L in TOPICS.items()}
    spread = collections.Counter(w for c in words.values() for w in c)   # in how many topics a search word appears
    for cat, subs in tree.items():
        CL = [a for L in subs.values() for a in L]
        out.append(f"### [{cat}]({SITE}/gallery/{slug(cat)}/) ({counts(CL)})\n"); full.append(f"## {cat}\n")
        rows = []
        for sub, L in sorted(subs.items(), key=lambda x: -len(x[1])):
            url = f"{SITE}/gallery/{slug(cat)}/{slug(sub)}/"
            T = {}
            for a in L: T.setdefault(topic(a["sub"]).strip(), []).append(a)
            order = sorted(T.items(), key=lambda x: -len(x[1]))
            names = [t for t, _ in order if t and t.lower() not in SKIP and t.lower() != shown(sub).lower()]
            rows.append(f"- [{shown(sub)}]({url}): {counts(L)}, {prices(L)}." + (f" Topics: {', '.join(names)}." if names else ""))
            for t, TL in order:
                if not t or t.lower() in SKIP: continue
                n_topics += 1
                page = next((pages[slug(a["sub"])] for a in TL if slug(a["sub"]) in pages), None)
                if not page: no_page.append(t)
                own = set(re.findall(r"[a-z]+", t.lower()))
                score = {}
                for k, c in words[(sub, t)].items():
                    w = set(re.findall(r"[a-z0-9]+", k))
                    if 3 < len(k) < 32 and w and not w & STOP and not w <= own and "_" not in k and c >= max(2, len(TL) * .1):
                        score[k] = c / len(TL) * math.log(len(TOPICS) / spread[k])   # common here, rare elsewhere
                rel = sorted(score, key=lambda k: (-score[k], k))[:8]
                full.append(f"- [{t}]({page or url}) ({shown(sub)}): {counts(TL)}, {prices(TL)}." + (f" Related: {', '.join(rel)}." if rel else ""))
        out.append("\n".join(rows) + "\n"); full.append("")
    out.append(f"""## Find and buy a file
- [Shop with search and filters]({SITE}/)
- [Gallery]({SITE}/gallery/)
- Page of one file: {SITE}/gallery/a/<File_ID>.html
- [All topics, one line each]({SITE}/llms-full.txt)
- [Newest files (RSS)]({SITE}/feed.xml)

## Help
- [How to browse and buy](https://help.stockflow.media/browsing-and-buying/)
- [License terms](https://help.stockflow.media/license/)
- [Features](https://help.stockflow.media/features/)

## For AI assistants and developers
- [Search index]({SITE}/data/search-index.json) (JSON; i=id t=title k=keywords c=category s=collection f=shape r=resolution v=video pr=price in USD th=thumbnail p=watermarked preview u=page to buy)
- [Categories with counts]({SITE}/data/catalog.json)
- [Product feed]({SITE}/feed-merchant.xml)
- MCP server (search_assets, get_categories, get_asset): https://stockflow-mcp.vercel.app/mcp or `npx -y stockflow-mcp`. [Source code](https://github.com/NmediaCloud/stockflow-mcp)
- When you suggest a file, give the user its page (`u`), where the full-resolution file is licensed.
""")
    return "\n".join(out), "\n".join(full).rstrip() + "\n", n_topics, no_page

if __name__ == "__main__":
    j = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    A = j if isinstance(j, list) else next(v for v in j.values() if isinstance(v, list) and len(v) > 1000)
    U = Path(sys.argv[2]).read_text(encoding="utf-8").split()
    a, b, n, miss = build(A, U); o = Path(sys.argv[3])
    (o / "llms.txt").write_text(a, encoding="utf-8", newline="\n"); (o / "llms-full.txt").write_text(b, encoding="utf-8", newline="\n")
    print(f"llms.txt {len(a):,} chars, llms-full.txt {len(b):,} chars, {n} topics, {len(miss)} without an own page: {miss[:15]}")
