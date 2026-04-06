/*
 Copyright (C) 2010 Nokia Corporation and/or its subsidiary(-ies)
 Copyright (C) 2012, 2025 Igalia S.L.
 Copyright (C) 2012 Adobe Systems Incorporated

 This library is free software; you can redistribute it and/or
 modify it under the terms of the GNU Library General Public
 License as published by the Free Software Foundation; either
 version 2 of the License, or (at your option) any later version.

 This library is distributed in the hope that it will be useful,
 but WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
 Library General Public License for more details.

 You should have received a copy of the GNU Library General Public License
 along with this library; see the file COPYING.LIB.  If not, write to
 the Free Software Foundation, Inc., 51 Franklin Street, Fifth Floor,
 Boston, MA 02110-1301, USA.
 */

#include "config.h"
#include "BitmapTexture.h"

#if USE(TEXTURE_MAPPER)

#include "GLContext.h"
#include "GraphicsContext.h"
#include "GraphicsLayer.h"
#include "ImageBuffer.h"
#include "NativeImage.h"
#include "PlatformDisplay.h"
#include "TextureMapper.h"
#include "TextureMapperFlags.h"
#include "TextureMapperShaderProgram.h"
#include <wtf/HashMap.h>
#include <wtf/RefCounted.h>
#include <wtf/RefPtr.h>

#if OS(ANDROID)
#include <android/log.h>
#include <atomic>
#include <cctype>
#include <cstdio>
#include <cstring>
#include <string>
#include <sys/stat.h>
#include <unistd.h>
#endif

#if USE(CAIRO)
#include "CairoUtilities.h"
#include "RefPtrCairo.h"
#include <cairo.h>
#include <wtf/text/CString.h>
#endif

#if USE(SKIA)
WTF_IGNORE_WARNINGS_IN_THIRD_PARTY_CODE_BEGIN // GLib/Win port
#include <skia/core/SkImage.h>
#include <skia/core/SkPixmap.h>
#include <skia/core/SkStream.h>
#include <skia/encode/SkPngEncoder.h>
WTF_IGNORE_WARNINGS_IN_THIRD_PARTY_CODE_END
#endif

#if OS(DARWIN)
#define GL_UNSIGNED_INT_8_8_8_8_REV 0x8367
static const GLenum s_pixelDataType = GL_UNSIGNED_INT_8_8_8_8_REV;
#else
static const GLenum s_pixelDataType = GL_UNSIGNED_BYTE;
#endif

// On GLES3, the format we want for packed depth stencil is GL_DEPTH24_STENCIL8, but when added through
// the extension this format is called GL_DEPTH24_STENCIL8_OES. In any case they hold the same value 0x88F0
// so we can just use the first one.
// These definitions may not exist if this is a GLES1/2 context without the GL_OES_packed_depth_stencil
// extension. We need to define the one we want to use in order to build on every case.
#ifndef GL_DEPTH24_STENCIL8
#define GL_DEPTH24_STENCIL8 0x88F0
#endif

