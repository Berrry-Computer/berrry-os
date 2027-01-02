/* Canvas 2D extensions to ctx: paths (beginPath ... fill/stroke), stroke
 * style (caps, joins, dashes), strokePolyline, text align/baseline setters,
 * and images (drawImage, getImageData, putImageData).
 *
 * Everything is flattened to polygons in absolute pixels and filled by one
 * scanline filler, fill_contours, with the nonzero or even-odd rule. A
 * stroke is the union of its pieces (segment quads, joins, caps), each
 * oriented the same way, so one nonzero fill draws it without blending any
 * pixel twice: a translucent stroke has no darker joints. */
#include "engine.h"

/* ---- growable buffers ---------------------------------------------------- */

typedef struct {
    double *v;     /* x, y pairs */
    int n;         /* points */
    int cap;
} PtBuf;

static int pts_push(PtBuf *b, double x, double y) {
    if (b->n >= b->cap) {
        int cap = b->cap ? b->cap * 2 : 64;
        double *v = (double *)realloc(b->v, (size_t)cap * 2 * sizeof(double));
        if (!v) return 0;
        b->v = v;
        b->cap = cap;
    }
    b->v[b->n * 2] = x;
    b->v[b->n * 2 + 1] = y;
    b->n++;
    return 1;
}

/* Polygons for one fill: contour c is points starts[c] .. starts[c + 1]. */
typedef struct {
    PtBuf pts;
    int *starts;
    int nc, ccap;
} Contours;

static int contour_begin(Contours *c) {
    if (c->nc >= c->ccap) {
        int cap = c->ccap ? c->ccap * 2 : 32;
        int *s = (int *)realloc(c->starts, (size_t)cap * sizeof(int));
        if (!s) return 0;
        c->starts = s;
        c->ccap = cap;
    }
    c->starts[c->nc++] = c->pts.n;
    return 1;
}

static void contours_free(Contours *c) {
    free(c->pts.v);
    free(c->starts);
    memset(c, 0, sizeof(*c));
}

/* Adds a polygon wound positively (shoelace area > 0), so pieces of a stroke
 * all add +1 to the winding number and the nonzero rule unions them. */
static void add_piece(Contours *c, const double *p, int n) {
    if (n < 3 || !contour_begin(c)) return;
    double a = 0.0;
    for (int i = 0, j = n - 1; i < n; j = i++) {
        a += p[j * 2] * p[i * 2 + 1] - p[i * 2] * p[j * 2 + 1];
    }
    for (int k = 0; k < n; k++) {
        int i = a >= 0.0 ? k : n - 1 - k;
        pts_push(&c->pts, p[i * 2], p[i * 2 + 1]);
    }
}

static int circle_segments(double radius) {
    int n = (int)(radius * 4.2) + 8;   /* ~1.5px chords */
    return n < 8 ? 8 : n > 256 ? 256 : n;
}

static void add_disc(Contours *c, double cx, double cy, double radius) {
    int n = circle_segments(radius);
    double *p = (double *)malloc((size_t)n * 2 * sizeof(double));
    if (!p) return;
    for (int i = 0; i < n; i++) {
        double a = 2.0 * M_PI * i / n;
        p[i * 2] = cx + cos(a) * radius;
        p[i * 2 + 1] = cy + sin(a) * radius;
    }
    add_piece(c, p, n);
    free(p);
}

/* ---- the filler ------------------------------------------------------------ */

typedef struct {
    double x0, y0, y1, dxdy;
    int dir;
} Edge;

typedef struct {
    double x;
    int dir;
} Cross;

static int edge_cmp(const void *a, const void *b) {
    double d = ((const Edge *)a)->y0 - ((const Edge *)b)->y0;
    return d < 0 ? -1 : d > 0 ? 1 : 0;
}

#define FILL_AA_SUB 4

static void cov_add(float *cov, int w, double a, double b, float weight) {
    if (a < 0.0) a = 0.0;
    if (b > (double)w) b = (double)w;
    if (b <= a) return;
    int ia = (int)a, ib = (int)b;
    if (ia == ib) {
        cov[ia] += (float)(b - a) * weight;
        return;
    }
    cov[ia] += (float)(ia + 1 - a) * weight;
    for (int k = ia + 1; k < ib; k++) cov[k] += weight;
    if (ib < w) cov[ib] += (float)(b - ib) * weight;
}

/* Crossings of the active edges with the line y = sy, sorted by x. */
static int crossings_at(const Edge *edges, int *active, int *nactive, int ne, int *next,
                        double sy, Cross *out) {
    while (*next < ne && edges[*next].y0 <= sy) {
        active[(*nactive)++] = (*next)++;
    }
    int count = 0;
    for (int i = 0; i < *nactive;) {
        const Edge *e = &edges[active[i]];
        if (e->y1 <= sy) {
            active[i] = active[--*nactive];
            continue;
        }
        if (e->y0 <= sy) {
            out[count].x = e->x0 + (sy - e->y0) * e->dxdy;
            out[count].dir = e->dir;
            count++;
        }
        i++;
    }
    for (int i = 1; i < count; i++) {
        Cross v = out[i];
        int k = i - 1;
        while (k >= 0 && out[k].x > v.x) {
            out[k + 1] = out[k];
            k--;
        }
        out[k + 1] = v;
    }
    return count;
}

