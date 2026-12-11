#!/usr/bin/env python3
"""Generate the "TTRG" logo: each letter is a small traversal-risk graph.

Like the planner, nodes are sampled inside the free space (here: the letter shape) with a minimum
spacing, nearby nodes are connected when the edge stays inside the shape, and every edge is colored
by its clearance to the shape boundary (pale in the middle of a stroke, red near its border).

    python3 docs/tools/make_ttrg_logo.py            # writes docs/static/images/ttrg_logo.svg
    python3 docs/tools/make_ttrg_logo.py --seed 7   # different random layout

Only needs numpy.
"""
import argparse
import math
from pathlib import Path

import numpy as np

# ---------------------------------------------------------------- letter skeletons
# Letters live on a grid 6 units tall; each stroke is a polyline, drawn with thickness STROKE.
STROKE = 1.9
LETTER_GAP = 0.65  # empty space between neighbouring letters


def arc(cx, cy, rx, ry, a0, a1, n=24):
    a = np.radians(np.linspace(a0, a1, n))
    return list(zip(cx + rx * np.cos(a), cy + ry * np.sin(a)))


LETTERS = {
    'T': {'width': 4.4, 'strokes': [[(0, 6), (4.4, 6)], [(2.2, 6), (2.2, 0)]]},
    'R': {'width': 4.2, 'strokes': [
        [(0, 0), (0, 6)],
        [(0, 6), (2.3, 6)] + arc(2.3, 4.5, 1.6, 1.5, 90, -90)[1:] + [(0, 3)],
        [(1.7, 3), (4.0, 0)],
    ]},
    'G': {'width': 4.6, 'strokes': [
        arc(2.4, 3.0, 2.3, 3.0, 50, 345, 40) + [(4.6, 2.6), (4.6, 2.7)],
        [(4.6, 0.9), (4.6, 2.7), (2.7, 2.7)],
    ]},
}


def seg_dist(p, a, b):
    """Distance from points p (N,2) to segment ab."""
    a, b = np.asarray(a, float), np.asarray(b, float)
    ab = b - a
    t = np.clip(((p - a) @ ab) / max(ab @ ab, 1e-12), 0, 1)
    return np.linalg.norm(p - (a + t[:, None] * ab), axis=1)


class Shape:
    def __init__(self, strokes, offset):
        self.segs = []
        for s in strokes:
            pts = [(x + offset, y) for x, y in s]
            self.segs += list(zip(pts[:-1], pts[1:]))

    def skeleton_dist(self, p):
        p = np.atleast_2d(p)
        return np.min([seg_dist(p, a, b) for a, b in self.segs], axis=0)

    def clearance(self, p):
        """Distance to the letter's border (positive inside)."""
        return STROKE / 2 - self.skeleton_dist(p)


# ---------------------------------------------------------------- graph per letter
def sample_nodes(shape, bbox, spacing, rng, tries=6000):
    (x0, y0), (x1, y1) = bbox
    nodes = []
    for _ in range(tries):
        p = np.array([rng.uniform(x0, x1), rng.uniform(y0, y1)])
        if shape.clearance(p)[0] < 0.12:
            continue
        if nodes and np.min(np.linalg.norm(np.array(nodes) - p, axis=1)) < spacing:
            continue
        nodes.append(p)
    return np.array(nodes)


def wire_edges(shape, nodes, radius):
    edges = []
    for i in range(len(nodes)):
        for j in range(i + 1, len(nodes)):
            d = np.linalg.norm(nodes[i] - nodes[j])
            if d > radius:
                continue
            ts = np.linspace(0, 1, 7)[:, None]
            pts = nodes[i] + ts * (nodes[j] - nodes[i])
            clr = shape.clearance(pts)
            if clr.min() < 0.02:  # edge leaves the letter
                continue
            edges.append((i, j, float(clr[len(clr) // 2])))  # clearance at the edge midpoint
    return edges


# ---------------------------------------------------------------- colors
RISK_STOPS = [(0.0, '#f6c9c0'), (0.5, '#ef8a72'), (1.0, '#b5001f')]
NODE_COLOR = '#16a34a'


def ramp(x):
    x = min(1.0, max(0.0, x))
    for (a, ca), (b, cb) in zip(RISK_STOPS[:-1], RISK_STOPS[1:]):
        if x <= b:
            f = (x - a) / (b - a)
            c0 = [int(ca[k:k + 2], 16) for k in (1, 3, 5)]
            c1 = [int(cb[k:k + 2], 16) for k in (1, 3, 5)]
            return '#' + ''.join(f'{round(u + (v - u) * f):02x}' for u, v in zip(c0, c1))
    return RISK_STOPS[-1][1]


# ---------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--text', default='TTRG')
    ap.add_argument('--seed', type=int, default=3)
    ap.add_argument('--spacing', type=float, default=0.75, help='min node spacing (letter height = 6)')
    ap.add_argument('--radius', type=float, default=1.6, help='max edge length')
    ap.add_argument('--out', default=str(Path(__file__).resolve().parents[1] / 'static/images/ttrg_logo.svg'))
    args = ap.parse_args()

    rng = np.random.default_rng(args.seed)
    pad = STROKE / 2 + 0.05  # tight: the stroke border plus a node radius
    x = 0.0
    lines, dots = [], []
    for ch in args.text:
        spec = LETTERS[ch]
        shape = Shape(spec['strokes'], x)
        bbox = ((x - STROKE / 2, -STROKE / 2), (x + spec['width'] + STROKE / 2, 6 + STROKE / 2))
        nodes = sample_nodes(shape, bbox, args.spacing, rng)
        for i, j, clr in wire_edges(shape, nodes, args.radius):
            risk = 1 - clr / (0.8 * STROKE / 2)  # 0 = stroke centre, 1 = near the border
            (ax, ay), (bx, by) = nodes[i], nodes[j]
            lines.append((risk, f'<line x1="{ax:.3f}" y1="{6 - ay:.3f}" x2="{bx:.3f}" y2="{6 - by:.3f}" '
                                f'stroke="{ramp(risk)}"/>'))
        dots += [f'<circle cx="{px:.3f}" cy="{6 - py:.3f}" r="0.18"/>' for px, py in nodes]
        x += spec['width'] + STROKE + LETTER_GAP

    lines.sort(key=lambda t: t[0])  # draw riskier (redder) edges on top
    x_min, x_max = -pad, x - LETTER_GAP - STROKE + pad
    y_min, y_max = -pad, 6 + pad
    w, h = x_max - x_min, y_max - y_min
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{x_min:.3f} {y_min:.3f} {w:.3f} {h:.3f}" '
        f'role="img" aria-label="{args.text}">\n'
        f'<title>{args.text}</title>\n'
        f'<g stroke-width="0.16" stroke-linecap="round">\n' + '\n'.join(l for _, l in lines) + '\n</g>\n'
        f'<g fill="{NODE_COLOR}">\n' + '\n'.join(dots) + '\n</g>\n</svg>\n'
    )
    Path(args.out).write_text(svg)
    print(f'wrote {args.out}: {len(dots)} nodes, {len(lines)} edges, aspect {w / h:.2f}')


if __name__ == '__main__':
    main()
