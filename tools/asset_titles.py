"""Unique, readable page titles for stock assets. Pure text rules: no AI, no network, no cost.

make_titles(rows) -> {File_ID: title}. rows = Sheet rows (dicts), any order.
Lower File_IDs are named first, so new files with higher IDs do not rename pages already online.
"""
import re

MAX_SUBJECT = 66
LONG_SUBJECT = 92  # keeps every title within the 150 characters a shopping feed allows
SMALL = {'a', 'an', 'the', 'and', 'or', 'of', 'in', 'on', 'at', 'to', 'by', 'for', 'with', 'from', 'over', 'under', 'into', 'near', 'as'}
DANGLING = SMALL | {'against', 'across', 'beside', 'between', 'through', 'while', 'its', 'their', 'featuring', 'including', 'surrounded', 'accompanied', 'topped', 'filled', 'garnished', 'served', 'placed', 'arranged', 'displayed', 'various', 'is', 'are', 'being', 'behind', 'above', 'below', 'under', 'around', 'along', 'beneath', 'inside', 'during', 'without', 'toward', 'towards', 'onto', 'that', 'other', 'some', 'several'}
CAMERA = re.compile(r'(,|;|\s-)\s*[^,;]*\b(camera|push-in|pull-back|pull-out|zoom|dolly|tracking shot|slow motion|orbit|panning|pan (left|right)|static shot)\b.*$', re.I)
FILLER = re.compile(r'^(a|an|the)\s+', re.I)
BREAK = {'and', 'or', 'of', 'in', 'on', 'at', 'to', 'by', 'for', 'with', 'from', 'over', 'under', 'into', 'near', 'as', 'against', 'across', 'beside', 'between', 'through', 'while', 'featuring', 'including', 'surrounded', 'accompanied', 'topped', 'filled', 'garnished', 'served', 'placed', 'arranged', 'displayed', 'behind', 'above', 'below', 'around', 'along', 'beneath', 'inside', 'during', 'without', 'toward', 'towards', 'onto', 'that', 'amid', 'among', 'showing', 'revealing', 'highlighting', 'consistent', 'detailing', 'under', 'adorned', 'decorated', 'set'}
SPELL = {'chiken': 'chicken', 'remen': 'ramen', 'stake': 'steak', 'suzhi': 'sushi', 'buritos': 'burritos', 'caf\ufffd': 'caf\u00e9', 'caf\ufffd\ufffd': 'caf\u00e9', 'saut\ufffded': 'saut\u00e9ed'}
# A cut title must not end on a word that needs the next one: '... Tardigrade Suspended', '... of a Beautifully'
HANGING = re.compile(r'(ed|ly)$', re.I)
KEEP_END = {'bed', 'seed', 'seaweed', 'weed', 'reed', 'feed', 'flatbread', 'butterfly', 'jelly', 'belly', 'family', 'assembly', 'idly', 'lily', 'holly', 'fly', 'speed', 'breed', 'infrared'}
HANGING_WORDS = {'red', 'green', 'golden', 'colorful', 'attaching', 'interwoven', 'feature', 'features', 'show', 'shows', 'showing', 'displaying', 'surrounding', 'carpeting', 'laden', 'wooden', 'softly', 'creating', 'forming', 'overlooking', 'invading'}
VIDEO = ('.mp4', '.mov', '.m4v', '.webm')


def clean(text):
    text = re.sub(r'\s*\u2014\s*', ', ', text or '')
    text = re.sub(r'[_\s*#]+', ' ', text)
    text = re.sub(r'[\w\ufffd]+', lambda m: SPELL.get(m.group(0).lower(), m.group(0)), text)
    return text.replace('\ufffd', '').strip(' .,;-')


def clean_topic(text):
    # 'Tea green tea' -> 'Green Tea', 'Fractal Swirling fractals' -> 'Swirling Fractals'
    w = clean(text).split()
    stem = lambda x: x.lower().rstrip('s')
    w = [x for i, x in enumerate(w) if stem(x) not in {stem(y) for y in w[i + 1:]}]
    return title_case(' '.join(w))


