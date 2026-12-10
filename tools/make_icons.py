"""Generates the extension icons (no external deps): rounded square + text bars."""
import struct, zlib, os

def png(path, size):
    # palette
    bg = (31, 92, 68)
    fg = (240, 248, 244)
    accent = (79, 174, 132)

    px = [[(0, 0, 0, 0) for _ in range(size)] for _ in range(size)]
    r = max(2, size // 5)

    def inside_round(x, y):
        # rounded-rect mask
        if r <= x < size - r or r <= y < size - r:
            return True
        cx = r if x < r else size - 1 - r
        cy = r if y < r else size - 1 - r
        return (x - cx) ** 2 + (y - cy) ** 2 <= r * r + r

    for y in range(size):
        for x in range(size):
            if not inside_round(x, y):
                continue
            px[y][x] = bg + (255,)

    # three "text lines"
    pad = max(3, size // 5)
    lh = max(1, size // 9)
    gaps = [size * 0.30, size * 0.48, size * 0.66]
    widths = [1.0, 1.0, 0.6]
    for gap, w in zip(gaps, widths):
        y0 = int(gap)
        x_start = pad
        x_end = int(pad + (size - 2 * pad) * w)
        for y in range(y0, min(size, y0 + lh)):
            for x in range(x_start, x_end):
                if inside_round(x, y):
                    px[y][x] = fg + (255,)

    # accent dot bottom-right
    if size >= 32:
        cxp, cyp, rad = size - max(4, size // 6), size - max(4, size // 6), max(1, size // 12)
        for y in range(size):
            for x in range(size):
                if (x - cxp) ** 2 + (y - cyp) ** 2 <= rad * rad and inside_round(x, y):
                    px[y][x] = accent + (255,)

    raw = b''.join(b'\x00' + b''.join(bytes(px[y][x]) for x in range(size)) for y in range(size))

    def chunk(tag, data):
        c = struct.pack('>I', len(data)) + tag + data
        return c + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)

    out = b'\x89PNG\r\n\x1a\n'
    out += chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0))
    out += chunk(b'IDAT', zlib.compress(raw, 9))
    out += chunk(b'IEND', b'')
    with open(path, 'wb') as f:
        f.write(out)
    return len(out)

os.makedirs('icons', exist_ok=True)
for s in (16, 48, 128):
    n = png(f'icons/icon{s}.png', s)
    print(f'icon{s}.png {n} bytes')