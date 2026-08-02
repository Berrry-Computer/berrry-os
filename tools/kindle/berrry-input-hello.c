#include <errno.h>
#include <fcntl.h>
#include <linux/fb.h>
#include <linux/input.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>

typedef struct {
    unsigned char *base;
    size_t map_len;
    int width;
    int height;
    int stride;
    int bpp;
    int xoffset;
    int yoffset;
} Fb;

typedef struct {
    int valid;
    int minimum;
    int maximum;
} AbsRange;

static long long now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000LL + ts.tv_nsec / 1000000LL;
}

static const char *event_type_name(unsigned short type) {
    switch (type) {
    case EV_SYN: return "EV_SYN";
    case EV_KEY: return "EV_KEY";
    case EV_ABS: return "EV_ABS";
    case EV_REL: return "EV_REL";
    default: return "EV_OTHER";
    }
}

static const char *event_code_name(unsigned short type, unsigned short code) {
    if (type == EV_SYN && code == SYN_REPORT) return "SYN_REPORT";
    if (type == EV_KEY && code == BTN_TOUCH) return "BTN_TOUCH";
    if (type == EV_ABS) {
        switch (code) {
        case ABS_X: return "ABS_X";
        case ABS_Y: return "ABS_Y";
        case ABS_MT_SLOT: return "ABS_MT_SLOT";
        case ABS_MT_POSITION_X: return "ABS_MT_POSITION_X";
        case ABS_MT_POSITION_Y: return "ABS_MT_POSITION_Y";
        case ABS_MT_TRACKING_ID: return "ABS_MT_TRACKING_ID";
        case ABS_MT_PRESSURE: return "ABS_MT_PRESSURE";
        default: return "ABS_OTHER";
        }
    }
    return "CODE_OTHER";
}

static const char *glyph_for(char c) {
    switch (c) {
    case '0': return "111101101101101101111";
    case '1': return "010110010010010010111";
    case '2': return "111001001111100100111";
    case '3': return "111001001111001001111";
    case '4': return "101101101111001001001";
    case '5': return "111100100111001001111";
    case '6': return "111100100111101101111";
    case '7': return "111001001010010010010";
    case '8': return "111101101111101101111";
    case '9': return "111101101111001001111";
    case 'A': return "010101101111101101101";
    case 'B': return "110101101110101101110";
    case 'C': return "111100100100100100111";
    case 'D': return "110101101101101101110";
    case 'E': return "111100100110100100111";
    case 'F': return "111100100110100100100";
    case 'G': return "111100100101101101111";
    case 'H': return "101101101111101101101";
    case 'I': return "111010010010010010111";
    case 'K': return "101101110100110101101";
    case 'L': return "100100100100100100111";
    case 'N': return "101111111111101101101";
    case 'O': return "111101101101101101111";
    case 'P': return "110101101110100100100";
    case 'R': return "110101101110110101101";
    case 'S': return "111100100111001001111";
    case 'T': return "111010010010010010010";
    case 'U': return "101101101101101101111";
    case 'V': return "101101101101101101010";
    case 'W': return "101101101101111111101";
    case 'X': return "101101010010010101101";
    case 'Y': return "101101101010010010010";
    default: return "000000000000000000000";
    }
}

static void put_pixel(Fb *fb, int x, int y, unsigned char gray) {
    if (!fb->base || fb->bpp != 8 || x < 0 || y < 0 || x >= fb->width || y >= fb->height) {
        return;
    }

    size_t offset = (size_t)(y + fb->yoffset) * (size_t)fb->stride +
                    (size_t)(x + fb->xoffset);
    if (offset < fb->map_len) {
        fb->base[offset] = gray;
    }
}

static void fill_rect(Fb *fb, int x, int y, int w, int h, unsigned char gray) {
    for (int yy = y; yy < y + h; yy++) {
        for (int xx = x; xx < x + w; xx++) {
            put_pixel(fb, xx, yy, gray);
        }
    }
}