namespace WebCore {

#if OS(ANDROID)
#include <vector>
static constexpr const char* s_vibeWKDumpBaseDir = "/sdcard/Android/data/com.vibe.os/files/vibe-dumps";
static constexpr const char* s_vibeWKTileDumpDir = "/sdcard/Android/data/com.vibe.os/files/vibe-dumps/tiles";
static std::atomic<uint32_t> s_vibeWKDumpSequence { 0 };

static void vibeWKEnsureDumpDirs()
{
    mkdir("/sdcard/Android/data/com.vibe.os/files", 0755);
    mkdir(s_vibeWKDumpBaseDir, 0755);
    mkdir(s_vibeWKTileDumpDir, 0755);
}

static bool vibeWKShouldDumpRawTexture(int width, int height)
{
    if (width <= 0 || height <= 0)
        return false;

    if (width > 600 || height > 256)
        return false;

    // Focus on the coordinated tile traffic that matches the captcha dialog and footer bands.
    return true;
}

static void vibeWKDumpRawTexture(const char* label, const uint8_t* data, int width, int height, int bytesPerLine)
{
    if (!data || width <= 0 || height <= 0 || bytesPerLine <= 0 || !vibeWKShouldDumpRawTexture(width, height))
        return;

    vibeWKEnsureDumpDirs();

    auto sequence = s_vibeWKDumpSequence.fetch_add(1, std::memory_order_relaxed);
    std::string path = std::string(s_vibeWKDumpBaseDir) + "/" + label + "-" + std::to_string(width) + "x" + std::to_string(height) + "-" + std::to_string(sequence) + ".rgba";

    if (auto* file = fopen(path.c_str(), "wb")) {
        for (int y = 0; y < height; ++y)
            fwrite(data + y * bytesPerLine, 1, static_cast<size_t>(width) * 4, file);
        fclose(file);
        __android_log_print(ANDROID_LOG_INFO, "VibeWK",
            "BitmapTexture::dumpRaw path=%s size=%dx%d",
            path.c_str(), width, height);
    }
}

static void vibeWKLogBitmapUpload(const BitmapTexture& texture, const IntRect& targetRect, const IntPoint& sourceOffset, int bytesPerLine, PixelFormat pixelFormat)
{
    __android_log_print(ANDROID_LOG_INFO, "VibeWK",
        "BitmapTexture::updateContents tex=%u target=(%d,%d %dx%d) offset=(%d,%d) stride=%d pixelFormat=%d textureSize=%dx%d",
        texture.id(),
        targetRect.x(), targetRect.y(), targetRect.width(), targetRect.height(),
        sourceOffset.x(), sourceOffset.y(),
        bytesPerLine,
        static_cast<int>(pixelFormat),
        texture.size().width(), texture.size().height());
}

static void vibeWKLogBitmapUploadSamples(const uint8_t* data, const IntRect& targetRect, int bytesPerLine)
{
    if (!data || targetRect.isEmpty() || bytesPerLine <= 0)
        return;

    auto sampleAt = [&](int x, int y, uint8_t& r, uint8_t& g, uint8_t& b, uint8_t& a) {
        x = std::clamp(x, 0, std::max(0, targetRect.width() - 1));
        y = std::clamp(y, 0, std::max(0, targetRect.height() - 1));
        auto* px = data + y * bytesPerLine + x * 4;
        b = px[0];
        g = px[1];
        r = px[2];
        a = px[3];
    };

    uint8_t tlR { 0 }, tlG { 0 }, tlB { 0 }, tlA { 0 };
    uint8_t cR { 0 }, cG { 0 }, cB { 0 }, cA { 0 };
    uint8_t brR { 0 }, brG { 0 }, brB { 0 }, brA { 0 };
    sampleAt(0, 0, tlR, tlG, tlB, tlA);
    sampleAt(targetRect.width() / 2, targetRect.height() / 2, cR, cG, cB, cA);
    sampleAt(targetRect.width() - 1, targetRect.height() - 1, brR, brG, brB, brA);

    __android_log_print(ANDROID_LOG_INFO, "VibeWK",
        "BitmapTexture::samples tl=(%u,%u,%u,%u) center=(%u,%u,%u,%u) br=(%u,%u,%u,%u)",
        tlR, tlG, tlB, tlA,
        cR, cG, cB, cA,
        brR, brG, brB, brA);
}

static void vibeWKLogReadbackSamples(const char* label, const uint8_t* data, int width, int height, int bytesPerLine)
{
    if (!data || width <= 0 || height <= 0 || bytesPerLine <= 0)
        return;

    auto sampleAt = [&](int x, int y, uint8_t& r, uint8_t& g, uint8_t& b, uint8_t& a) {
        x = std::clamp(x, 0, std::max(0, width - 1));
        y = std::clamp(y, 0, std::max(0, height - 1));
        auto* px = data + y * bytesPerLine + x * 4;
        b = px[0];
        g = px[1];
        r = px[2];
        a = px[3];
    };

    uint8_t tlR { 0 }, tlG { 0 }, tlB { 0 }, tlA { 0 };
    uint8_t cR { 0 }, cG { 0 }, cB { 0 }, cA { 0 };
    uint8_t brR { 0 }, brG { 0 }, brB { 0 }, brA { 0 };
    sampleAt(0, 0, tlR, tlG, tlB, tlA);
    sampleAt(width / 2, height / 2, cR, cG, cB, cA);
    sampleAt(width - 1, height - 1, brR, brG, brB, brA);

    __android_log_print(ANDROID_LOG_INFO, "VibeWK",
        "BitmapTexture::%s tl=(%u,%u,%u,%u) center=(%u,%u,%u,%u) br=(%u,%u,%u,%u) size=%dx%d stride=%d",
        label,
        tlR, tlG, tlB, tlA,
        cR, cG, cB, cA,
        brR, brG, brB, brA,
        width, height, bytesPerLine);

    vibeWKDumpRawTexture(label, data, width, height, bytesPerLine);
}

static void vibeWKReadbackTextureSamples(const char* label, GLenum renderTarget, GLuint textureID, const IntRect& rect)
{
    if (!textureID || rect.isEmpty())
        return;

    GLint boundTexture = 0;
    GLint boundFramebuffer = 0;
    glGetIntegerv(renderTarget == GL_TEXTURE_EXTERNAL_OES ? GL_TEXTURE_BINDING_EXTERNAL_OES : GL_TEXTURE_BINDING_2D, &boundTexture);
    glGetIntegerv(GL_FRAMEBUFFER_BINDING, &boundFramebuffer);

    GLuint fbo = 0;
    glBindTexture(renderTarget, textureID);
    glGenFramebuffers(1, &fbo);
    glBindFramebuffer(GL_FRAMEBUFFER, fbo);
    glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, renderTarget, textureID, 0);

    std::vector<uint8_t> pixels(static_cast<size_t>(rect.width()) * rect.height() * 4);
    glReadPixels(rect.x(), rect.y(), rect.width(), rect.height(), GL_RGBA, GL_UNSIGNED_BYTE, pixels.data());
    __android_log_print(ANDROID_LOG_INFO, "VibeWK",
        "BitmapTexture::%s tex=%u rect=(%d,%d %dx%d) readbackError=0x%x",
        label, textureID, rect.x(), rect.y(), rect.width(), rect.height(), glGetError());
    vibeWKLogReadbackSamples(label, pixels.data(), rect.width(), rect.height(), rect.width() * 4);

    glBindFramebuffer(GL_FRAMEBUFFER, boundFramebuffer);
    glBindTexture(renderTarget, boundTexture);
    glDeleteFramebuffers(1, &fbo);
}