void fill_contours(Runner *r, const double *pts, const int *starts, int nc, int npts,
                   int evenodd, uint32_t color) {
    if (nc <= 0 || npts < 3) return;
    Edge *edges = (Edge *)malloc((size_t)npts * sizeof(Edge));
    if (!edges) return;
    int ne = 0;
    double minx = 1e300, maxx = -1e300, miny = 1e300, maxy = -1e300;
    for (int c = 0; c < nc; c++) {
        int a = starts[c], b = c + 1 < nc ? starts[c + 1] : npts;
        for (int i = a; i < b; i++) {
            int j = i + 1 < b ? i + 1 : a;
            double x0 = pts[i * 2], y0 = pts[i * 2 + 1], x1 = pts[j * 2], y1 = pts[j * 2 + 1];
            if (x0 < minx) minx = x0;
            if (x0 > maxx) maxx = x0;
            if (y0 < miny) miny = y0;
            if (y0 > maxy) maxy = y0;
            if (y0 == y1 || !isfinite(x0) || !isfinite(y0) || !isfinite(x1) || !isfinite(y1)) continue;
            Edge *e = &edges[ne++];
            if (y0 < y1) { e->x0 = x0; e->y0 = y0; e->y1 = y1; e->dir = 1; }
            else { e->x0 = x1; e->y0 = y1; e->y1 = y0; e->dir = -1; }
            e->dxdy = (x1 - x0) / (y1 - y0);
        }
    }
    double cx0 = 0, cy0 = 0, cx1 = r->width, cy1 = r->height;
    if (r->clip_enabled) {
        if (r->clip_x > cx0) cx0 = r->clip_x;
        if (r->clip_y > cy0) cy0 = r->clip_y;
        if (r->clip_x + r->clip_w < cx1) cx1 = r->clip_x + r->clip_w;
        if (r->clip_y + r->clip_h < cy1) cy1 = r->clip_y + r->clip_h;
    }
    if (ne == 0 || maxx < cx0 || minx > cx1 || maxy < cy0 || miny > cy1) {
        free(edges);
        return;
    }
    qsort(edges, (size_t)ne, sizeof(Edge), edge_cmp);
    int *active = (int *)malloc((size_t)ne * sizeof(int));
    Cross *cross = (Cross *)malloc((size_t)ne * sizeof(Cross));
    int nactive = 0, next = 0;
    if (!active || !cross) goto done;

    if (r->antialias) {
        int ix0 = ifloor(minx), ix1 = iceil(maxx);
        if (ix0 < (int)cx0) ix0 = (int)cx0;
        if (ix1 > (int)cx1) ix1 = (int)cx1;
        int w = ix1 - ix0;
        int py0 = ifloor(miny), py1 = iceil(maxy);
        if (py0 < (int)cy0) py0 = (int)cy0;
        if (py1 > (int)cy1) py1 = (int)cy1;
        float *cov = w > 0 ? (float *)malloc((size_t)w * sizeof(float)) : NULL;
        if (!cov) goto done;
        for (int py = py0; py < py1; py++) {
            memset(cov, 0, (size_t)w * sizeof(float));
            int any = 0;
            for (int sub = 0; sub < FILL_AA_SUB; sub++) {
                double sy = py + (sub + 0.5) / FILL_AA_SUB;
                int count = crossings_at(edges, active, &nactive, ne, &next, sy, cross);
                int wind = 0;
                double start = 0;
                for (int k = 0; k < count; k++) {
                    int was = evenodd ? (wind & 1) : wind != 0;
                    wind += cross[k].dir;
                    int now = evenodd ? (wind & 1) : wind != 0;
                    if (!was && now) start = cross[k].x;
                    else if (was && !now) {
                        cov_add(cov, w, start - ix0, cross[k].x - ix0, 1.0f / FILL_AA_SUB);
                        any = 1;
                    }
                }
            }
            if (!any) continue;
            for (int x = 0; x < w; x++) {
                if (cov[x] <= 0.0f) continue;
                int a = (int)(cov[x] * 255.0f + 0.5f);
                if (a > 0) blend_pixel(r, ix0 + x, py, color, a > 255 ? 255 : a);
            }
        }
        free(cov);
    } else {
        /* Pixels whose centres are inside, like fill_polygon_round. */
        int y0 = iceil(miny - 0.5), y1 = ifloor(maxy - 0.5);
        if (y0 < (int)cy0) y0 = (int)cy0;
        if (y1 > (int)cy1 - 1) y1 = (int)cy1 - 1;
        for (int y = y0; y <= y1; y++) {
            int count = crossings_at(edges, active, &nactive, ne, &next, y + 0.5, cross);
            int wind = 0;
            double start = 0;
            for (int k = 0; k < count; k++) {
                int was = evenodd ? (wind & 1) : wind != 0;
                wind += cross[k].dir;
                int now = evenodd ? (wind & 1) : wind != 0;
                if (!was && now) start = cross[k].x;
                else if (was && !now) {
                    int xa = iceil(start - 0.5), xb = iceil(cross[k].x - 0.5);
                    if (xb > xa) fill_rect(r, xa, y, xb - xa, 1, color);
                }
            }
        }
    }
done:
    free(active);
    free(cross);
    free(edges);
}

/* ---- the stroker ----------------------------------------------------------- */

static void add_join(Contours *c, const CtxStyle *st, double vx, double vy,
                     double d1x, double d1y, double d2x, double d2y, double hw) {
    double dot = d1x * d2x + d1y * d2y, cr = d1x * d2y - d1y * d2x;
    if (fabs(cr) < 1e-9 && dot > 0) return;   /* straight on */
    if (st->line_join == CTX_JOIN_ROUND) {
        add_disc(c, vx, vy, hw);
        return;
    }
    double n1x = -d1y * hw, n1y = d1x * hw, n2x = -d2y * hw, n2y = d2x * hw;
    /* The outer side is away from where the path turns. */
    double s = (n1x * d2x + n1y * d2y) > 0 ? -1.0 : 1.0;
    double ax = vx + s * n1x, ay = vy + s * n1y, bx = vx + s * n2x, by = vy + s * n2y;
    if (st->line_join == CTX_JOIN_MITER) {
        double ratio = sqrt(2.0 / (1.0 + dot));   /* miter length / half width */
        double mx = n1x + n2x, my = n1y + n2y, ml = sqrt(mx * mx + my * my);
        if (dot > -0.9999 && ml > 1e-9 && ratio <= st->miter_limit) {
            double k = s * hw * ratio / ml;
            double q[8] = { vx, vy, ax, ay, vx + mx * k, vy + my * k, bx, by };
            add_piece(c, q, 4);
            return;
        }
    }
    double t[6] = { vx, vy, ax, ay, bx, by };
    add_piece(c, t, 3);
}

static void add_cap(Contours *c, const CtxStyle *st, double x, double y,
                    double dx, double dy, double hw) {
    if (st->line_cap == CTX_CAP_ROUND) {
        add_disc(c, x, y, hw);
    } else if (st->line_cap == CTX_CAP_SQUARE) {
        double nx = -dy * hw, ny = dx * hw, ex = dx * hw, ey = dy * hw;
        double q[8] = { x + nx, y + ny, x - nx, y - ny,
                        x - nx + ex, y - ny + ey, x + nx + ex, y + ny + ey };
        add_piece(c, q, 4);
    }
}

/* One polyline (absolute pixels) into stroke pieces. Caps face outward:
 * the start cap extends backwards along the first segment. */
static void stroke_one(Contours *c, const double *in, int n, int closed, double hw, const CtxStyle *st) {
    double *p = (double *)malloc((size_t)(n > 0 ? n : 1) * 2 * sizeof(double));
    if (!p) return;
    int m = 0;
    for (int i = 0; i < n; i++) {
        double x = in[i * 2], y = in[i * 2 + 1];
        if (!isfinite(x) || !isfinite(y)) continue;
        if (m > 0 && fabs(x - p[(m - 1) * 2]) < 1e-9 && fabs(y - p[(m - 1) * 2 + 1]) < 1e-9) continue;
        p[m * 2] = x;
        p[m * 2 + 1] = y;
        m++;
    }
    if (closed && m > 1 && fabs(p[0] - p[(m - 1) * 2]) < 1e-9 && fabs(p[1] - p[(m - 1) * 2 + 1]) < 1e-9) m--;
    if (m == 1 && !closed) {
        /* A dot: what a zero-length dash or segment shows with caps. */
        if (st->line_cap == CTX_CAP_ROUND) add_disc(c, p[0], p[1], hw);
        else if (st->line_cap == CTX_CAP_SQUARE) {
            double q[8] = { p[0] - hw, p[1] - hw, p[0] + hw, p[1] - hw, p[0] + hw, p[1] + hw, p[0] - hw, p[1] + hw };
            add_piece(c, q, 4);
        }
    }
    if (m < 2) {
        free(p);
        return;
    }
    if (m == 2) closed = 0;
    int segs = closed ? m : m - 1;
    double pdx = 0, pdy = 0, fdx = 0, fdy = 0;
    for (int i = 0; i < segs; i++) {
        int j = (i + 1) % m;
        double ax = p[i * 2], ay = p[i * 2 + 1], bx = p[j * 2], by = p[j * 2 + 1];
        double dx = bx - ax, dy = by - ay, len = sqrt(dx * dx + dy * dy);
        dx /= len;
        dy /= len;
        double nx = -dy * hw, ny = dx * hw;
        double q[8] = { ax + nx, ay + ny, bx + nx, by + ny, bx - nx, by - ny, ax - nx, ay - ny };
        add_piece(c, q, 4);
        if (i == 0) { fdx = dx; fdy = dy; }
        else add_join(c, st, ax, ay, pdx, pdy, dx, dy, hw);
        pdx = dx;
        pdy = dy;
    }
    if (closed) {
        add_join(c, st, p[0], p[1], pdx, pdy, fdx, fdy, hw);
    } else {
        add_cap(c, st, p[0], p[1], -fdx, -fdy, hw);
        add_cap(c, st, p[(m - 1) * 2], p[(m - 1) * 2 + 1], pdx, pdy, hw);
    }
    free(p);
}