static void draw_rect(Fb *fb, int x, int y, int w, int h, int thick, unsigned char gray) {
    fill_rect(fb, x, y, w, thick, gray);
    fill_rect(fb, x, y + h - thick, w, thick, gray);
    fill_rect(fb, x, y, thick, h, gray);
    fill_rect(fb, x + w - thick, y, thick, h, gray);
}

static void draw_glyph(Fb *fb, int x, int y, char c, int scale, unsigned char gray) {
    const char *g = glyph_for(c);
    for (int row = 0; row < 7; row++) {
        for (int col = 0; col < 3; col++) {
            if (g[row * 3 + col] == '1') {
                fill_rect(fb, x + col * scale, y + row * scale, scale, scale, gray);
            }
        }
    }
}

static void draw_text(Fb *fb, int x, int y, const char *text, int scale, unsigned char gray) {
    int cursor = x;
    for (const char *p = text; *p; p++) {
        if (*p == ' ') {
            cursor += 3 * scale;
            continue;
        }
        draw_glyph(fb, cursor, y, *p, scale, gray);
        cursor += 4 * scale;
    }
}

static void clear_visible(Fb *fb, unsigned char gray) {
    for (int y = 0; y < fb->height; y++) {
        for (int x = 0; x < fb->width; x++) {
            put_pixel(fb, x, y, gray);
        }
    }
}

static void draw_base(Fb *fb) {
    if (!fb->base) {
        return;
    }

    clear_visible(fb, 0xf4);
    int margin = fb->width / 24;
    if (margin < 24) {
        margin = 24;
    }
    int scale = fb->width / 92;
    if (scale < 8) {
        scale = 8;
    }
    draw_rect(fb, margin, margin, fb->width - margin * 2, fb->height - margin * 2, 7, 0x00);
    draw_text(fb, margin + 80, margin + 110, "BERRRY", scale, 0x00);
    draw_text(fb, margin + 80, margin + 110 + scale * 9, "INPUT", scale, 0x00);
    draw_text(fb, margin + 80, margin + 110 + scale * 18, "TOUCH", scale, 0x00);
    fill_rect(fb, margin + 80, margin + 110 + scale * 30, fb->width - margin * 2 - 160, 5, 0x66);
}

static void draw_touch(Fb *fb, int x, int y, int sample) {
    if (!fb->base) {
        return;
    }

    int r = 34 + (sample % 3) * 10;
    draw_rect(fb, x - r, y - r, r * 2 + 1, r * 2 + 1, 4, 0x00);
    fill_rect(fb, x - 6, y - r - 32, 12, 64, 0x00);
    fill_rect(fb, x - r - 32, y - 6, 64, 12, 0x00);
}

static void refresh_display(void) {
    int rc = system("/usr/sbin/eips \"\" >/dev/null 2>&1 &");
    if (rc != 0) {
        (void)system("eips \"\" >/dev/null 2>&1 &");
    }
}