static bool vibeWKReadbackTextureRect(GLenum renderTarget, GLuint textureID, const IntRect& rect, std::vector<uint8_t>& pixels)
{
    if (!textureID || rect.isEmpty())
        return false;

    GLint boundTexture = 0;
    GLint boundFramebuffer = 0;
    glGetIntegerv(renderTarget == GL_TEXTURE_EXTERNAL_OES ? GL_TEXTURE_BINDING_EXTERNAL_OES : GL_TEXTURE_BINDING_2D, &boundTexture);
    glGetIntegerv(GL_FRAMEBUFFER_BINDING, &boundFramebuffer);

    GLuint fbo = 0;
    glBindTexture(renderTarget, textureID);
    glGenFramebuffers(1, &fbo);
    glBindFramebuffer(GL_FRAMEBUFFER, fbo);
    glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, renderTarget, textureID, 0);

    pixels.resize(static_cast<size_t>(rect.width()) * rect.height() * 4);
    glReadPixels(rect.x(), rect.y(), rect.width(), rect.height(), GL_RGBA, GL_UNSIGNED_BYTE, pixels.data());
    auto error = glGetError();

    glBindFramebuffer(GL_FRAMEBUFFER, boundFramebuffer);
    glBindTexture(renderTarget, boundTexture);
    glDeleteFramebuffers(1, &fbo);

    if (error != GL_NO_ERROR) {
        __android_log_print(ANDROID_LOG_INFO, "VibeWK",
            "BitmapTexture::debugDumpRect readback failed tex=%u rect=(%d,%d %dx%d) error=0x%x",
            textureID, rect.x(), rect.y(), rect.width(), rect.height(), error);
        return false;
    }

    return true;
}

static void vibeWKWriteTextFile(const std::string& path, const char* metadata)
{
    if (!metadata || !metadata[0])
        return;

    if (auto* file = fopen(path.c_str(), "wb")) {
        fwrite(metadata, 1, strlen(metadata), file);
        fclose(file);
    }
}

static void vibeWKDumpTexturePNG(const char* label, GLuint textureID, const IntRect& rect, const std::vector<uint8_t>& pixels, const char* metadata)
{
    if (!label || !label[0] || rect.isEmpty() || pixels.empty())
        return;

    vibeWKEnsureDumpDirs();

    static std::atomic<unsigned> dumpSequence { 0 };
    auto sequence = dumpSequence.fetch_add(1, std::memory_order_relaxed);
    if (sequence >= 256)
        return;

    auto safeLabel = std::string(label);
    for (auto& ch : safeLabel) {
        if (!(isalnum(static_cast<unsigned char>(ch)) || ch == '-' || ch == '_'))
            ch = '_';
    }

    std::string basePath = std::string(s_vibeWKTileDumpDir)
        + "/" + std::to_string(sequence)
        + "-" + safeLabel
        + "-tex" + std::to_string(textureID)
        + "-rect" + std::to_string(rect.x()) + "_" + std::to_string(rect.y())
        + "_" + std::to_string(rect.width()) + "x" + std::to_string(rect.height());

    SkImageInfo info = SkImageInfo::Make(rect.width(), rect.height(), kRGBA_8888_SkColorType, kPremul_SkAlphaType, SkColorSpace::MakeSRGB());
    SkPixmap pixmap(info, pixels.data(), info.minRowBytes());
    SkFILEWStream stream((basePath + ".png").c_str());
    auto encoded = SkPngEncoder::Encode(&stream, pixmap, { });
    vibeWKWriteTextFile(basePath + ".txt", metadata);

    __android_log_print(ANDROID_LOG_INFO, "VibeWK",
        "BitmapTexture::debugDumpRect label=%s tex=%u rect=(%d,%d %dx%d) wrote=%d path=%s.png",
        label, textureID, rect.x(), rect.y(), rect.width(), rect.height(), encoded, basePath.c_str());
}
#endif

void BitmapTexture::determineRenderTargetAndBinding()
{
    if (m_flags.contains(Flags::ExternalOESRenderTarget)) {
        m_renderTarget = GL_TEXTURE_EXTERNAL_OES;
        m_binding = GL_TEXTURE_BINDING_EXTERNAL_OES;
        return;
    }

    m_binding = GL_TEXTURE_BINDING_2D;
    m_renderTarget = GL_TEXTURE_2D;
}

GLenum BitmapTexture::textureFormat() const
{
    return m_flags.contains(Flags::UseBGRALayout) ? GL_BGRA : GL_RGBA;
}

GLenum depthBufferFormat()
{
    auto* glContext = GLContext::current();
    if (glContext->version() >= 300 || glContext->glExtensions().OES_packed_depth_stencil)
        return GL_DEPTH24_STENCIL8;

    return GL_DEPTH_COMPONENT16;
}