/* Splits a polyline into dashes and strokes each one. */
static void stroke_dashed(Contours *c, const double *p, int n, int closed, double hw, const CtxStyle *st) {
    double dash[CTX_DASH_MAX * 2];
    int dn = st->dash_n;
    double total = 0;
    for (int i = 0; i < dn; i++) { dash[i] = st->dash[i]; total += dash[i]; }
    if (dn & 1) {   /* an odd list repeats, as in canvas */
        for (int i = 0; i < dn; i++) dash[dn + i] = dash[i];
        dn *= 2;
        total *= 2;
    }
    /* Sub-pixel patterns would loop for ages and look solid anyway. */
    if (!(total >= 1.0) || n < 2) {
        stroke_one(c, p, n, closed, hw, st);
        return;
    }
    double off = fmod(st->dash_offset, total);
    if (off < 0) off += total;
    int idx = 0;
    while (off >= dash[idx] && off > 0) { off -= dash[idx]; idx = (idx + 1) % dn; }
    double rem = dash[idx] - off;
    int on = (idx & 1) == 0;
    PtBuf cur = {0};
    if (on) pts_push(&cur, p[0], p[1]);
    int segs = closed ? n : n - 1;
    for (int i = 0; i < segs; i++) {
        int j = (i + 1) % n;
        double ax = p[i * 2], ay = p[i * 2 + 1], bx = p[j * 2], by = p[j * 2 + 1];
        double dx = bx - ax, dy = by - ay, len = sqrt(dx * dx + dy * dy);
        if (!(len > 0)) continue;
        double pos = 0;
        while (len - pos > rem) {
            pos += rem;
            double qx = ax + dx * pos / len, qy = ay + dy * pos / len;
            if (on) {
                pts_push(&cur, qx, qy);
                stroke_one(c, cur.v, cur.n, 0, hw, st);
                cur.n = 0;
            } else {
                cur.n = 0;
                pts_push(&cur, qx, qy);
            }
            idx = (idx + 1) % dn;
            rem = dash[idx];
            on = !on;
        }
        rem -= len - pos;
        if (on) pts_push(&cur, bx, by);
    }
    if (on && cur.n > 0) stroke_one(c, cur.v, cur.n, 0, hw, st);
    free(cur.v);
}

/* Odd widths sit on pixel centres, as in draw_line_f. */
static double stroke_bias(Runner *r) {
    int t = r->line_width > 0 ? r->line_width : 1;
    return (t & 1) ? 0.5 : 0.0;
}

static void stroke_into(Runner *r, Contours *c, const double *p, int n, int closed) {
    int t = r->line_width > 0 ? r->line_width : 1;
    double hw = t * 0.5, b = stroke_bias(r);
    double *q = (double *)malloc((size_t)(n > 0 ? n : 1) * 2 * sizeof(double));
    if (!q) return;
    for (int i = 0; i < n * 2; i++) q[i] = p[i] + b;
    if (r->style.dash_n > 0) stroke_dashed(c, q, n, closed, hw, &r->style);
    else stroke_one(c, q, n, closed, hw, &r->style);
    free(q);
}

void stroke_polyline_abs(Runner *r, const double *pts, int n, int closed, uint32_t color) {
    Contours c = {0};
    stroke_into(r, &c, pts, n, closed);
    fill_contours(r, c.pts.v, c.starts, c.nc, c.pts.n, 0, color);
    contours_free(&c);
}

/* ---- the path -------------------------------------------------------------- */

struct CtxPath {
    PtBuf pts;           /* absolute pixels */
    int *starts;
    unsigned char *closed;
    int nsub, scap;
    int has_cur, reopen; /* reopen: closePath ran, the next point starts anew */
    double cx, cy;       /* current point */
    double sx, sy;       /* current subpath's first point */
};

static struct CtxPath *path_of(Runner *r) {
    if (!r->path) r->path = (struct CtxPath *)calloc(1, sizeof(struct CtxPath));
    return r->path;
}

static void path_move(struct CtxPath *p, double x, double y) {
    if (p->nsub >= p->scap) {
        int cap = p->scap ? p->scap * 2 : 16;
        int *s = (int *)realloc(p->starts, (size_t)cap * sizeof(int));
        if (!s) return;
        p->starts = s;
        unsigned char *c = (unsigned char *)realloc(p->closed, (size_t)cap);
        if (!c) return;
        p->closed = c;
        p->scap = cap;
    }
    p->starts[p->nsub] = p->pts.n;
    p->closed[p->nsub] = 0;
    p->nsub++;
    pts_push(&p->pts, x, y);
    p->cx = p->sx = x;
    p->cy = p->sy = y;
    p->has_cur = 1;
    p->reopen = 0;
}

static void path_line(struct CtxPath *p, double x, double y) {
    if (!p->has_cur) { path_move(p, x, y); return; }
    if (p->reopen) path_move(p, p->sx, p->sy);
    pts_push(&p->pts, x, y);
    p->cx = x;
    p->cy = y;
}

static int curve_steps(double len) {
    int n = (int)(len / 3.0) + 1;
    return n < 1 ? 1 : n > 200 ? 200 : n;
}

static double arg_d(JSContext *ctx, int argc, JSValueConst *argv, int i, double def) {
    double v = def;
    if (i < argc) JS_ToFloat64(ctx, &v, argv[i]);
    return v;
}

static int args_finite(JSContext *ctx, int argc, JSValueConst *argv, int n, double *out) {
    if (argc < n) return 0;
    for (int i = 0; i < n; i++) {
        out[i] = arg_d(ctx, argc, argv, i, 0);
        if (!isfinite(out[i])) return 0;
    }
    return 1;
}

static JSValue js_begin_path(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    struct CtxPath *p = path_of(runner(ctx));
    if (p) {
        p->pts.n = 0;
        p->nsub = 0;
        p->has_cur = 0;
        p->reopen = 0;
    }
    return JS_UNDEFINED;
}

static JSValue js_move_to(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    struct CtxPath *p = path_of(r);
    double a[2];
    if (p && args_finite(ctx, argc, argv, 2, a)) path_move(p, ctx_tf_x(r, a[0]), ctx_tf_y(r, a[1]));
    return JS_UNDEFINED;
}

static JSValue js_line_to(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    struct CtxPath *p = path_of(r);
    double a[2];
    if (p && args_finite(ctx, argc, argv, 2, a)) path_line(p, ctx_tf_x(r, a[0]), ctx_tf_y(r, a[1]));
    return JS_UNDEFINED;
}

/* Beziers are affine-invariant, so they flatten in pixels after the
 * transform, with steps from the control polygon's length. */
static JSValue js_quadratic_curve_to(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    struct CtxPath *p = path_of(r);
    double a[4];
    if (!p || !args_finite(ctx, argc, argv, 4, a)) return JS_UNDEFINED;
    double x1 = ctx_tf_x(r, a[0]), y1 = ctx_tf_y(r, a[1]), x2 = ctx_tf_x(r, a[2]), y2 = ctx_tf_y(r, a[3]);
    if (!p->has_cur) path_move(p, x1, y1);
    if (p->reopen) path_move(p, p->sx, p->sy);
    double x0 = p->cx, y0 = p->cy;
    int n = curve_steps(hypot(x1 - x0, y1 - y0) + hypot(x2 - x1, y2 - y1));
    for (int i = 1; i <= n; i++) {
        double t = (double)i / n, u = 1 - t;
        path_line(p, u * u * x0 + 2 * u * t * x1 + t * t * x2, u * u * y0 + 2 * u * t * y1 + t * t * y2);
    }
    return JS_UNDEFINED;
}

