#include <errno.h>
#include <fcntl.h>
#include <linux/fb.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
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
    case 'D': return "110101101101101101110";
    case 'E': return "111100100110100100111";
    case 'F': return "111100100110100100100";
    case 'G': return "111100100101101101111";
    case 'H': return "101101101111101101101";
    case 'I': return "111010010010010010111";
    case 'K': return "101101110100110101101";
    case 'L': return "100100100100100100111";
    case 'M': return "101111111101101101101";
    case 'O': return "111101101101101101111";
    case 'P': return "110101101110100100100";
    case 'R': return "110101101110110101101";
    case 'V': return "101101101101101101010";
    case 'X': return "101101010010010101101";
    case 'Y': return "101101101010010010010";
    default: return "000000000000000000000";
    }
}

static void put_pixel(Fb *fb, int x, int y, unsigned char gray) {
    if (x < 0 || y < 0 || x >= fb->width || y >= fb->height) {
        return;
    }
    if (fb->bpp != 8) {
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

static void draw_probe(Fb *fb) {
    clear_visible(fb, 0xf8);

    int margin = fb->width / 22;
    if (margin < 24) {
        margin = 24;
    }
    int title_scale = fb->width / 86;
    if (title_scale < 8) {
        title_scale = 8;
    }
    int small_scale = fb->width / 150;
    if (small_scale < 5) {
        small_scale = 5;
    }

    draw_rect(fb, margin, margin, fb->width - margin * 2, fb->height - margin * 2, 8, 0x00);
    draw_rect(fb, margin + 28, margin + 28,
              fb->width - (margin + 28) * 2,
              fb->height - (margin + 28) * 2, 3, 0x66);

    int band_h = fb->height / 9;
    fill_rect(fb, margin + 60, margin + 80, fb->width - (margin + 60) * 2, band_h, 0xdd);
    fill_rect(fb, margin + 60, margin + 80 + band_h, fb->width - (margin + 60) * 2, band_h, 0xbb);
    fill_rect(fb, margin + 60, margin + 80 + band_h * 2, fb->width - (margin + 60) * 2, band_h, 0x88);
    fill_rect(fb, margin + 60, margin + 80 + band_h * 3, fb->width - (margin + 60) * 2, band_h, 0x44);

    draw_text(fb, margin + 90, margin + 130, "BERRRY", title_scale, 0x00);
    draw_text(fb, margin + 90, margin + 130 + title_scale * 9, "FB OK", title_scale, 0x00);

    int info_y = margin + 130 + title_scale * 21;
    char size_label[32];
    char bpp_label[16];
    snprintf(size_label, sizeof(size_label), "%dX%d", fb->width, fb->height);
    snprintf(bpp_label, sizeof(bpp_label), "%dBPP", fb->bpp);
    draw_text(fb, margin + 90, info_y, size_label, small_scale, 0x00);
    draw_text(fb, margin + 90, info_y + small_scale * 9, bpp_label, small_scale, 0x00);

    for (int i = 0; i < 18; i++) {
        int shade = 0x18 + i * 12;
        int x = margin + 80 + i * ((fb->width - margin * 2 - 160) / 18);
        int y = fb->height - margin - 170;
        fill_rect(fb, x, y, (fb->width - margin * 2 - 190) / 18, 80, (unsigned char)shade);
    }

    fill_rect(fb, margin + 50, margin + 50, 90, 90, 0x00);
    fill_rect(fb, fb->width - margin - 140, margin + 50, 90, 90, 0x55);
    fill_rect(fb, margin + 50, fb->height - margin - 140, 90, 90, 0xaa);
    fill_rect(fb, fb->width - margin - 140, fb->height - margin - 140, 90, 90, 0x00);
}

int main(void) {
    const char *path = "/dev/fb0";
    int fd = open(path, O_RDWR);
    if (fd < 0) {
        printf("open %s failed: %s\n", path, strerror(errno));
        return 1;
    }

    struct fb_fix_screeninfo fix;
    struct fb_var_screeninfo var;
    memset(&fix, 0, sizeof(fix));
    memset(&var, 0, sizeof(var));

    if (ioctl(fd, FBIOGET_FSCREENINFO, &fix) != 0) {
        printf("FBIOGET_FSCREENINFO failed: %s\n", strerror(errno));
        close(fd);
        return 2;
    }
    if (ioctl(fd, FBIOGET_VSCREENINFO, &var) != 0) {
        printf("FBIOGET_VSCREENINFO failed: %s\n", strerror(errno));
        close(fd);
        return 3;
    }

    printf("fb path=%s\n", path);
    printf("fb id=%.16s\n", fix.id);
    printf("fb smem_len=%u line_length=%u visual=%u type=%u\n",
           fix.smem_len, fix.line_length, fix.visual, fix.type);
    printf("fb xres=%u yres=%u xres_virtual=%u yres_virtual=%u\n",
           var.xres, var.yres, var.xres_virtual, var.yres_virtual);
    printf("fb xoffset=%u yoffset=%u bpp=%u grayscale=%u rotate=%u\n",
           var.xoffset, var.yoffset, var.bits_per_pixel, var.grayscale, var.rotate);

    if (var.bits_per_pixel != 8) {
        printf("unsupported bits_per_pixel=%u\n", var.bits_per_pixel);
        close(fd);
        return 4;
    }

    size_t map_len = fix.smem_len;
    if (map_len == 0) {
        map_len = (size_t)fix.line_length * (size_t)var.yres_virtual;
    }
    if (map_len == 0) {
        printf("invalid framebuffer map length\n");
        close(fd);
        return 5;
    }

    unsigned char *base = mmap(NULL, map_len, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (base == MAP_FAILED) {
        printf("mmap failed: %s\n", strerror(errno));
        close(fd);
        return 6;
    }

    Fb fb = {
        .base = base,
        .map_len = map_len,
        .width = (int)var.xres,
        .height = (int)var.yres,
        .stride = (int)fix.line_length,
        .bpp = (int)var.bits_per_pixel,
        .xoffset = (int)var.xoffset,
        .yoffset = (int)var.yoffset,
    };

    draw_probe(&fb);

    if (msync(base, map_len, MS_ASYNC) != 0) {
        printf("msync best-effort skipped: %s\n", strerror(errno));
    } else {
        puts("msync queued");
    }
    fsync(fd);
    munmap(base, map_len);
    close(fd);

    printf("drawn pixels=%d stride=%d map_len=%zu\n", fb.width * fb.height, fb.stride, map_len);
    puts("framebuffer hello ok");
    return 0;
}