BitmapTexture::BitmapTexture(const IntSize& size, OptionSet<Flags> flags)
    : m_flags(flags)
    , m_size(size)
    , m_pixelFormat(flags.contains(Flags::UseBGRALayout) ? PixelFormat::BGRA8 : PixelFormat::RGBA8)
{
    determineRenderTargetAndBinding();
#if USE(GBM)
    if (m_flags.contains(Flags::BackedByDMABuf)) {
        OptionSet<MemoryMappedGPUBuffer::BufferFlag> bufferFlags;
        if (flags.contains(Flags::ForceLinearBuffer)) {
            ASSERT(!flags.contains(Flags::ForceVivanteSuperTiledBuffer));
            bufferFlags.add(MemoryMappedGPUBuffer::BufferFlag::ForceLinear);
        }

        if (flags.contains(Flags::ForceVivanteSuperTiledBuffer)) {
            ASSERT(!flags.contains(Flags::ForceLinearBuffer));
            bufferFlags.add(MemoryMappedGPUBuffer::BufferFlag::ForceVivanteSuperTiled);
        }

        if (flags.contains(Flags::UseBGRALayout))
            bufferFlags.add(MemoryMappedGPUBuffer::BufferFlag::UseBGRALayout);

        m_memoryMappedGPUBuffer = MemoryMappedGPUBuffer::create(m_size, bufferFlags);

        // Proceed as usual with GL texture creation if the dma-buf creation failed.
        // as we only want to allocate the dma-buf, but neither map it, nor create a texture now - but when we
        // need it (from the thread that needs it!).
        if (allocateTextureFromMemoryMappedGPUBuffer())
            return;

        m_flags.remove(Flags::BackedByDMABuf);
    }
#endif

    GLint boundTexture = 0;
    glGetIntegerv(m_binding, &boundTexture);

    allocateTexture();

    glBindTexture(m_renderTarget, boundTexture);
}