static JSValue js_bezier_curve_to(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    struct CtxPath *p = path_of(r);
    double a[6];
    if (!p || !args_finite(ctx, argc, argv, 6, a)) return JS_UNDEFINED;
    double x1 = ctx_tf_x(r, a[0]), y1 = ctx_tf_y(r, a[1]), x2 = ctx_tf_x(r, a[2]), y2 = ctx_tf_y(r, a[3]);
    double x3 = ctx_tf_x(r, a[4]), y3 = ctx_tf_y(r, a[5]);
    if (!p->has_cur) path_move(p, x1, y1);
    if (p->reopen) path_move(p, p->sx, p->sy);
    double x0 = p->cx, y0 = p->cy;
    int n = curve_steps(hypot(x1 - x0, y1 - y0) + hypot(x2 - x1, y2 - y1) + hypot(x3 - x2, y3 - y2));
    for (int i = 1; i <= n; i++) {
        double t = (double)i / n, u = 1 - t;
        double b0 = u * u * u, b1 = 3 * u * u * t, b2 = 3 * u * t * t, b3 = t * t * t;
        path_line(p, b0 * x0 + b1 * x1 + b2 * x2 + b3 * x3, b0 * y0 + b1 * y1 + b2 * y2 + b3 * y3);
    }
    return JS_UNDEFINED;
}

/* Canvas arc sweep, as browsers compute it (Blink's adjustEndAngle):
 * clockwise on screen from a0 to a1 unless ccw; a span of 2*pi or more is a
 * full turn; otherwise the end moves round to the requested direction, so
 * arc(x, y, r, 0, 2 * PI, true) is a full counter-clockwise circle (the
 * second half of the usual ring idiom). */
static double arc_sweep(double a0, double a1, int ccw) {
    const double tau = 2 * M_PI;
    if (!ccw && a1 - a0 >= tau) return tau;
    if (ccw && a0 - a1 >= tau) return -tau;
    if (!ccw && a0 > a1) return tau - fmod(a0 - a1, tau);
    if (ccw && a0 < a1) return -(tau - fmod(a1 - a0, tau));
    return a1 - a0;
}

static void path_ellipse(Runner *r, struct CtxPath *p, double cx, double cy, double rx, double ry,
                         double rot, double a0, double a1, int ccw) {
    double sweep = arc_sweep(a0, a1, ccw);
    double dr = fmax(rx * fabs(r->tf.sx), ry * fabs(r->tf.sy));
    dr = fmax(dr, fmax(rx * fabs(r->tf.sy), ry * fabs(r->tf.sx)));
    int n = iceil(fabs(sweep) / (2 * M_PI) * circle_segments(dr));
    if (n < 1) n = 1;
    double cr = cos(rot), sr = sin(rot);
    for (int i = 0; i <= n; i++) {
        double a = a0 + sweep * i / n;
        double ex = rx * cos(a), ey = ry * sin(a);
        double x = ctx_tf_x(r, cx + ex * cr - ey * sr), y = ctx_tf_y(r, cy + ex * sr + ey * cr);
        if (i == 0 && !p->has_cur) path_move(p, x, y);
        else path_line(p, x, y);
    }
}

static JSValue js_arc(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    struct CtxPath *p = path_of(r);
    double a[5];
    if (!p || !args_finite(ctx, argc, argv, 5, a) || a[2] < 0) return JS_UNDEFINED;
    int ccw = argc > 5 && JS_ToBool(ctx, argv[5]);
    path_ellipse(r, p, a[0], a[1], a[2], a[2], 0, a[3], a[4], ccw);
    return JS_UNDEFINED;
}

/* ellipse(x, y, rx, ry, rotation, a0, a1, ccw): the rotation turns the
 * ellipse within the path, which works because paths are polygons. */
static JSValue js_ellipse(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    struct CtxPath *p = path_of(r);
    double a[7];
    if (!p || !args_finite(ctx, argc, argv, 7, a) || a[2] < 0 || a[3] < 0) return JS_UNDEFINED;
    int ccw = argc > 7 && JS_ToBool(ctx, argv[7]);
    path_ellipse(r, p, a[0], a[1], a[2], a[3], a[4], a[5], a[6], ccw);
    return JS_UNDEFINED;
}

static JSValue js_close_path(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    struct CtxPath *p = path_of(runner(ctx));
    if (p && p->has_cur && p->nsub > 0 && !p->reopen) {
        p->closed[p->nsub - 1] = 1;
        p->cx = p->sx;
        p->cy = p->sy;
        p->reopen = 1;
    }
    return JS_UNDEFINED;
}

static JSValue js_path_rect(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    struct CtxPath *p = path_of(r);
    double a[4];
    if (!p || !args_finite(ctx, argc, argv, 4, a)) return JS_UNDEFINED;
    path_move(p, ctx_tf_x(r, a[0]), ctx_tf_y(r, a[1]));
    path_line(p, ctx_tf_x(r, a[0] + a[2]), ctx_tf_y(r, a[1]));
    path_line(p, ctx_tf_x(r, a[0] + a[2]), ctx_tf_y(r, a[1] + a[3]));
    path_line(p, ctx_tf_x(r, a[0]), ctx_tf_y(r, a[1] + a[3]));
    js_close_path(ctx, this_val, 0, NULL);
    return JS_UNDEFINED;
}

static JSValue js_path_round_rect(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    struct CtxPath *p = path_of(r);
    double a[5];
    if (!p || !args_finite(ctx, argc, argv, 5, a)) return JS_UNDEFINED;
    double x = a[0], y = a[1], w = a[2], h = a[3], rad = a[4];
    if (w < 0) { x += w; w = -w; }
    if (h < 0) { y += h; h = -h; }
    if (rad < 0) rad = 0;
    if (rad > w / 2) rad = w / 2;
    if (rad > h / 2) rad = h / 2;
    p->has_cur = 0;   /* a new subpath, not joined to the last point */
    path_ellipse(r, p, x + w - rad, y + rad, rad, rad, 0, -M_PI / 2, 0, 0);
    path_ellipse(r, p, x + w - rad, y + h - rad, rad, rad, 0, 0, M_PI / 2, 0);
    path_ellipse(r, p, x + rad, y + h - rad, rad, rad, 0, M_PI / 2, M_PI, 0);
    path_ellipse(r, p, x + rad, y + rad, rad, rad, 0, M_PI, 3 * M_PI / 2, 0);
    js_close_path(ctx, this_val, 0, NULL);
    return JS_UNDEFINED;
}

/* fill('evenodd') or fill() for nonzero. Open subpaths close implicitly. */
static JSValue js_path_fill(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    Runner *r = runner(ctx);
    struct CtxPath *p = r->path;
    if (!p || p->nsub == 0) return JS_UNDEFINED;
    int evenodd = 0;
    if (argc > 0 && JS_IsString(argv[0])) {
        const char *s = JS_ToCString(ctx, argv[0]);
        evenodd = s && strcmp(s, "evenodd") == 0;
        JS_FreeCString(ctx, s);
    }
    long long started = render_profile_start(r);
    fill_contours(r, p->pts.v, p->starts, p->nsub, p->pts.n, evenodd, r->color);
    render_profile_finish(r, RENDER_OP_PATH, started);
    return JS_UNDEFINED;
}

