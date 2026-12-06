/**
 * history-worker.js
 *
 * 负责历史帧的无损压缩与解压：
 *   - compress:   Uint8ClampedArray → Blob (image/webp lossless)
 *   - decompress: Blob → Uint8ClampedArray
 *
 * 主线程消息格式：
 *   { type: 'compress',   id, pixels (ArrayBuffer), w, h, flipY?, straight?, format? }
 *   { type: 'decompress', id, blob, w, h, straight? }
 *
 * straight=true 用于带透明度的画布（KM 引擎的颜料层：纸面只在显示时才铺上）。
 * 2D canvas 会把 RGBA 预乘，低透明度处的颜色因此丢精度、全透明处直接丢光；
 * 所以把直通 RGB 和覆盖度拆成左右两半、都写成不透明像素再编码，解码时拼回。
 * 打包规则与图层项目文件（canvas-project.js）一致，format 可选 image/png 供项目文件用。
 *
 * 其中 flipY=true 表示 pixels 是 WebGL readPixels 的 raw 数据（原点在左下），
 * worker 内部会做 Y 翻转后再 putImageData，节省主线程 for-loop 开销。
 *
 * Worker 回复：
 *   { type: 'compressed',   id, blob }       // 压缩完成
 *   { type: 'decompressed', id, pixels }     // 解压完成（pixels 为 ArrayBuffer）
 *   { type: 'error',        id, reason }
 */

function flipYInPlace(src, w, h) {
    // src: Uint8ClampedArray (length = w*h*4)
    // 就地 Y 翻转；逐行 swap，复用一行的 tmp buffer。
    const rowSize = w * 4;
    const tmp = new Uint8ClampedArray(rowSize);
    const half = h >>> 1;
    for (let row = 0; row < half; row++) {
        const topOff = row * rowSize;
        const botOff = (h - 1 - row) * rowSize;
        tmp.set(src.subarray(topOff, topOff + rowSize));
        src.set(src.subarray(botOff, botOff + rowSize), topOff);
        src.set(tmp, botOff);
    }
    return src;
}

// 直通 RGBA → 两半不透明：左半 RGB，右半覆盖度（灰度）。按整像素 32 位小端字搬运。
function packStraight(pixels, w, h) {
    const packed = new Uint8ClampedArray(w * h * 8);
    const src = new Uint32Array(pixels.buffer, pixels.byteOffset, w * h);
    const out = new Uint32Array(packed.buffer);
    for (let y = 0; y < h; y++) {
        const row = y * w, rgb = row * 2, coverage = rgb + w;
        for (let x = 0; x < w; x++) {
            const texel = src[row + x];
            const a = texel >>> 24;
            out[rgb + x] = texel | 0xff000000;
            out[coverage + x] = a | (a << 8) | (a << 16) | 0xff000000;
        }
    }
    return packed;
}

function unpackStraight(packed, w, h) {
    const pixels = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const dst = (y * w + x) * 4, rgb = (y * w * 2 + x) * 4;
            pixels[dst] = packed[rgb];
            pixels[dst + 1] = packed[rgb + 1];
            pixels[dst + 2] = packed[rgb + 2];
            pixels[dst + 3] = packed[rgb + w * 4];
        }
    }
    return pixels;
}

async function compress(pixels, w, h, flipY, straight, format) {
    let arr = new Uint8ClampedArray(pixels);
    if (flipY) arr = flipYInPlace(arr, w, h);
    const width = straight ? w * 2 : w;
    if (straight) arr = packStraight(arr, w, h);
    const canvas = new OffscreenCanvas(width, h);
    canvas.getContext('2d').putImageData(new ImageData(arr, width, h), 0, 0);
    // 默认 WebP 无损：quality=1 且 type=webp。浏览器支持度高。
    return await canvas.convertToBlob(format === 'image/png' ? { type: 'image/png' } : { type: 'image/webp', quality: 1 });
}

async function decompress(blob, w, h, straight) {
    const bitmap = await createImageBitmap(blob);
    const width = straight ? w * 2 : w;
    const canvas = new OffscreenCanvas(width, h);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const data = ctx.getImageData(0, 0, width, h).data;
    return (straight ? unpackStraight(data, w, h) : data).buffer; // Transferable
}

self.onmessage = async (e) => {
    const { type, id } = e.data;
    try {
        if (type === 'compress') {
            const blob = await compress(e.data.pixels, e.data.w, e.data.h, !!e.data.flipY, !!e.data.straight, e.data.format);
            self.postMessage({ type: 'compressed', id, blob });
        } else if (type === 'decompress') {
            const buf = await decompress(e.data.blob, e.data.w, e.data.h, !!e.data.straight);
            self.postMessage({ type: 'decompressed', id, pixels: buf }, [buf]);
        }
    } catch (err) {
        self.postMessage({ type: 'error', id, reason: String(err) });
    }
};