static int fb_open(Fb *fb) {
    memset(fb, 0, sizeof(*fb));

    int fd = open("/dev/fb0", O_RDWR);
    if (fd < 0) {
        printf("fb open failed: %s\n", strerror(errno));
        return -1;
    }

    struct fb_fix_screeninfo fix;
    struct fb_var_screeninfo var;
    memset(&fix, 0, sizeof(fix));
    memset(&var, 0, sizeof(var));

    if (ioctl(fd, FBIOGET_FSCREENINFO, &fix) != 0 ||
        ioctl(fd, FBIOGET_VSCREENINFO, &var) != 0) {
        printf("fb ioctl failed: %s\n", strerror(errno));
        close(fd);
        return -1;
    }

    printf("fb id=%.16s line_length=%u smem_len=%u\n", fix.id, fix.line_length, fix.smem_len);
    printf("fb xres=%u yres=%u xres_virtual=%u yres_virtual=%u bpp=%u rotate=%u\n",
           var.xres, var.yres, var.xres_virtual, var.yres_virtual, var.bits_per_pixel, var.rotate);

    if (var.bits_per_pixel != 8) {
        printf("fb unsupported bpp=%u\n", var.bits_per_pixel);
        close(fd);
        return -1;
    }

    size_t map_len = fix.smem_len ? fix.smem_len : (size_t)fix.line_length * (size_t)var.yres_virtual;
    unsigned char *base = mmap(NULL, map_len, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (base == MAP_FAILED) {
        printf("fb mmap failed: %s\n", strerror(errno));
        close(fd);
        return -1;
    }

    fb->base = base;
    fb->map_len = map_len;
    fb->width = (int)var.xres;
    fb->height = (int)var.yres;
    fb->stride = (int)fix.line_length;
    fb->bpp = (int)var.bits_per_pixel;
    fb->xoffset = (int)var.xoffset;
    fb->yoffset = (int)var.yoffset;

    close(fd);
    return 0;
}

static void fb_close(Fb *fb) {
    if (fb->base) {
        (void)msync(fb->base, fb->map_len, MS_ASYNC);
        munmap(fb->base, fb->map_len);
        fb->base = NULL;
    }
}

static AbsRange query_abs(int fd, int code, const char *name) {
    struct input_absinfo info;
    memset(&info, 0, sizeof(info));
    AbsRange range = {0, 0, 0};
    if (ioctl(fd, EVIOCGABS(code), &info) == 0) {
        range.valid = 1;
        range.minimum = info.minimum;
        range.maximum = info.maximum;
        printf("abs %s min=%d max=%d fuzz=%d flat=%d resolution=%d\n",
               name, info.minimum, info.maximum, info.fuzz, info.flat, info.resolution);
    } else {
        printf("abs %s unavailable: %s\n", name, strerror(errno));
    }
    return range;
}

static int map_abs(int value, AbsRange range, int out_max) {
    if (out_max <= 1) {
        return 0;
    }
    if (!range.valid || range.maximum <= range.minimum) {
        if (value < 0) return 0;
        if (value >= out_max) return out_max - 1;
        return value;
    }
    if (value < range.minimum) value = range.minimum;
    if (value > range.maximum) value = range.maximum;

    long long numerator = (long long)(value - range.minimum) * (long long)(out_max - 1);
    long long denominator = range.maximum - range.minimum;
    return (int)(numerator / denominator);
}

int main(int argc, char **argv) {
    const char *path = argc > 1 ? argv[1] : "/dev/input/event1";
    int duration_ms = argc > 2 ? atoi(argv[2]) : 12000;
    if (duration_ms < 1000) {
        duration_ms = 1000;
    }
    setvbuf(stdout, NULL, _IOLBF, 0);

    printf("input path=%s\n", path);
    printf("capture duration_ms=%d\n", duration_ms);
    printf("uid=%ld gid=%ld euid=%ld egid=%ld\n",
           (long)getuid(), (long)getgid(), (long)geteuid(), (long)getegid());

    Fb fb;
    int fb_ok = fb_open(&fb) == 0;
    if (fb_ok) {
        draw_base(&fb);
        refresh_display();
    }

    int fd = open(path, O_RDONLY | O_NONBLOCK);
    if (fd < 0) {
        printf("input open failed: %s\n", strerror(errno));
        fb_close(&fb);
        return 1;
    }

    char name[256] = {0};
    if (ioctl(fd, EVIOCGNAME(sizeof(name)), name) == 0) {
        printf("input name=%s\n", name);
    }

    AbsRange abs_x = query_abs(fd, ABS_X, "ABS_X");
    AbsRange abs_y = query_abs(fd, ABS_Y, "ABS_Y");
    AbsRange mt_x = query_abs(fd, ABS_MT_POSITION_X, "ABS_MT_POSITION_X");
    AbsRange mt_y = query_abs(fd, ABS_MT_POSITION_Y, "ABS_MT_POSITION_Y");
    (void)query_abs(fd, ABS_MT_SLOT, "ABS_MT_SLOT");
    (void)query_abs(fd, ABS_MT_TRACKING_ID, "ABS_MT_TRACKING_ID");
    fflush(stdout);

    struct pollfd pfd;
    pfd.fd = fd;
    pfd.events = POLLIN;

    int raw_x = 0;
    int raw_y = 0;
    int have_x = 0;
    int have_y = 0;
    int touching = 0;
    int tracking = -1;
    int events = 0;
    int samples = 0;
    long long start = now_ms();
    long long deadline = start + duration_ms;
    long long last_refresh = start;

    printf("capture begin duration_ms=%d\n", duration_ms);
    while (now_ms() < deadline) {
        int timeout = (int)(deadline - now_ms());
        if (timeout > 250) {
            timeout = 250;
        }
        if (timeout < 0) {
            timeout = 0;
        }

        int pr = poll(&pfd, 1, timeout);
        if (pr < 0) {
            if (errno == EINTR) {
                continue;
            }
            printf("poll failed: %s\n", strerror(errno));
            break;
        }
        if (pr == 0) {
            continue;
        }

        for (;;) {
            struct input_event ev;
            ssize_t n = read(fd, &ev, sizeof(ev));
            if (n < 0) {
                if (errno == EAGAIN || errno == EWOULDBLOCK) {
                    break;
                }
                printf("read failed: %s\n", strerror(errno));
                goto done;
            }
            if (n == 0) {
                break;
            }
            if (n != (ssize_t)sizeof(ev)) {
                printf("short read=%ld\n", (long)n);
                continue;
            }

            events++;
            printf("event %04d type=%s(%u) code=%s(%u) value=%d\n",
                   events,
                   event_type_name(ev.type), ev.type,
                   event_code_name(ev.type, ev.code), ev.code,
                   ev.value);

            if (ev.type == EV_KEY && ev.code == BTN_TOUCH) {
                touching = ev.value;
            } else if (ev.type == EV_ABS) {
                if (ev.code == ABS_X) {
                    raw_x = ev.value;
                    have_x = 1;
                } else if (ev.code == ABS_Y) {
                    raw_y = ev.value;
                    have_y = 1;
                } else if (ev.code == ABS_MT_POSITION_X) {
                    raw_x = ev.value;
                    have_x = 1;
                } else if (ev.code == ABS_MT_POSITION_Y) {
                    raw_y = ev.value;
                    have_y = 1;
                } else if (ev.code == ABS_MT_TRACKING_ID) {
                    tracking = ev.value;
                    touching = ev.value >= 0;
                }
            } else if (ev.type == EV_SYN && ev.code == SYN_REPORT && have_x && have_y) {
                AbsRange x_range = mt_x.valid ? mt_x : abs_x;
                AbsRange y_range = mt_y.valid ? mt_y : abs_y;
                int sx = fb_ok ? map_abs(raw_x, x_range, fb.width) : raw_x;
                int sy = fb_ok ? map_abs(raw_y, y_range, fb.height) : raw_y;
                samples++;
                printf("sample %04d raw=(%d,%d) screen=(%d,%d) touching=%d tracking=%d\n",
                       samples, raw_x, raw_y, sx, sy, touching, tracking);

                if (fb_ok) {
                    draw_touch(&fb, sx, sy, samples);
                    long long t = now_ms();
                    if (t - last_refresh > 700) {
                        refresh_display();
                        last_refresh = t;
                    }
                }
            }
        }
    }

done:
    close(fd);
    printf("input hello ok events=%d samples=%d duration_ms=%lld\n",
           events, samples, now_ms() - start);
    fflush(stdout);

    if (fb_ok) {
        refresh_display();
        fb_close(&fb);
    }

    return events > 0 ? 0 : 2;
}