static JSValue js_path_stroke(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    Runner *r = runner(ctx);
    struct CtxPath *p = r->path;
    if (!p || p->nsub == 0) return JS_UNDEFINED;
    long long started = render_profile_start(r);
    Contours c = {0};
    for (int i = 0; i < p->nsub; i++) {
        int a = p->starts[i], b = i + 1 < p->nsub ? p->starts[i + 1] : p->pts.n;
        stroke_into(r, &c, p->pts.v + a * 2, b - a, p->closed[i]);
    }
    fill_contours(r, c.pts.v, c.starts, c.nc, c.pts.n, 0, r->color);
    contours_free(&c);
    render_profile_finish(r, RENDER_OP_PATH, started);
    return JS_UNDEFINED;
}

/* Points from a JS array or a typed array (Int16/Float32/Float64, as
 * fillPolygon reads them), through the ctx transform. */
static double *read_points(JSContext *ctx, Runner *r, JSValueConst v, int *out_n) {
    *out_n = 0;
    double *pts = NULL;
    int n = 0;
    if (JS_IsArray(ctx, v)) {
        JSValue lv = JS_GetPropertyStr(ctx, v, "length");
        int32_t len = 0;
        JS_ToInt32(ctx, &len, lv);
        JS_FreeValue(ctx, lv);
        n = len / 2;
        if (n <= 0) return NULL;
        pts = (double *)malloc((size_t)n * 2 * sizeof(double));
        if (!pts) return NULL;
        for (int i = 0; i < n * 2; i++) {
            JSValue e = JS_GetPropertyUint32(ctx, v, (uint32_t)i);
            double d = 0;
            JS_ToFloat64(ctx, &d, e);
            JS_FreeValue(ctx, e);
            pts[i] = d;
        }
    } else if (JS_IsObject(v)) {
        size_t offset = 0, len = 0, bpe = 0, size = 0;
        JSValue buf = JS_GetTypedArrayBuffer(ctx, v, &offset, &len, &bpe);
        if (JS_IsException(buf)) {
            JS_FreeValue(ctx, JS_GetException(ctx));
            return NULL;
        }
        uint8_t *base = JS_GetArrayBuffer(ctx, &size, buf);
        JS_FreeValue(ctx, buf);
        if (!base || offset > size || len > size - offset || (bpe != 2 && bpe != 4 && bpe != 8)) return NULL;
        n = (int)(len / bpe / 2);
        if (n <= 0) return NULL;
        pts = (double *)malloc((size_t)n * 2 * sizeof(double));
        if (!pts) return NULL;
        const uint8_t *b = base + offset;
        for (int i = 0; i < n * 2; i++) {
            double d;
            if (bpe == 2) { int16_t s; memcpy(&s, b + (size_t)i * 2, 2); d = s; }
            else if (bpe == 4) { float f; memcpy(&f, b + (size_t)i * 4, 4); d = f; }
            else memcpy(&d, b + (size_t)i * 8, 8);
            pts[i] = d;
        }
    } else {
        return NULL;
    }
    for (int i = 0; i < n; i++) {
        pts[i * 2] = ctx_tf_x(r, pts[i * 2]);
        pts[i * 2 + 1] = ctx_tf_y(r, pts[i * 2 + 1]);
    }
    *out_n = n;
    return pts;
}

static void stroke_run(Runner *r, const double *p, int n, int closed) {
    const CtxStyle *st = &r->style;
    if (st->line_cap == CTX_CAP_ROUND && st->line_join == CTX_JOIN_ROUND && st->dash_n == 0)
        stroke_round_poly(r, p, n, closed, r->color);
    else
        stroke_polyline_abs(r, p, n, closed, r->color);
}

/* strokePolyline(points, closed[, scale, dx, dy, tol, cut]): one stroke with
 * the current width, caps, joins and dashes, without building a path. The extra
 * arguments serve vector map tiles (raw Int16 tile rings):
 *   scale, dx, dy  each point is x * scale + dx, y * scale + dy before the
 *                  ctx transform (as the typed fillPolygon);
 *   tol            drops a point within tol px (|dx| + |dy|, after the
 *                  transforms) of the last one kept; the ends always stay;
 *   cut            > 0: a segment whose raw ends both lie on or past the
 *                  same edge of the 0..cut square is not drawn (polygon
 *                  rings clipped at a tile buffer run along it), and the
 *                  line breaks there.
 * Round caps and joins with no dash take the capsule rasterizer
 * (stroke_round_poly), which is what makes this cheap for thousands of
 * roads. */
static JSValue js_stroke_polyline(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_UNDEFINED;
    Runner *r = runner(ctx);
    int n = 0;
    double scale = 1.0, ox = 0.0, oy = 0.0, tol = 0.0, cut = 0.0;
    int mapped = argc > 2;
    if (argc > 2) JS_ToFloat64(ctx, &scale, argv[2]);
    if (argc > 3) JS_ToFloat64(ctx, &ox, argv[3]);
    if (argc > 4) JS_ToFloat64(ctx, &oy, argv[4]);
    if (argc > 5) JS_ToFloat64(ctx, &tol, argv[5]);
    if (argc > 6) JS_ToFloat64(ctx, &cut, argv[6]);
    /* read_points applies the ctx transform; the map's affine goes first. */
    CtxTransform saved = r->tf;
    if (mapped) {
        r->tf.tx = r->tf.tx + r->tf.sx * ox;
        r->tf.ty = r->tf.ty + r->tf.sy * oy;
        r->tf.sx *= scale;
        r->tf.sy *= scale;
    }
    double *pts = read_points(ctx, r, argv[0], &n);
    r->tf = saved;
    if (!pts) return JS_UNDEFINED;
    int closed = argc > 1 && JS_ToBool(ctx, argv[1]);
    long long started = render_profile_start(r);
    if (cut > 0.0 && n > 1) {
        /* Raw coordinates back from the mapped ones, for the edge test. */
        double sx = r->tf.sx * scale, sy = r->tf.sy * scale;
        double tx = r->draw_offset_x + r->tf.tx + r->tf.sx * ox, ty = r->draw_offset_y + r->tf.ty + r->tf.sy * oy;
        int start = 0;
        for (int i = 0; i + 1 < n; i++) {
            double ax = (pts[i * 2] - tx) / sx, ay = (pts[i * 2 + 1] - ty) / sy;
            double bx = (pts[i * 2 + 2] - tx) / sx, by = (pts[i * 2 + 3] - ty) / sy;
            int off = (ax <= 0.5 && bx <= 0.5) || (ax >= cut - 0.5 && bx >= cut - 0.5) ||
                      (ay <= 0.5 && by <= 0.5) || (ay >= cut - 0.5 && by >= cut - 0.5);
            if (off) {
                if (i > start) stroke_run(r, pts + start * 2, i - start + 1, 0);
                start = i + 1;
            }
        }
        if (n - 1 > start) stroke_run(r, pts + start * 2, n - start, 0);
    } else {
        if (tol > 0.0 && n > 2) {
            int m = 1;
            for (int i = 1; i < n; i++) {
                double x = pts[i * 2], y = pts[i * 2 + 1];
                if (i + 1 < n && fabs(x - pts[(m - 1) * 2]) + fabs(y - pts[(m - 1) * 2 + 1]) < tol) continue;
                pts[m * 2] = x; pts[m * 2 + 1] = y; m++;
            }
            n = m;
        }
        stroke_run(r, pts, n, closed);
    }
    render_profile_finish(r, RENDER_OP_PATH, started);
    free(pts);
    return JS_UNDEFINED;
}

/* ---- style setters ---------------------------------------------------------- */

static int str_choice(JSContext *ctx, JSValueConst v, const char *const *names, int count) {
    const char *s = JS_ToCString(ctx, v);
    int out = -1;
    for (int i = 0; s && i < count; i++) {
        if (strcmp(s, names[i]) == 0) out = i;
    }
    JS_FreeCString(ctx, s);
    return out;
}