void BitmapTexture::createTexture()
{
    ASSERT(!m_id);
    glGenTextures(1, &m_id);
    glBindTexture(m_renderTarget, m_id);

#if OS(ANDROID)
    __android_log_print(ANDROID_LOG_INFO, "VibeWK",
        "BitmapTexture::createTexture tex=%u size=%dx%d renderTarget=0x%x flags=0x%x pixelFormat=%d",
        m_id, m_size.width(), m_size.height(), m_renderTarget, static_cast<unsigned>(m_flags.toRaw()), static_cast<int>(m_pixelFormat));
#endif

    GLenum filter = m_flags.contains(Flags::NearestFiltering) ? GL_NEAREST : GL_LINEAR;
    glTexParameteri(m_renderTarget, GL_TEXTURE_MIN_FILTER, filter);
    glTexParameteri(m_renderTarget, GL_TEXTURE_MAG_FILTER, filter);
    glTexParameteri(m_renderTarget, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    glTexParameteri(m_renderTarget, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
}

void BitmapTexture::allocateTexture()
{
    createTexture();
    glTexImage2D(m_renderTarget, 0, GL_RGBA, m_size.width(), m_size.height(), 0, textureFormat(), s_pixelDataType, nullptr);
}

size_t BitmapTexture::sizeInBytes() const
{
    auto size = allocatedSize();
    if (size.isEmpty())
        return 0;

    const auto bytesPerRow = CheckedUint32(size.width()) * 4;
    return CheckedUint32(size.height()) * bytesPerRow;
}

#if USE(GBM)
IntSize BitmapTexture::allocatedSize() const
{
    return m_memoryMappedGPUBuffer ? m_memoryMappedGPUBuffer->allocatedSize() : m_size;
}

bool BitmapTexture::allocateTextureFromMemoryMappedGPUBuffer()
{
    if (!m_memoryMappedGPUBuffer)
        return false;

    if (auto eglImage = m_memoryMappedGPUBuffer->createEGLImageFromDMABuf()) {
        createTexture();
        glEGLImageTargetTexture2DOES(m_renderTarget, eglImage);

        auto& display = WebCore::PlatformDisplay::sharedDisplay();
        display.destroyEGLImage(eglImage);
        return true;
    }

    LOG_ERROR("Cannot create EGLImage from dma-buf -- rendering will be broken.");
    return false;
}

BitmapTexture::BitmapTexture(EGLImage image, const IntSize& size, OptionSet<Flags> flags)
    : m_flags(flags)
    , m_size(size)
{
    determineRenderTargetAndBinding();

    GLint boundTexture = 0;
    glGetIntegerv(m_binding, &boundTexture);

    createTexture();
    glEGLImageTargetTexture2DOES(m_renderTarget, image);

    glBindTexture(m_renderTarget, boundTexture);
}
#endif

void BitmapTexture::swapTexture(BitmapTexture& other)
{
    RELEASE_ASSERT(m_size == other.m_size);
    RELEASE_ASSERT(!m_flags.contains(Flags::DepthBuffer));
    RELEASE_ASSERT(!other.m_flags.contains(Flags::DepthBuffer));

#if OS(ANDROID)
    auto sampleRect = IntRect(IntPoint::zero(), m_size);
    debugLogSamples("swapBeforeThis", sampleRect);
    other.debugLogSamples("swapBeforeOther", sampleRect);
    __android_log_print(ANDROID_LOG_INFO, "VibeWK",
        "BitmapTexture::swapTexture thisTex=%u otherTex=%u size=%dx%d",
        id(), other.id(), m_size.width(), m_size.height());
#endif

#if USE(GBM)
    std::swap(m_memoryMappedGPUBuffer, other.m_memoryMappedGPUBuffer);
#endif
    std::swap(m_flags, other.m_flags);
    std::swap(m_id, other.m_id);

    // This texture needs to be in the same pixel format as the 'other'
    // texture, before the reset above. The 'other' texture should be
    // reset to RGBA default pixel format.
    m_pixelFormat = other.m_pixelFormat;
    other.m_pixelFormat = PixelFormat::RGBA8;

#if OS(ANDROID)
    debugLogSamples("swapAfterThis", IntRect(IntPoint::zero(), m_size));
    other.debugLogSamples("swapAfterOther", IntRect(IntPoint::zero(), other.m_size));
#endif
}

void BitmapTexture::reset(const IntSize& size, OptionSet<Flags> flags)
{
#if USE(GBM)
    // We don't support switching from dmabuf backing to regular textures -- there is no use-case for that scenario.
    RELEASE_ASSERT(m_flags.contains(Flags::BackedByDMABuf) == flags.contains(Flags::BackedByDMABuf));
#endif

    m_flags = flags;
    m_shouldClear = true;
    m_pixelFormat = flags.contains(Flags::UseBGRALayout) ? PixelFormat::BGRA8 : PixelFormat::RGBA8;
    m_filterOperation = nullptr;

#if OS(ANDROID)
    __android_log_print(ANDROID_LOG_INFO, "VibeWK",
        "BitmapTexture::reset tex=%u oldSize=%dx%d newSize=%dx%d flags=0x%x pixelFormat=%d",
        id(), m_size.width(), m_size.height(), size.width(), size.height(), static_cast<unsigned>(m_flags.toRaw()), static_cast<int>(m_pixelFormat));
#endif

    if (!flags.contains(Flags::DepthBuffer)) {
        if (m_fbo) {
            glDeleteFramebuffers(1, &m_fbo);
            m_fbo = 0;
        }

        if (m_depthBufferObject) {
            glDeleteRenderbuffers(1, &m_depthBufferObject);
            m_depthBufferObject = 0;
        }

        if (m_stencilBufferObject) {
            glDeleteRenderbuffers(1, &m_stencilBufferObject);
            m_stencilBufferObject = 0;
        }

        m_stencilBound = false;
        m_clipStack = { };
    }

    if (m_size == size)
        return;
    m_size = size;

    determineRenderTargetAndBinding();

    GLint boundTexture = 0;
    glGetIntegerv(m_binding, &boundTexture);

#if USE(GBM)
    if (m_memoryMappedGPUBuffer) {
        if (m_id) {
            // Recreate GL texture, if it was present before.
            glDeleteTextures(1, &m_id);
            m_id = 0;
        }

        // Recreate MemoryMappedGPUBuffer with new size.
        m_memoryMappedGPUBuffer = MemoryMappedGPUBuffer::create(m_size, m_memoryMappedGPUBuffer->flags());

        if (allocateTextureFromMemoryMappedGPUBuffer()) {
            glBindTexture(m_renderTarget, boundTexture);
            return;
        }
    }
#endif

    glBindTexture(m_renderTarget, m_id);
    glTexImage2D(m_renderTarget, 0, GL_RGBA, m_size.width(), m_size.height(), 0, textureFormat(), s_pixelDataType, nullptr);
    glBindTexture(m_renderTarget, boundTexture);
}

void BitmapTexture::updateContents(const void* srcData, const IntRect& targetRect, const IntPoint& sourceOffset, int bytesPerLine, PixelFormat pixelFormat)
{
#if OS(ANDROID)
    vibeWKLogBitmapUpload(*this, targetRect, sourceOffset, bytesPerLine, pixelFormat);
#endif

    if (m_pixelFormat != pixelFormat) {
        // Only allow pixel format changes, if the whole texture content changes.
        ASSERT(targetRect.size() == m_size);
        ASSERT(targetRect.location().isZero());
        m_pixelFormat = pixelFormat;
    }

#if USE(GBM)
    // Use OpenGL to update multi-plane textures via glTexSubImage2D -- mmap() mode is only intended for single-plane images.
    if (m_memoryMappedGPUBuffer && (m_memoryMappedGPUBuffer->isLinear() || m_memoryMappedGPUBuffer->isVivanteSuperTiled())) {
        RELEASE_ASSERT(sourceOffset.isZero());
        if (auto writeScope = makeGPUBufferWriteScope(*m_memoryMappedGPUBuffer)) {
            m_memoryMappedGPUBuffer->updateContents(*writeScope, srcData, targetRect, bytesPerLine);
            return;
        }

        WTFLogAlways("ERROR: Update Bitmap Texture Contents failed to obtain MemoryMappedGPUBuffer write scope. Aborting fallback to OpenGL..."); // NOLINT
        CRASH();
    }
#endif

    glBindTexture(m_renderTarget, m_id);

    const unsigned bytesPerPixel = 4;
    auto data = static_cast<const uint8_t*>(srcData);
    Vector<uint8_t> temporaryData;
    IntPoint adjustedSourceOffset = sourceOffset;

    // Texture upload requires subimage buffer if driver doesn't support subimage and we don't have full image upload.
    bool supportsUnpackSubimage = GLContext::current()->glExtensions().EXT_unpack_subimage;
    bool requireSubImageBuffer = !supportsUnpackSubimage
        && !(bytesPerLine == static_cast<int>(targetRect.width() * bytesPerPixel) && adjustedSourceOffset == IntPoint::zero());

    // prepare temporaryData if necessary
    if (requireSubImageBuffer) {
        WTF_ALLOW_UNSAFE_BUFFER_USAGE_BEGIN // GLib/Win port
        temporaryData.resize(targetRect.width() * targetRect.height() * bytesPerPixel);
        auto dst = temporaryData.mutableSpan().data();
        data = dst;
        auto bits = static_cast<const uint8_t*>(srcData);
        auto src = bits + sourceOffset.y() * bytesPerLine + sourceOffset.x() * bytesPerPixel;
        const int targetBytesPerLine = targetRect.width() * bytesPerPixel;
        for (int y = 0; y < targetRect.height(); ++y) {
            memcpy(dst, src, targetBytesPerLine);
            src += bytesPerLine;
            dst += targetBytesPerLine;
        }
        WTF_ALLOW_UNSAFE_BUFFER_USAGE_END

        bytesPerLine = targetBytesPerLine;
        adjustedSourceOffset = IntPoint(0, 0);
    }

#if OS(ANDROID)
    vibeWKLogBitmapUploadSamples(data, targetRect, bytesPerLine);
#endif

    glBindTexture(m_renderTarget, m_id);

    if (supportsUnpackSubimage) {
        // Use the OpenGL sub-image extension, now that we know it's available.
        glPixelStorei(GL_UNPACK_ROW_LENGTH, bytesPerLine / bytesPerPixel);
        glPixelStorei(GL_UNPACK_SKIP_ROWS, adjustedSourceOffset.y());
        glPixelStorei(GL_UNPACK_SKIP_PIXELS, adjustedSourceOffset.x());
    }

    glTexSubImage2D(m_renderTarget, 0, targetRect.x(), targetRect.y(), targetRect.width(), targetRect.height(), textureFormat(), s_pixelDataType, data);

    if (supportsUnpackSubimage) {
        glPixelStorei(GL_UNPACK_ROW_LENGTH, 0);
        glPixelStorei(GL_UNPACK_SKIP_ROWS, 0);
        glPixelStorei(GL_UNPACK_SKIP_PIXELS, 0);
    }
}

void BitmapTexture::updateContents(NativeImage* frameImage, const IntRect& targetRect, const IntPoint& offset)
{
    if (!frameImage)
        return;

#if OS(ANDROID)
    __android_log_print(ANDROID_LOG_INFO, "VibeWK",
        "BitmapTexture::updateContents(nativeImage) tex=%u target=(%d,%d %dx%d) offset=(%d,%d) nativeImage=%p nativeImageSize=%dx%d",
        id(),
        targetRect.x(), targetRect.y(), targetRect.width(), targetRect.height(),
        offset.x(), offset.y(),
        frameImage,
        frameImage->size().width(), frameImage->size().height());
#endif

#if USE(CAIRO)
    cairo_surface_t* surface = frameImage->platformImage().get();
    const uint8_t* imageData = cairo_image_surface_get_data(surface);
    int bytesPerLine = cairo_image_surface_get_stride(surface);

    updateContents(imageData, targetRect, offset, bytesPerLine, PixelFormat::BGRA8);
#elif USE(SKIA)
    sk_sp<SkImage> surface = frameImage->platformImage();
    SkPixmap pixmap;
    if (surface->peekPixels(&pixmap))
        updateContents(pixmap.addr(), targetRect, offset, pixmap.rowBytes(), PixelFormat::BGRA8);
#else
    UNUSED_PARAM(targetRect);
    UNUSED_PARAM(offset);
    RELEASE_ASSERT_NOT_REACHED();
#endif
}

void BitmapTexture::updateContents(GraphicsLayer* sourceLayer, const IntRect& targetRect, const IntPoint& offset, float scale)
{
    // Making an unconditionally unaccelerated buffer here is OK because this code
    // isn't used by any platforms that respect the accelerated bit.
    auto imageBuffer = ImageBuffer::create(targetRect.size(), RenderingMode::Unaccelerated, RenderingPurpose::Unspecified, 1, DestinationColorSpace::SRGB(), PixelFormat::BGRA8);
    if (!imageBuffer)
        return;

    GraphicsContext& context = imageBuffer->context();
    context.setTextDrawingMode(TextDrawingMode::Fill);

    IntRect sourceRect(targetRect);
    sourceRect.setLocation(offset);
    sourceRect.scale(1 / scale);
    context.applyDeviceScaleFactor(scale);
    context.translate(-sourceRect.x(), -sourceRect.y());

    sourceLayer->paintGraphicsLayerContents(context, sourceRect);

    auto image = ImageBuffer::sinkIntoNativeImage(WTF::move(imageBuffer));
    if (!image)
        return;

    updateContents(image.get(), targetRect, IntPoint());
}

void BitmapTexture::initializeStencil()
{
    if (m_flags.contains(Flags::DepthBuffer)) {
        // We have a depth buffer and we're asked to have a stencil buffer as well. This is only
        // possible if packed depth stencil is available. If that's the case, just bind the depth
        // buffer as the stencil one if haven't done so. If packed depth stencil is not available
        // don't do anything, which will cause stencil clips on this surface to fail.
        if (depthBufferFormat() == GL_DEPTH24_STENCIL8 && !m_stencilBound) {
            glFramebufferRenderbuffer(GL_FRAMEBUFFER, GL_STENCIL_ATTACHMENT, GL_RENDERBUFFER, m_depthBufferObject);
            m_stencilBound = true;
        }
        return;
    }

    // We don't have a depth buffer. Use a stencil only buffer.
    if (m_stencilBufferObject)
        return;

    glGenRenderbuffers(1, &m_stencilBufferObject);
    glBindRenderbuffer(GL_RENDERBUFFER, m_stencilBufferObject);
    glRenderbufferStorage(GL_RENDERBUFFER, GL_STENCIL_INDEX8, m_size.width(), m_size.height());
    glBindRenderbuffer(GL_RENDERBUFFER, 0);
    glFramebufferRenderbuffer(GL_FRAMEBUFFER, GL_STENCIL_ATTACHMENT, GL_RENDERBUFFER, m_stencilBufferObject);
    glClearStencil(0);
    glClear(GL_STENCIL_BUFFER_BIT);
}

void BitmapTexture::initializeDepthBuffer()
{
    if (m_depthBufferObject)
        return;

    glGenRenderbuffers(1, &m_depthBufferObject);
    glBindRenderbuffer(GL_RENDERBUFFER, m_depthBufferObject);
    glRenderbufferStorage(GL_RENDERBUFFER, depthBufferFormat(), m_size.width(), m_size.height());
    glBindRenderbuffer(GL_RENDERBUFFER, 0);
    glFramebufferRenderbuffer(GL_FRAMEBUFFER, GL_DEPTH_ATTACHMENT, GL_RENDERBUFFER, m_depthBufferObject);
}

void BitmapTexture::clearIfNeeded()
{
    if (!m_shouldClear)
        return;

    m_clipStack.reset(IntRect(IntPoint::zero(), m_size), ClipStack::YAxisMode::Default);
    m_clipStack.applyIfNeeded();
    glClearColor(0, 0, 0, 0);
    glClearStencil(0);
    glClear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT | GL_STENCIL_BUFFER_BIT);
    m_shouldClear = false;
}

void BitmapTexture::createFboIfNeeded()
{
    if (m_fbo)
        return;

    glGenFramebuffers(1, &m_fbo);
    glBindFramebuffer(GL_FRAMEBUFFER, m_fbo);
    glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, m_renderTarget, id(), 0);
    if (m_flags.contains(Flags::DepthBuffer))
        initializeDepthBuffer();
    m_shouldClear = true;
}

