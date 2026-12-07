/**
 * canvas-project.js — 画布项目文件的编解码（与引擎无关）
 *
 * KM 引擎的画布存的是直通 RGBA 颜料和覆盖度（纸面只在显示时铺上），普通的
 * WebP / PNG 快照经过 2D canvas 预乘会丢掉低覆盖处的颜色，所以 KM 画布用项目格式保存：
 *
 *   { version: 2, width, height, active, savedAt,
 *     layers: [{ id, name, visible, locked, opacity, mix, png }] }
 *
 * 每层的 png 把直通 RGB 和覆盖度拆成左右两半、都写成不透明像素（打包规则与
 * history-worker.js 的 straight 模式一致），这样无损。格式与肥鱼画室的 .cfs 项目文件相同。
 *
 * Mixbox 引擎的画布本身就是不透明画面，继续用 WebP 快照（paletteStorage.save）。
 */
const CanvasProject = (() => {
    const VERSION = 2;
    const LAYER_LIMIT = 12;
    const BLEND_MODES = ['multiply', 'screen', 'overlay', 'darken', 'lighten', 'color-dodge', 'color-burn',
        'hard-light', 'soft-light', 'difference', 'exclusion', 'add', 'hue', 'saturation', 'color', 'luminosity'];
    // push：画笔把下方可见图层当同一张画布来混色，结果存在本层（单层画布就是这种）
    // km：单独绘画，显示时按 KM 混进下方；normal 与混合模式：按 RGB 合成
    const MIX_MODES = ['push', 'km', 'normal', ...BLEND_MODES];

    function layerCanvas(pixels, width, height) {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        if (pixels) canvas.getContext('2d').putImageData(new ImageData(pixels, width, height), 0, 0);
        return canvas;
    }

    // 主线程版打包（beforeunload 等不能等 worker 的场合）；worker 版见 history-worker.js
    function packPixels(pixels, width, height) {
        const packed = new Uint8ClampedArray(width * height * 8);
        const src = new Uint32Array(pixels.buffer, pixels.byteOffset, width * height);
        const out = new Uint32Array(packed.buffer);
        for (let y = 0; y < height; y++) {
            const row = y * width, rgb = row * 2, coverage = rgb + width;
            for (let x = 0; x < width; x++) {
                const texel = src[row + x];
                const a = texel >>> 24;
                out[rgb + x] = texel | 0xff000000;
                out[coverage + x] = a | (a << 8) | (a << 16) | 0xff000000;
            }
        }
        return packed;
    }

    function encodeLayerSync(pixels, width, height) {
        return layerCanvas(packPixels(pixels, width, height), width * 2, height).toDataURL('image/png');
    }

    function blankPixels(pixels) {
        const words = new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.length >> 2);
        for (let i = 0; i < words.length; i++) if (words[i]) return false;
        return true;
    }

    function readImage(url, width, height) {
        return new Promise((resolve, reject) => {
            const image = new Image();
            image.onerror = () => reject(new Error('Invalid layer image'));
            image.onload = () => {
                try {
                    const context = layerCanvas(null, width, height).getContext('2d');
                    context.drawImage(image, 0, 0, width, height);
                    resolve(context.getImageData(0, 0, width, height).data);
                } catch (error) { reject(error); }
            };
            image.src = url;
        });
    }

    // 等比缩进新尺寸并居中；空出的地方透明（就是纸面）
    function resample(pixels, oldW, oldH, width, height) {
        if (!pixels || (oldW === width && oldH === height)) return pixels;
        const canvas = layerCanvas(null, width, height);
        const context = canvas.getContext('2d');
        const scale = Math.min(1, width / oldW, height / oldH);
        const w = Math.round(oldW * scale), h = Math.round(oldH * scale);
        context.drawImage(layerCanvas(pixels, oldW, oldH), Math.round((width - w) / 2),
            Math.round((height - h) / 2), w, h);
        return context.getImageData(0, 0, width, height).data;
    }

    // 版本 1 用 spectral / pushBelow 两个开关，版本 2 换成 mix
    function migrateLayer(layer, version) {
        if (version === 2) {
            if (!MIX_MODES.includes(layer.mix)) throw new Error('Invalid layer mix');
            return layer;
        }
        const { spectral, pushBelow, ...rest } = layer;
        if (typeof spectral !== 'boolean' || (pushBelow !== undefined && typeof pushBelow !== 'boolean'))
            throw new Error('Invalid layer');
        return { ...rest, mix: spectral ? 'km' : 'normal' };
    }

    /** 校验并解码项目，图层像素重采样到 width × height。格式不对直接抛错。 */
    async function decode(project, width, height) {
        const { version, width: w, height: h, active, layers } = project || {};
        if ((version !== 1 && version !== 2) || !Number.isInteger(w) || !Number.isInteger(h) ||
            w < 1 || h < 1 || w > 4096 || h > 4096 ||
            !Array.isArray(layers) || !layers.length || layers.length > LAYER_LIMIT ||
            new Set(layers.map(layer => layer.id)).size !== layers.length ||
            !layers.some(layer => layer.id === active)) throw new Error('Invalid layered project');
        const decoded = [];
        for (const layer of layers) {
            const { id, name, visible, locked, opacity, mix, png } = migrateLayer(layer, version);
            if (!Number.isSafeInteger(id) || id < 1 || typeof name !== 'string' ||
                typeof visible !== 'boolean' || typeof locked !== 'boolean' ||
                !Number.isFinite(opacity) || opacity < 0 || opacity > 1 ||
                (png !== null && !/^data:image\/png;base64,/.test(png))) throw new Error('Invalid layer');
            let pixels = null;
            if (png) {
                const packed = await readImage(png, w * 2, h);
                pixels = new Uint8ClampedArray(w * h * 4);
                for (let y = 0; y < h; y++) {
                    for (let x = 0; x < w; x++) {
                        const dst = (y * w + x) * 4, rgb = (y * w * 2 + x) * 4;
                        pixels[dst] = packed[rgb];
                        pixels[dst + 1] = packed[rgb + 1];
                        pixels[dst + 2] = packed[rgb + 2];
                        pixels[dst + 3] = packed[rgb + w * 4];
                    }
                }
            }
            decoded.push({ id, name: name.slice(0, 64), visible, locked, opacity, mix,
                pixels: resample(pixels, w, h, width, height) });
        }
        return { active, layers: decoded };
    }

    /** 由已编码的图层组装项目（layers 里每项带 png 或 null） */
    function assemble(width, height, active, layers) {
        return { version: VERSION, width, height, active, savedAt: Date.now(), layers };
    }

    /** 单层画布的项目（KM 单画布保存用） */
    function single(width, height, png) {
        return assemble(width, height, 1, [{ id: 1, name: defaultLayerName(1), visible: true, locked: false,
            opacity: 1, mix: 'push', png }]);
    }

    function defaultLayerName(id) {
        return (typeof t === 'function' ? t('layerDefaultName', { n: id }) : 'Layer ' + id);
    }

    /** 直通 RGBA 的"盖上"合成：src 叠到 dst 上（就地改 dst） */
    function over(dst, src) {
        for (let i = 0; i < dst.length; i += 4) {
            const sa = src[i + 3];
            if (!sa) continue;
            if (sa === 255) { dst[i] = src[i]; dst[i + 1] = src[i + 1]; dst[i + 2] = src[i + 2]; dst[i + 3] = 255; continue; }
            const as = sa / 255, ad = dst[i + 3] / 255 * (1 - as), a = as + ad;
            for (let c = 0; c < 3; c++) dst[i + c] = Math.round((src[i + c] * as + dst[i + c] * ad) / a);
            dst[i + 3] = Math.round(a * 255);
        }
        return dst;
    }

    return { VERSION, LAYER_LIMIT, over, BLEND_MODES, MIX_MODES, packPixels, encodeLayerSync, blankPixels,
        readImage, resample, decode, assemble, single, defaultLayerName, layerCanvas };
})();

window.CanvasProject = CanvasProject;