static JSValue js_set_line_cap(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    static const char *const names[] = { "butt", "round", "square" };
    int v = argc > 0 ? str_choice(ctx, argv[0], names, 3) : -1;
    if (v >= 0) runner(ctx)->style.line_cap = v;
    return JS_UNDEFINED;
}

static JSValue js_set_line_join(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    static const char *const names[] = { "miter", "round", "bevel" };
    int v = argc > 0 ? str_choice(ctx, argv[0], names, 3) : -1;
    if (v >= 0) runner(ctx)->style.line_join = v;
    return JS_UNDEFINED;
}

static JSValue js_set_miter_limit(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    double v = arg_d(ctx, argc, argv, 0, NAN);
    if (isfinite(v) && v > 0) runner(ctx)->style.miter_limit = v;
    return JS_UNDEFINED;
}

/* setLineDash([on, off, ...]) in pixels; [] for solid. A list with a
 * negative or non-finite entry is ignored, as in canvas. */
static JSValue js_set_line_dash(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1 || !JS_IsArray(ctx, argv[0])) return JS_UNDEFINED;
    JSValue lv = JS_GetPropertyStr(ctx, argv[0], "length");
    int32_t len = 0;
    JS_ToInt32(ctx, &len, lv);
    JS_FreeValue(ctx, lv);
    if (len < 0 || len > CTX_DASH_MAX) return JS_ThrowRangeError(ctx, "ctx.setLineDash: at most %d entries", CTX_DASH_MAX);
    double d[CTX_DASH_MAX];
    for (int i = 0; i < len; i++) {
        JSValue e = JS_GetPropertyUint32(ctx, argv[0], (uint32_t)i);
        d[i] = NAN;
        JS_ToFloat64(ctx, &d[i], e);
        JS_FreeValue(ctx, e);
        if (!isfinite(d[i]) || d[i] < 0) return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    r->style.dash_n = len;
    memcpy(r->style.dash, d, (size_t)len * sizeof(double));
    return JS_UNDEFINED;
}

static JSValue js_get_line_dash(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    Runner *r = runner(ctx);
    JSValue arr = JS_NewArray(ctx);
    for (int i = 0; i < r->style.dash_n; i++) {
        JS_SetPropertyUint32(ctx, arr, (uint32_t)i, JS_NewFloat64(ctx, r->style.dash[i]));
    }
    return arr;
}

static JSValue js_set_line_dash_offset(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    double v = arg_d(ctx, argc, argv, 0, NAN);
    if (isfinite(v)) runner(ctx)->style.dash_offset = v;
    return JS_UNDEFINED;
}

static JSValue js_set_text_align(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    static const char *const names[] = { "left", "center", "right", "start", "end" };
    int v = argc > 0 ? str_choice(ctx, argv[0], names, 5) : -1;
    if (v >= 0) runner(ctx)->style.text_align = v == 3 ? CTX_ALIGN_LEFT : v == 4 ? CTX_ALIGN_RIGHT : v;
    return JS_UNDEFINED;
}

static JSValue js_set_text_baseline(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    static const char *const names[] = { "top", "middle", "alphabetic", "bottom" };
    int v = argc > 0 ? str_choice(ctx, argv[0], names, 4) : -1;
    if (v >= 0) runner(ctx)->style.text_baseline = v;
    return JS_UNDEFINED;
}

static JSValue js_set_image_smoothing(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc > 0) runner(ctx)->style.image_smoothing = JS_ToBool(ctx, argv[0]);
    return JS_UNDEFINED;
}

/* ---- images ------------------------------------------------------------------ */

/* {width, height, data[, format]}: what env.imagePixels and getImageData
 * return. data is bytes: 4 per pixel RGBA, 3 RGB or 1 luma (from format, or
 * from the length when format is absent). */
typedef struct {
    int w, h, bpp;
    const uint8_t *px;
} ImageRef;

static int obj_int(JSContext *ctx, JSValueConst o, const char *k) {
    JSValue v = JS_GetPropertyStr(ctx, o, k);
    int32_t n = 0;
    JS_ToInt32(ctx, &n, v);
    JS_FreeValue(ctx, v);
    return n;
}

/* The data's ArrayBuffer stays owned by `img`, which the caller holds for
 * the whole draw (no JS runs in between). */
static int image_ref(JSContext *ctx, JSValueConst img, ImageRef *out) {
    if (!JS_IsObject(img)) return 0;
    int w = obj_int(ctx, img, "width"), h = obj_int(ctx, img, "height");
    if (w <= 0 || h <= 0 || w > 16384 || h > 16384) return 0;
    JSValue data = JS_GetPropertyStr(ctx, img, "data");
    size_t offset = 0, len = 0, bpe = 0, size = 0;
    JSValue buf = JS_GetTypedArrayBuffer(ctx, data, &offset, &len, &bpe);
    JS_FreeValue(ctx, data);
    if (JS_IsException(buf)) {
        JS_FreeValue(ctx, JS_GetException(ctx));
        return 0;
    }
    uint8_t *base = JS_GetArrayBuffer(ctx, &size, buf);
    JS_FreeValue(ctx, buf);
    if (!base || bpe != 1 || offset > size || len > size - offset) return 0;
    size_t npx = (size_t)w * (size_t)h;
    int bpp = 0;
    JSValue fv = JS_GetPropertyStr(ctx, img, "format");
    if (JS_IsString(fv)) {
        const char *f = JS_ToCString(ctx, fv);
        if (f) bpp = strcmp(f, "rgba") == 0 ? 4 : strcmp(f, "rgb") == 0 ? 3 : strcmp(f, "luma") == 0 ? 1 : 0;
        JS_FreeCString(ctx, f);
    }
    JS_FreeValue(ctx, fv);
    if (!bpp) bpp = len >= npx * 4 ? 4 : len >= npx * 3 ? 3 : 1;
    if (len < npx * (size_t)bpp) return 0;
    out->w = w;
    out->h = h;
    out->bpp = bpp;
    out->px = base + offset;
    return 1;
}

static void image_texel(const ImageRef *im, int x, int y, double *rgba) {
    const uint8_t *p = im->px + ((size_t)y * im->w + x) * im->bpp;
    if (im->bpp == 1) { rgba[0] = rgba[1] = rgba[2] = p[0]; rgba[3] = 255; }
    else { rgba[0] = p[0]; rgba[1] = p[1]; rgba[2] = p[2]; rgba[3] = im->bpp == 4 ? p[3] : 255; }
}

/* drawImage(img, dx, dy), (img, dx, dy, dw, dh) or
 * (img, sx, sy, sw, sh, dx, dy, dw, dh), as in canvas. Bilinear when image
 * smoothing is on (the default), nearest otherwise; alpha blends. */