def title_case(text):
    out = []
    for i, w in enumerate(text.split()):
        if i and w.lower() in SMALL:
            out.append(w.lower())
        elif w[:1].islower():
            out.append(w[:1].upper() + w[1:])
        else:
            out.append(w)
    return ' '.join(out)


def shorten(text, limit=MAX_SUBJECT):
    words, out = text.split(), []
    for w in words:
        if len(' '.join(out + [w])) > limit:
            break
        out.append(w)
    if len(out) < len(words):
        # the text was cut: go back to the start of the last phrase, so no title ends with '... on a Wooden'
        for i in range(len(out) - 1, 1, -1):
            if len(' '.join(out[:i])) < limit * 0.42:
                break
            if out[i - 1].endswith((',', ';')) or out[i].strip(',;').lower() in BREAK:
                out = out[:i]
                break
    cut = len(out) < len(words)

    def hanging(w):
        w = w.strip(',;').lower()
        return w in DANGLING or (cut and w not in KEEP_END and (w in HANGING_WORDS or HANGING.search(w)))
    while len(out) > 2 and hanging(out[-1]):
        out.pop()
    result = ' '.join(out).strip(' ,;')
    if result.count('(') > result.count(')'):
        result = result[:result.rindex('(')].strip(' ,;')
    if cut and len(result) < 24 and limit < LONG_SUBJECT:
        return shorten(text, LONG_SUBJECT)  # too little left to describe the file: take the longer phrase
    return result


def shape_and_size(resolution, video):
    nums = [int(x) for x in re.findall(r'\d+', resolution or '')[:2]]
    kind = 'Stock Video' if video else 'Stock Image'
    if len(nums) < 2:
        return kind
    w, h = nums
    if w > h * 1.05 or h > w * 1.05:
        big = max(w, h)
        label = '8K ' if big >= 7600 else '4K ' if big >= 3800 else ''
        return ('Wide ' if w > h else 'Vertical ') + label + kind
    return 'Square ' + kind + ' %dx%d' % (w, h)  # a square is neither true 4K nor true 8K: say the real size


def has_topic(topic, text):
    low = text.lower()
    words = re.findall(r'[a-z]{3,}', topic.lower())
    hits = sum((x[:-1] if x.endswith('s') else x) in low for x in words)
    return hits * 2 > len(words) or not words


def candidates(row):
    raw = clean(row.get('Description') or row.get('Meta_Description'))
    topic = clean_topic(row.get('Sub') or row.get('Catagory_Sub'))
    full = FILLER.sub('', raw)
    subject = FILLER.sub('', clean(CAMERA.sub('', raw))) or full
    if not subject:
        subject = topic
    if has_topic(topic, shorten(subject)):
        yield shorten(subject)
    # name the topic when the description does not say it, or to tell two files apart
    yield topic + ': ' + shorten(subject, MAX_SUBJECT - 4)
    yield topic + ': ' + shorten(subject, LONG_SUBJECT)
    used = subject.lower() + ' ' + topic.lower()
    for tag in re.split(r'[,;]', row.get('Keywords') or row.get('Tags') or ''):
        tag = clean(tag)
        if 3 < len(tag) < 28 and tag.lower() not in used and not re.search(r'\d|stock|royalty|footage|video|image|photo|wide|square|vertical|landscape|portrait', tag, re.I):
            yield topic + ': ' + shorten(subject, MAX_SUBJECT - 4) + ', ' + tag


def make_titles(rows):
    out, seen = {}, set()
    for row in sorted(rows, key=lambda r: r.get('File_ID') or ''):
        fid = (row.get('File_ID') or '').strip()
        video = (row.get('Preview_URL') or '').split('?')[0].lower().endswith(VIDEO)
        tail = shape_and_size(row.get('Resolution'), video)
        last = ''
        for c in candidates(row):
            last = title_case(c)
            title = last + ', ' + tail
            if title.lower() not in seen:
                break
        else:
            title = last + ', ' + tail + ' (' + fid + ')'  # last resort, always unique
        seen.add(title.lower())
        out[fid] = title
    return out
