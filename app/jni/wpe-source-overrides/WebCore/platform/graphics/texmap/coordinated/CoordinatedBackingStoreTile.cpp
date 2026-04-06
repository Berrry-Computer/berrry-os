/*
 * Copyright (C) 2012 Nokia Corporation and/or its subsidiary(-ies)
 * Copyright (C) 2025 Igalia S.L.
 *
 * This library is free software; you can redistribute it and/or
 * modify it under the terms of the GNU Library General Public
 * License as published by the Free Software Foundation; either
 * version 2 of the License, or (at your option) any later version.
 *
 * This library is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
 * Library General Public License for more details.
 *
 * You should have received a copy of the GNU Library General Public License
 * along with this library; see the file COPYING.LIB.  If not, write to
 * the Free Software Foundation, Inc., 51 Franklin Street, Fifth Floor,
 * Boston, MA 02110-1301, USA.
 */

#include "config.h"
#include "CoordinatedBackingStoreTile.h"

#if USE(COORDINATED_GRAPHICS)
#include "BitmapTexturePool.h"
#include "CoordinatedTileBuffer.h"
#include "GraphicsLayer.h"
#include <wtf/SystemTracing.h>

#if OS(ANDROID)
#include <algorithm>
#include <android/log.h>
#include <string>
#endif

#if USE(SKIA)
#include "SkiaPaintingEngine.h"
#endif