static JSValue js_draw_image(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    ImageRef im;
    if (argc < 3 || !image_ref(ctx, argv[0], &im)) return JS_UNDEFINED;
    double sx = 0, sy = 0, sw = im.w, sh = im.h, dx, dy, dw = im.w, dh = im.h;
    if (argc >= 9) {
        sx = arg_d(ctx, argc, argv, 1, 0); sy = arg_d(ctx, argc, argv, 2, 0);
        sw = arg_d(ctx, argc, argv, 3, 0); sh = arg_d(ctx, argc, argv, 4, 0);
        dx = arg_d(ctx, argc, argv, 5, 0); dy = arg_d(ctx, argc, argv, 6, 0);
        dw = arg_d(ctx, argc, argv, 7, 0); dh = arg_d(ctx, argc, argv, 8, 0);
    } else {
        dx = arg_d(ctx, argc, argv, 1, 0); dy = arg_d(ctx, argc, argv, 2, 0);
        if (argc >= 5) { dw = arg_d(ctx, argc, argv, 3, 0); dh = arg_d(ctx, argc, argv, 4, 0); }
    }
    double v[8] = { sx, sy, sw, sh, dx, dy, dw, dh };
    for (int i = 0; i < 8; i++) if (!isfinite(v[i])) return JS_UNDEFINED;
    /* Clamp the source rect to the image. */
    if (sw < 0) { sx += sw; sw = -sw; }
    if (sh < 0) { sy += sh; sh = -sh; }
    if (sx < 0) sx = 0;
    if (sy < 0) sy = 0;
    if (sx + sw > im.w) sw = im.w - sx;
    if (sy + sh > im.h) sh = im.h - sy;
    if (!(sw > 0) || !(sh > 0) || dw == 0 || dh == 0) return JS_UNDEFINED;

    Runner *r = runner(ctx);
    long long started = render_profile_start(r);
    double X0 = ctx_tf_x(r, dx), X1 = ctx_tf_x(r, dx + dw), Y0 = ctx_tf_y(r, dy), Y1 = ctx_tf_y(r, dy + dh);
    int px0 = ifloor(fmin(X0, X1)), px1 = iceil(fmax(X0, X1));
    int py0 = ifloor(fmin(Y0, Y1)), py1 = iceil(fmax(Y0, Y1));
    if (px0 < 0) px0 = 0;
    if (py0 < 0) py0 = 0;
    if (px1 > r->width) px1 = r->width;
    if (py1 > r->height) py1 = r->height;
    if (r->clip_enabled) {
        if (px0 < r->clip_x) px0 = r->clip_x;
        if (py0 < r->clip_y) py0 = r->clip_y;
        if (px1 > r->clip_x + r->clip_w) px1 = r->clip_x + r->clip_w;
        if (py1 > r->clip_y + r->clip_h) py1 = r->clip_y + r->clip_h;
    }
    int smooth = r->style.image_smoothing;
    int ix0 = ifloor(sx), iy0 = ifloor(sy);
    int ix1 = iceil(sx + sw) - 1, iy1 = iceil(sy + sh) - 1;
    /* Half the source footprint of one screen pixel. Past 2 texels bilinear
     * would skip texels and alias (moire), so average the whole box. */
    double hx = 0.5 * sw / fabs(X1 - X0), hy = 0.5 * sh / fabs(Y1 - Y0);
    int box = smooth && (hx > 1 || hy > 1);
    if (!smooth && r->alpha >= 1.0 && px1 > px0 && py1 > py0) {
        /* Nearest at full alpha (pixel art, emulator frames): the texel
         * column per screen column is computed once, opaque texels are
         * stored, translucent ones blend. Same sampling as the loop below. */
        int n = px1 - px0;
        int *cols = (int *)malloc((size_t)n * sizeof(int));
        if (cols) {
            for (int x = px0; x < px1; x++) {
                double ufrac = (x + 0.5 - X0) / (X1 - X0);
                int tx = -1;
                if (ufrac >= 0 && ufrac < 1) {
                    tx = ifloor(sx + ufrac * sw);
                    if (tx > ix1) tx = ix1;
                }
                cols[x - px0] = tx;
            }
            int drew = 0, prev_ty = -1;
            const uint32_t *prev = NULL;   /* the last row, when it was all stored */
            for (int y = py0; y < py1; y++) {
                double vfrac = (y + 0.5 - Y0) / (Y1 - Y0);
                if (vfrac < 0 || vfrac >= 1) continue;
                int ty = ifloor(sy + vfrac * sh);
                if (ty > iy1) ty = iy1;
                uint32_t *row = r->base + (size_t)y * r->width;
                /* Scaled up, consecutive rows sample the same texel row:
                 * copy the one just written (a 640 px guest frame on a
                 * 1084 px phone repeats ~40% of its rows). */
                if (prev && ty == prev_ty) {
                    memcpy(row + px0, prev + px0, (size_t)n * sizeof(uint32_t));
                    prev = row;
                    continue;
                }
                const uint8_t *src = im.px + (size_t)ty * im.w * im.bpp;
                int stored = 1;
                for (int x = px0; x < px1; x++) {
                    int tx = cols[x - px0];
                    if (tx < 0) { stored = 0; continue; }
                    const uint8_t *p = src + (size_t)tx * im.bpp;
                    if (im.bpp == 1) { row[x] = 0xff000000u | (uint32_t)p[0] * 0x010101u; drew = 1; continue; }
                    uint32_t col = 0xff000000u | ((uint32_t)p[2] << 16) | ((uint32_t)p[1] << 8) | p[0];
                    int a = im.bpp == 4 ? p[3] : 255;
                    if (a == 255) { row[x] = col; drew = 1; }
                    else { stored = 0; if (a) blend_pixel(r, x, y, col, a); }
                }
                prev = stored ? row : NULL;
                prev_ty = ty;
            }
            if (drew) r->drew_anything = 1;
            free(cols);
            render_profile_finish(r, RENDER_OP_DRAW_IMAGE, started);
            return JS_UNDEFINED;
        }
    }
    for (int y = py0; y < py1; y++) {
        double vfrac = (y + 0.5 - Y0) / (Y1 - Y0);
        if (vfrac < 0 || vfrac >= 1) continue;
        double fy = sy + vfrac * sh;
        for (int x = px0; x < px1; x++) {
            double ufrac = (x + 0.5 - X0) / (X1 - X0);
            if (ufrac < 0 || ufrac >= 1) continue;
            double fx = sx + ufrac * sw, c[4] = {0, 0, 0, 0};
            if (box) {
                int qx0 = ifloor(fx - hx), qx1 = iceil(fx + hx) - 1;
                int qy0 = ifloor(fy - hy), qy1 = iceil(fy + hy) - 1;
                if (qx0 < ix0) qx0 = ix0;
                if (qy0 < iy0) qy0 = iy0;
                if (qx1 > ix1) qx1 = ix1;
                if (qy1 > iy1) qy1 = iy1;
                if (qx1 < qx0) qx1 = qx0;
                if (qy1 < qy0) qy1 = qy0;
                double aw = 0;
                for (int qy = qy0; qy <= qy1; qy++) {
                    for (int qx = qx0; qx <= qx1; qx++) {
                        double t[4];
                        image_texel(&im, qx, qy, t);
                        c[0] += t[0] * t[3]; c[1] += t[1] * t[3]; c[2] += t[2] * t[3];
                        aw += t[3];
                    }
                }
                if (aw <= 0) continue;
                c[0] /= aw; c[1] /= aw; c[2] /= aw;
                c[3] = aw / ((qx1 - qx0 + 1) * (qy1 - qy0 + 1));
            } else if (!smooth) {
                int tx = ifloor(fx), ty = ifloor(fy);
                if (tx > ix1) tx = ix1;
                if (ty > iy1) ty = iy1;
                image_texel(&im, tx, ty, c);
            } else {
                /* Premultiplied, so transparent texels don't bleed color. */
                double gx = fx - 0.5, gy = fy - 0.5;
                int tx = ifloor(gx), ty = ifloor(gy);
                double ax = gx - tx, ay = gy - ty, aw = 0;
                for (int k = 0; k < 4; k++) {
                    int qx = tx + (k & 1), qy = ty + (k >> 1);
                    if (qx < ix0) qx = ix0;
                    if (qy < iy0) qy = iy0;
                    if (qx > ix1) qx = ix1;
                    if (qy > iy1) qy = iy1;
                    double t[4], wgt = ((k & 1) ? ax : 1 - ax) * ((k >> 1) ? ay : 1 - ay);
                    image_texel(&im, qx, qy, t);
                    double wa = wgt * t[3];
                    c[0] += t[0] * wa; c[1] += t[1] * wa; c[2] += t[2] * wa;
                    aw += wa;
                }
                if (aw <= 0) continue;
                c[0] /= aw; c[1] /= aw; c[2] /= aw; c[3] = aw;
            }
            int a = (int)(c[3] + 0.5);
            if (a <= 0) continue;
            uint32_t col = 0xff000000u | ((uint32_t)(c[2] + 0.5) << 16) |
                           ((uint32_t)(c[1] + 0.5) << 8) | (uint32_t)(c[0] + 0.5);
            blend_pixel(r, x, y, col, a > 255 ? 255 : a);
        }
    }
    render_profile_finish(r, RENDER_OP_DRAW_IMAGE, started);
    return JS_UNDEFINED;
}