void BitmapTexture::bindAsSurface()
{
    glBindTexture(m_renderTarget, 0);
    createFboIfNeeded();
    glBindFramebuffer(GL_FRAMEBUFFER, m_fbo);
    glViewport(0, 0, m_size.width(), m_size.height());
    if (m_flags.contains(Flags::DepthBuffer))
        glEnable(GL_DEPTH_TEST);
    else
        glDisable(GL_DEPTH_TEST);
    clearIfNeeded();
    m_clipStack.apply();
}

BitmapTexture::~BitmapTexture()
{
    glDeleteTextures(1, &m_id);

    if (m_fbo)
        glDeleteFramebuffers(1, &m_fbo);

    if (m_depthBufferObject)
        glDeleteRenderbuffers(1, &m_depthBufferObject);

    if (m_stencilBufferObject)
        glDeleteRenderbuffers(1, &m_stencilBufferObject);
}

void BitmapTexture::copyFromExternalTexture(GLuint sourceTextureID, const IntRect& targetRect, const IntSize& sourceOffset)
{
#if OS(ANDROID)
    __android_log_print(ANDROID_LOG_INFO, "VibeWK",
        "BitmapTexture::copyFromExternalTexture destTex=%u sourceTex=%u target=(%d,%d %dx%d) sourceOffset=(%d,%d) size=%dx%d",
        id(), sourceTextureID,
        targetRect.x(), targetRect.y(), targetRect.width(), targetRect.height(),
        sourceOffset.width(), sourceOffset.height(),
        m_size.width(), m_size.height());
#endif
    RELEASE_ASSERT(sourceOffset.width() + targetRect.width() <= m_size.width());
    RELEASE_ASSERT(sourceOffset.height() + targetRect.height() <= m_size.height());

    if (m_pixelFormat != PixelFormat::RGBA8) {
        // Only allow pixel format changes, if the whole texture content changes.
        ASSERT(targetRect.size() == m_size);
        ASSERT(targetRect.location().isZero());
        m_pixelFormat = PixelFormat::RGBA8;
    }

    GLint boundTexture = 0;
    GLint boundFramebuffer = 0;
    GLint boundActiveTexture = 0;

    determineRenderTargetAndBinding();

    glGetIntegerv(m_binding, &boundTexture);
    glGetIntegerv(GL_FRAMEBUFFER_BINDING, &boundFramebuffer);
    glGetIntegerv(GL_ACTIVE_TEXTURE, &boundActiveTexture);

    glBindTexture(m_renderTarget, sourceTextureID);

    GLuint copyFbo = 0;
    glGenFramebuffers(1, &copyFbo);
    glBindFramebuffer(GL_FRAMEBUFFER, copyFbo);
    glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, m_renderTarget, sourceTextureID, 0);
    auto readbackWidth = targetRect.width();
    auto readbackHeight = targetRect.height();