namespace WebCore {

#if OS(ANDROID)
static void vibeWKLogPendingUpdate(const CoordinatedBackingStoreTile::Update& update)
{
    __android_log_print(ANDROID_LOG_INFO, "VibeWK",
        "CoordinatedBackingStoreTile::processPendingUpdates tile=(%d,%d %dx%d) source=(%d,%d %dx%d) offset=(%d,%d) supportsAlpha=%d backedByOpenGL=%d",
        update.tileRect.x(), update.tileRect.y(), update.tileRect.width(), update.tileRect.height(),
        update.sourceRect.x(), update.sourceRect.y(), update.sourceRect.width(), update.sourceRect.height(),
        update.bufferOffset.x(), update.bufferOffset.y(),
        update.buffer->supportsAlpha(), update.buffer->isBackedByOpenGL());
}

static void vibeWKLogTileBufferSamples(const CoordinatedUnacceleratedTileBuffer& buffer, const IntRect& sourceRect, const IntPoint& bufferOffset)
{
    auto* data = static_cast<const uint8_t*>(buffer.data());
    auto stride = buffer.stride();
    if (!data || sourceRect.isEmpty() || stride <= 0)
        return;

    auto sampleAt = [&](int x, int y, uint8_t& r, uint8_t& g, uint8_t& b, uint8_t& a) {
        x = std::clamp(x, 0, std::max(0, sourceRect.width() - 1));
        y = std::clamp(y, 0, std::max(0, sourceRect.height() - 1));
        auto* px = data + (bufferOffset.y() + y) * stride + (bufferOffset.x() + x) * 4;
        b = px[0];
        g = px[1];
        r = px[2];
        a = px[3];
    };

    uint8_t tlR { 0 }, tlG { 0 }, tlB { 0 }, tlA { 0 };
    uint8_t cR { 0 }, cG { 0 }, cB { 0 }, cA { 0 };
    uint8_t brR { 0 }, brG { 0 }, brB { 0 }, brA { 0 };
    sampleAt(0, 0, tlR, tlG, tlB, tlA);
    sampleAt(sourceRect.width() / 2, sourceRect.height() / 2, cR, cG, cB, cA);
    sampleAt(sourceRect.width() - 1, sourceRect.height() - 1, brR, brG, brB, brA);

    __android_log_print(ANDROID_LOG_INFO, "VibeWK",
        "CoordinatedBackingStoreTile::buffer samples tl=(%u,%u,%u,%u) center=(%u,%u,%u,%u) br=(%u,%u,%u,%u) source=(%d,%d %dx%d) offset=(%d,%d) stride=%d",
        tlR, tlG, tlB, tlA,
        cR, cG, cB, cA,
        brR, brG, brB, brA,
        sourceRect.x(), sourceRect.y(), sourceRect.width(), sourceRect.height(),
        bufferOffset.x(), bufferOffset.y(),
        stride);
}

static bool vibeWKShouldDumpAcceleratedUpdate(const CoordinatedBackingStoreTile::Update& update)
{
    if (!update.buffer->isBackedByOpenGL() || update.sourceRect.isEmpty())
        return false;

    auto tileWidth = update.tileRect.width();
    auto tileHeight = update.tileRect.height();
    auto sourceWidth = update.sourceRect.width();
    auto sourceHeight = update.sourceRect.height();

    if (tileWidth <= 0 || tileHeight <= 0 || sourceWidth <= 0 || sourceHeight <= 0)
        return false;

    // Focus on captcha-like tile traffic and partial/full tile updates feeding medium-sized UI regions.
    return tileWidth <= 600 && tileHeight <= 256
        && sourceWidth <= 600 && sourceHeight <= 256;
}

static std::string vibeWKTileUpdateMetadata(const CoordinatedBackingStoreTile::Update& update, const BitmapTexture* existingTexture, const BitmapTexture& sourceTexture, bool isSwap)
{
    char metadata[512];
    snprintf(metadata, sizeof(metadata),
        "mode=%s\nexistingTex=%u\nsourceTex=%u\ntileRect=%d,%d %dx%d\nsourceRect=%d,%d %dx%d\nbufferOffset=%d,%d\nsupportsAlpha=%d\nbackedByOpenGL=%d\n",
        isSwap ? "swap" : "copy",
        existingTexture ? existingTexture->id() : 0,
        sourceTexture.id(),
        update.tileRect.x(), update.tileRect.y(), update.tileRect.width(), update.tileRect.height(),
        update.sourceRect.x(), update.sourceRect.y(), update.sourceRect.width(), update.sourceRect.height(),
        update.bufferOffset.x(), update.bufferOffset.y(),
        update.buffer->supportsAlpha(),
        update.buffer->isBackedByOpenGL());
    return std::string(metadata);
}
#endif

CoordinatedBackingStoreTile::CoordinatedBackingStoreTile(float scale)
    : m_scale(scale)
{
}

CoordinatedBackingStoreTile::~CoordinatedBackingStoreTile() = default;

void CoordinatedBackingStoreTile::addUpdate(Update&& update)
{
    m_updates.append(WTF::move(update));
}

void CoordinatedBackingStoreTile::processPendingUpdates()
{
    auto updates = WTF::move(m_updates);
    auto updatesCount = updates.size();
    if (!updatesCount)
        return;

    WTFBeginSignpost(this, CoordinatedSwapBuffers, "%zu updates", updatesCount);
    for (unsigned updateIndex = 0; updateIndex < updatesCount; ++updateIndex) {
        auto& update = updates[updateIndex];

        WTFBeginSignpost(this, CoordinatedSwapBuffer, "%u/%zu, rect %ix%i+%i+%i", updateIndex + 1, updatesCount, update.tileRect.x(), update.tileRect.y(), update.tileRect.width(), update.tileRect.height());
#if OS(ANDROID)
        vibeWKLogPendingUpdate(update);
        __android_log_print(ANDROID_LOG_INFO, "VibeWK",
            "CoordinatedBackingStoreTile::processUpdate tile=(%d,%d %dx%d) source=(%d,%d %dx%d) bufferOffset=(%d,%d) backedByOpenGL=%d supportsAlpha=%d existingTex=%u scale=%.3f",
            update.tileRect.x(), update.tileRect.y(), update.tileRect.width(), update.tileRect.height(),
            update.sourceRect.x(), update.sourceRect.y(), update.sourceRect.width(), update.sourceRect.height(),
            update.bufferOffset.x(), update.bufferOffset.y(),
            update.buffer->isBackedByOpenGL(),
            update.buffer->supportsAlpha(),
            m_texture ? m_texture->id() : 0,
            m_scale);
#endif

        FloatRect unscaledTileRect(update.tileRect);
        unscaledTileRect.scale(1. / m_scale);

        OptionSet<BitmapTexture::Flags> flags { };
        if (update.buffer->supportsAlpha())
            flags.add(BitmapTexture::Flags::SupportsAlpha);

#if USE(SKIA) && USE(GBM)
        if (SkiaPaintingEngine::shouldUseLinearTileTextures()) {
            flags.add(BitmapTexture::Flags::BackedByDMABuf);
            flags.add(BitmapTexture::Flags::ForceLinearBuffer);
        } else if (SkiaPaintingEngine::shouldUseVivanteSuperTiledTileTextures()) {
            flags.add(BitmapTexture::Flags::BackedByDMABuf);
            flags.add(BitmapTexture::Flags::ForceVivanteSuperTiledBuffer);
        }
#endif

        WTFBeginSignpost(this, AcquireTexture);
        if (!m_texture || unscaledTileRect != m_rect) {
            m_rect = unscaledTileRect;
            m_texture = BitmapTexturePool::singleton().acquireTexture(update.tileRect.size(), flags);
        } else if (update.buffer->supportsAlpha() == m_texture->isOpaque())
            m_texture->reset(update.tileRect.size(), flags);
        WTFEndSignpost(this, AcquireTexture);

        update.buffer->waitUntilPaintingComplete();

#if USE(SKIA)
        if (update.buffer->isBackedByOpenGL()) {
#if OS(ANDROID)
            auto& buffer = static_cast<CoordinatedAcceleratedTileBuffer&>(update.buffer.get());
            __android_log_print(ANDROID_LOG_INFO, "VibeWK",
                "CoordinatedBackingStoreTile::acceleratedBuffer texture=%u source=(%d,%d %dx%d) offset=(%d,%d) tileSize=%dx%d",
                buffer.texture().id(),
                update.sourceRect.x(), update.sourceRect.y(), update.sourceRect.width(), update.sourceRect.height(),
                update.bufferOffset.x(), update.bufferOffset.y(),
                update.tileRect.width(), update.tileRect.height());
            bool shouldDumpUpdate = vibeWKShouldDumpAcceleratedUpdate(update);
            bool isSwap = update.sourceRect.size() == update.tileRect.size();
            auto dumpMetadata = shouldDumpUpdate ? vibeWKTileUpdateMetadata(update, m_texture.get(), buffer.texture(), isSwap) : std::string();
#endif
            WTFBeginSignpost(this, CopyTextureGPUToGPU);
            buffer.serverWait();

#if OS(ANDROID)
            if (shouldDumpUpdate) {
                __android_log_print(ANDROID_LOG_INFO, "VibeWK",
                    "CoordinatedBackingStoreTile::dumpAttempt phase=source mode=%s tex=%u rect=(%d,%d %dx%d)",
                    isSwap ? "swap" : "copy",
                    buffer.texture().id(),
                    update.sourceRect.x(), update.sourceRect.y(), update.sourceRect.width(), update.sourceRect.height());
                buffer.texture().debugDumpRect(isSwap ? "tile-source-swap" : "tile-source-copy", update.sourceRect, dumpMetadata.c_str());
            }
#endif

            // Fast path: whole tile content changed -- take ownership of the incoming texture, replacing the existing tile buffer (avoiding texture copies).
            if (update.sourceRect.size() == update.tileRect.size()) {
                ASSERT(update.sourceRect.location().isZero());
#if OS(ANDROID)
                __android_log_print(ANDROID_LOG_INFO, "VibeWK",
                    "CoordinatedBackingStoreTile::swapPath incomingTex=%u existingTex=%u tile=(%d,%d %dx%d)",
                    buffer.texture().id(),
                    m_texture ? m_texture->id() : 0,
                    update.tileRect.x(), update.tileRect.y(), update.tileRect.width(), update.tileRect.height());
                buffer.texture().debugLogSamples("swapPathIncoming", update.sourceRect);
                if (m_texture)
                    m_texture->debugLogSamples("swapPathExisting", IntRect(IntPoint::zero(), update.tileRect.size()));
#endif
                m_texture->swapTexture(buffer.texture());
            } else
                m_texture->copyFromExternalTexture(buffer.texture().id(), update.sourceRect, toIntSize(update.bufferOffset));

#if OS(ANDROID)
            if (shouldDumpUpdate) {
                auto destRect = isSwap ? IntRect(IntPoint::zero(), update.tileRect.size()) : update.sourceRect;
                __android_log_print(ANDROID_LOG_INFO, "VibeWK",
                    "CoordinatedBackingStoreTile::dumpAttempt phase=dest mode=%s tex=%u rect=(%d,%d %dx%d)",
                    isSwap ? "swap" : "copy",
                    m_texture ? m_texture->id() : 0,
                    destRect.x(), destRect.y(), destRect.width(), destRect.height());
                m_texture->debugDumpRect(isSwap ? "tile-dest-after-swap" : "tile-dest-after-copy", destRect, dumpMetadata.c_str());
            }
#endif

            WTFEndSignpost(this, CopyTextureGPUToGPU);
            WTFEndSignpost(this, CoordinatedSwapBuffer);
            continue;
        }
#endif

        WTFBeginSignpost(this, CopyTextureCPUToGPU);
        ASSERT(!update.buffer->isBackedByOpenGL());
        auto& buffer = static_cast<CoordinatedUnacceleratedTileBuffer&>(update.buffer.get());
#if OS(ANDROID)
        vibeWKLogTileBufferSamples(buffer, update.sourceRect, update.bufferOffset);
#endif
        m_texture->updateContents(buffer.data(), update.sourceRect, update.bufferOffset, buffer.stride(), buffer.pixelFormat());
        WTFEndSignpost(this, CopyTextureCPUToGPU);

        WTFEndSignpost(this, CoordinatedSwapBuffer);
    }
    WTFEndSignpost(this, CoordinatedSwapBuffers);
}

} // namespace WebCore

#endif // USE(COORDINATED_GRAPHICS)