static JSValue image_data_from_abgr(JSContext *ctx, const uint32_t *src, int src_w, int src_h,
                                    int x, int y, int w, int h) {
    if (w <= 0 || h <= 0 || (long long)w * h > 16LL * 1024 * 1024) {
        return JS_ThrowRangeError(ctx, "ctx.getImageData: bad size %dx%d", w, h);
    }
    size_t len = (size_t)w * (size_t)h * 4;
    uint8_t *data = (uint8_t *)calloc(len, 1);
    if (!data) return JS_ThrowOutOfMemory(ctx);
    for (int yy = 0; yy < h; yy++) {
        int sy = y + yy;
        if (sy < 0 || sy >= src_h) continue;
        for (int xx = 0; xx < w; xx++) {
            int sx = x + xx;
            if (sx < 0 || sx >= src_w) continue;
            uint32_t p = src[(size_t)sy * src_w + sx];
            uint8_t *o = data + ((size_t)yy * w + xx) * 4;
            o[0] = p & 0xff; o[1] = (p >> 8) & 0xff; o[2] = (p >> 16) & 0xff; o[3] = p >> 24;
        }
    }
    JSValue buf = JS_NewArrayBufferCopy(ctx, data, len);
    free(data);
    if (JS_IsException(buf)) return buf;
    /* All three args: the constructor reads offset and length unchecked. */
    JSValue targs[3] = { buf, JS_NewInt32(ctx, 0), JS_NewInt64(ctx, (int64_t)len) };
    JSValue arr = JS_NewTypedArray(ctx, 3, (JSValueConst *)targs, JS_TYPED_ARRAY_UINT8);
    JS_FreeValue(ctx, buf);
    if (JS_IsException(arr)) return arr;
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "width", JS_NewInt32(ctx, w));
    JS_SetPropertyStr(ctx, o, "height", JS_NewInt32(ctx, h));
    JS_SetPropertyStr(ctx, o, "format", JS_NewString(ctx, "rgba"));
    JS_SetPropertyStr(ctx, o, "data", arr);
    return o;
}

/* getImageData(x, y, w, h) -> {width, height, format: 'rgba', data}.
 * Widget-local (the draw offset applies, the transform does not, as in
 * canvas); pixels outside the surface read as transparent black. */
static JSValue js_get_image_data(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 4) return JS_NULL;
    Runner *r = runner(ctx);
    int x = r->draw_offset_x + js_int_arg(ctx, argv, 0, 0), y = r->draw_offset_y + js_int_arg(ctx, argv, 1, 0);
    int w = js_int_arg(ctx, argv, 2, 0), h = js_int_arg(ctx, argv, 3, 0);
    return image_data_from_abgr(ctx, r->base, r->width, r->height, x, y, w, h);
}

/* env.captureScreen() -> {width, height, format: 'rgba', data} | null.
 * Captures the currently displayed screen via the CPU framebuffer (baking
 * external layers if needed) without re-running any widget's init/render. */
JSValue js_env_capture_screen(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val; (void)argc; (void)argv;
    Runner *r = runner(ctx);
    uint32_t *pixels = NULL;
    int w = 0, h = 0;
    if (!berrry_capture_screen_pixels(r, &pixels, &w, &h)) return JS_NULL;
    JSValue out = image_data_from_abgr(ctx, pixels, w, h, 0, 0, w, h);
    free(pixels);
    return out;
}

/* putImageData(img, x, y): replaces pixels (no blending, opaque), inside the
 * clip. Widget-local; the transform does not apply. */
static JSValue js_put_image_data(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    ImageRef im;
    if (argc < 3 || !image_ref(ctx, argv[0], &im)) return JS_UNDEFINED;
    Runner *r = runner(ctx);
    long long started = render_profile_start(r);
    int x0 = r->draw_offset_x + js_int_arg(ctx, argv, 1, 0), y0 = r->draw_offset_y + js_int_arg(ctx, argv, 2, 0);
    for (int yy = 0; yy < im.h; yy++) {
        int y = y0 + yy;
        if (y < 0 || y >= r->height) continue;
        if (r->clip_enabled && (y < r->clip_y || y >= r->clip_y + r->clip_h)) continue;
        for (int xx = 0; xx < im.w; xx++) {
            int x = x0 + xx;
            if (x < 0 || x >= r->width) continue;
            if (r->clip_enabled && (x < r->clip_x || x >= r->clip_x + r->clip_w)) continue;
            double c[4];
            image_texel(&im, xx, yy, c);
            r->base[(size_t)y * r->width + x] = 0xff000000u | ((uint32_t)c[2] << 16) |
                                                  ((uint32_t)c[1] << 8) | (uint32_t)c[0];
        }
    }
    r->drew_anything = 1;
    render_profile_finish(r, RENDER_OP_DRAW_IMAGE, started);
    return JS_UNDEFINED;
}

void make_ctx_ext(JSContext *ctx, JSValue obj) {
    static const struct { const char *name; JSCFunction *fn; int len; } fns[] = {
        { "beginPath", js_begin_path, 0 },
        { "moveTo", js_move_to, 2 },
        { "lineTo", js_line_to, 2 },
        { "quadraticCurveTo", js_quadratic_curve_to, 4 },
        { "bezierCurveTo", js_bezier_curve_to, 6 },
        { "arc", js_arc, 5 },
        { "ellipse", js_ellipse, 7 },
        { "rect", js_path_rect, 4 },
        { "roundRect", js_path_round_rect, 5 },
        { "closePath", js_close_path, 0 },
        { "fill", js_path_fill, 0 },
        { "stroke", js_path_stroke, 0 },
        { "strokePolyline", js_stroke_polyline, 7 },
        { "setLineCap", js_set_line_cap, 1 },
        { "setLineJoin", js_set_line_join, 1 },
        { "setMiterLimit", js_set_miter_limit, 1 },
        { "setLineDash", js_set_line_dash, 1 },
        { "getLineDash", js_get_line_dash, 0 },
        { "setLineDashOffset", js_set_line_dash_offset, 1 },
        { "setTextAlign", js_set_text_align, 1 },
        { "setTextBaseline", js_set_text_baseline, 1 },
        { "setImageSmoothing", js_set_image_smoothing, 1 },
        { "drawImage", js_draw_image, 3 },
        { "getImageData", js_get_image_data, 4 },
        { "putImageData", js_put_image_data, 3 },
    };
    for (size_t i = 0; i < sizeof(fns) / sizeof(fns[0]); i++) {
        JS_SetPropertyStr(ctx, obj, fns[i].name, JS_NewCFunction(ctx, fns[i].fn, fns[i].name, fns[i].len));
    }
}