#if OS(ANDROID)
    std::vector<uint8_t> sourcePixels;
    {
        if (readbackWidth > 0 && readbackHeight > 0) {
            sourcePixels.resize(static_cast<size_t>(readbackWidth) * readbackHeight * 4);
            glReadPixels(sourceOffset.width(), sourceOffset.height(), readbackWidth, readbackHeight, GL_RGBA, GL_UNSIGNED_BYTE, sourcePixels.data());
            __android_log_print(ANDROID_LOG_INFO, "VibeWK",
                "BitmapTexture::copyFromExternalTexture sourceTex=%u destTex=%u source=(%d,%d %dx%d) dest=(%d,%d %dx%d) readbackError=0x%x",
                sourceTextureID, id(),
                sourceOffset.width(), sourceOffset.height(), readbackWidth, readbackHeight,
                targetRect.x(), targetRect.y(), targetRect.width(), targetRect.height(),
                glGetError());
            vibeWKLogReadbackSamples("copySourceSamples", sourcePixels.data(), readbackWidth, readbackHeight, readbackWidth * 4);
        }
    }
#endif

    glActiveTexture(GL_TEXTURE0);
    glBindTexture(m_renderTarget, id());
#if OS(ANDROID)
    // Mali appears to corrupt some partial tile updates when we rely on glCopyTexSubImage2D
    // from an FBO-backed source texture. Upload the resolved pixels explicitly instead.
    if (!sourcePixels.empty())
        glTexSubImage2D(m_renderTarget, 0, targetRect.x(), targetRect.y(), readbackWidth, readbackHeight, GL_RGBA, GL_UNSIGNED_BYTE, sourcePixels.data());
    else
        glCopyTexSubImage2D(m_renderTarget, 0, targetRect.x(), targetRect.y(), sourceOffset.width(), sourceOffset.height(), targetRect.width(), targetRect.height());
#else
    glCopyTexSubImage2D(m_renderTarget, 0, targetRect.x(), targetRect.y(), sourceOffset.width(), sourceOffset.height(), targetRect.width(), targetRect.height());
#endif
#if OS(ANDROID)
    __android_log_print(ANDROID_LOG_INFO, "VibeWK",
        "BitmapTexture::copyFromExternalTexture copyError=0x%x",
        glGetError());
#endif

#if OS(ANDROID)
    GLuint destReadbackFbo = 0;
    glGenFramebuffers(1, &destReadbackFbo);
    glBindFramebuffer(GL_FRAMEBUFFER, destReadbackFbo);
    glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, m_renderTarget, id(), 0);
    {
        if (readbackWidth > 0 && readbackHeight > 0) {
            std::vector<uint8_t> destPixels(static_cast<size_t>(readbackWidth) * readbackHeight * 4);
            glReadPixels(targetRect.x(), targetRect.y(), readbackWidth, readbackHeight, GL_RGBA, GL_UNSIGNED_BYTE, destPixels.data());
            __android_log_print(ANDROID_LOG_INFO, "VibeWK",
                "BitmapTexture::copyFromExternalTexture destReadbackError=0x%x",
                glGetError());
            vibeWKLogReadbackSamples("copyDestSamples", destPixels.data(), readbackWidth, readbackHeight, readbackWidth * 4);
        }
    }
    glDeleteFramebuffers(1, &destReadbackFbo);
#endif

    glBindTexture(m_renderTarget, boundTexture);
    glBindFramebuffer(GL_FRAMEBUFFER, boundFramebuffer);
    glBindTexture(m_renderTarget, boundTexture);
    glActiveTexture(boundActiveTexture);
    glDeleteFramebuffers(1, &copyFbo);
}

#if OS(ANDROID)
void BitmapTexture::debugLogSamples(const char* label, const IntRect& rect) const
{
    vibeWKReadbackTextureSamples(label, m_renderTarget, id(), rect);
}

void BitmapTexture::debugDumpRect(const char* label, const IntRect& rect, const char* metadata) const
{
    __android_log_print(ANDROID_LOG_INFO, "VibeWK",
        "BitmapTexture::debugDumpRect begin label=%s tex=%u rect=(%d,%d %dx%d)",
        label ? label : "<null>", id(), rect.x(), rect.y(), rect.width(), rect.height());
    std::vector<uint8_t> pixels;
    if (!vibeWKReadbackTextureRect(m_renderTarget, id(), rect, pixels))
        return;
    vibeWKDumpTexturePNG(label, id(), rect, pixels, metadata);
}
#endif

OptionSet<TextureMapperFlags> BitmapTexture::colorConvertFlags() const
{
    if (m_pixelFormat == PixelFormat::RGBA8)
        return { };

    if (m_flags.contains(Flags::UseBGRALayout))
        return { };

    // Our GL textures are stored in RGBA format. If we received an update in BGRA format, we write that BGRA data into
    // the RGBA GL texture without pixel format conversions, but instead use a shader program to transparently handle
    // the color conversion on-the-fly, when painting the texture.
#if CPU(LITTLE_ENDIAN)
    return TextureMapperFlags::ShouldConvertTextureBGRAToRGBA;
#else
    return TextureMapperFlags::ShouldConvertTextureARGBToRGBA;
#endif
}

} // namespace WebCore

#endif // USE(TEXTURE_MAPPER)
