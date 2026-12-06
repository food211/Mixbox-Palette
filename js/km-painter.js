/**
 * KMWebGLPainter — Kubelka-Munk 物理混色引擎
 * 继承 BaseWebGLPainter，只包含 KM 专有部分：
 *  - 38波长光谱 KM 片段着色器
 *  - 纯 JS PNG 解码 + LUT 加载（绕开浏览器颜色管理）
 *  - LUT 绑定到纹理槽 2
 *
 * Copyright (C) 2026 food211
 * License: GPL-3.0 (https://www.gnu.org/licenses/gpl-3.0.html)
 * Repository: https://github.com/food211/Mixbox-Palette
 *
 * The 38-wavelength spectral basis (BASE reflectance coefficients) and CMF weights
 * used in the LUT generator are derived from spectral.js by Ronald van Wijnen,
 * used under the MIT License.
 * https://github.com/rvanwijnen/spectral.js
 * Copyright (c) Ronald van Wijnen
 */
// 一层叠到另一层上的合成（图层合成与笔刷读下方视图共用）。a 是上层乘过不透明度的覆盖度。
// 模式 0 普通"盖上"，1 KM 颜料混合，2+ 是 RGB 混合模式（顺序同 CanvasProject.BLEND_MODES）。
// 需要 km_mix 在作用域内。
const KM_COMPOSITE_GLSL = `
        float kmLum(vec3 c) { return dot(c, vec3(0.3, 0.59, 0.11)); }
        vec3 kmSetLum(vec3 c, float l) {
            c += l - kmLum(c);
            float y = kmLum(c), n = min(c.r, min(c.g, c.b)), x = max(c.r, max(c.g, c.b));
            if (n < 0.0) c = y + (c - y) * y / (y - n);
            if (x > 1.0) c = y + (c - y) * (1.0 - y) / (x - y);
            return c;
        }
        float kmSat(vec3 c) { return max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b)); }
        vec3 kmSetSat(vec3 c, float s) {
            float n = min(c.r, min(c.g, c.b)), x = max(c.r, max(c.g, c.b));
            return x > n ? (c - n) * s / (x - n) : vec3(0.0);
        }
        vec3 kmHardLight(vec3 b, vec3 s) {
            return mix(b * 2.0 * s, b + (2.0 * s - 1.0) - b * (2.0 * s - 1.0), step(0.5, s));
        }
        vec3 kmBlend(int mode, vec3 b, vec3 s) {
            switch (mode) {
                case 2: return b * s;
                case 3: return b + s - b * s;
                case 4: return kmHardLight(s, b);
                case 5: return min(b, s);
                case 6: return max(b, s);
                case 7: return mix(min(vec3(1.0), b / max(1.0 - s, 0.00001)), vec3(0.0), step(b, vec3(0.0)));
                case 8: return mix(1.0 - min(vec3(1.0), (1.0 - b) / max(s, 0.00001)), vec3(1.0), step(1.0, b));
                case 9: return kmHardLight(b, s);
                case 10: {
                    vec3 d = mix(sqrt(b), ((16.0 * b - 12.0) * b + 4.0) * b, step(b, vec3(0.25)));
                    return mix(b + (2.0 * s - 1.0) * (d - b), b - (1.0 - 2.0 * s) * b * (1.0 - b), step(s, vec3(0.5)));
                }
                case 11: return abs(b - s);
                case 12: return b + s - 2.0 * b * s;
                case 13: return min(b + s, vec3(1.0));
                case 14: return kmSetLum(kmSetSat(s, kmSat(b)), kmLum(b));
                case 15: return kmSetLum(kmSetSat(b, kmSat(s)), kmLum(b));
                case 16: return kmSetLum(s, kmLum(b));
                case 17: return kmSetLum(b, kmLum(s));
            }
            return s;
        }
        vec4 kmComposite(vec4 below, vec4 above, float a, int mode) {
            float b = below.a;
            float alpha = a + b * (1.0 - a);
            if (alpha <= 0.0) return vec4(0.0);
            if (mode == 1 && a > 0.0 && b > 0.0 && any(notEqual(above.rgb, below.rgb)))
                return vec4(mix(above.rgb, km_mix(below.rgb, above.rgb, a), b / alpha), alpha);
            if (mode >= 2 && a > 0.0) {
                vec3 backdrop = mix(vec3(1.0), below.rgb, b);
                vec3 shown = mix(backdrop, clamp(kmBlend(mode, backdrop, above.rgb), 0.0, 1.0), a);
                return vec4(clamp((shown - (1.0 - alpha)) / alpha, 0.0, 1.0), alpha);
            }
            return vec4((above.rgb * a + below.rgb * b * (1.0 - a)) / alpha, alpha);
        }`;

class KMWebGLPainter extends BaseWebGLPainter {

    constructor(canvas) {
        super(canvas);
        // 画布纹理存直通 RGBA 颜料与覆盖度，纸面只在显示时铺上：
        // 颜料与颜料按 KM 混，颜料落在白纸上只是盖住纸（覆盖度），不再把纸当白颜料混进去。
        this.paperUnder = true;
    }

    async init() {
        await super.init();
        console.log('✅ KMWebGLPainter 初始化完成（38波长光谱KM，WebGL2 + 3D LUT 32×32×320）');
    }

    // ─── 片段着色器 ───────────────────────────────

    _buildFragmentShader() {
        return `#version 300 es
        precision highp float;
        precision highp sampler3D;

        in vec2 v_texCoord;
        in vec2 v_canvasCoord;
        out vec4 outColor;

        uniform sampler2D u_canvasTexture;
        uniform sampler2D u_brushTexture;
        uniform sampler3D u_lut;
        uniform vec4 u_brushColor;
        uniform vec2 u_resolution;
        uniform vec2 u_currentPosition;
        uniform float u_brushRadius;
        uniform float u_baseMixStrength;
        uniform float u_useFalloff;
        uniform vec2 u_smearDir;
        uniform float u_smearLen;
        uniform float u_disableSmear;
        uniform float u_smudgeAlpha;
        uniform float u_isSmudge;
        uniform float u_smudgeSampleRadius;
        uniform float u_smudgeAngle;
        uniform float u_smudgeMix;
        uniform sampler2D u_smudgeHeatmap;
        uniform sampler2D u_wetHeatmap;
        uniform sampler2D u_depositHeatmap;
        uniform float u_isWatercolor;
        uniform float u_wetSmudgeMix;
        uniform float u_wetDepositPeak;
        uniform float u_wetBleedRadius;
        uniform float u_wetBleedMix;
        uniform float u_wetColdMix;
        uniform float u_wetSmearReach;

        const float maxHotWeight = 0.25;
        const float depositWidth = 0.2;

        // 颜色与白色的距离（0=纯白，1=最远离白色）
        float colorness(vec3 rgb) {
            return length(vec3(1.0) - rgb);
        }

        // 13点环形采样，返回加权平均色（纯 GPU，零 readPixels）
        
        vec3 km_mix(vec3 c1, vec3 c2, float t);
        uniform sampler2D u_kmBelow;
        uniform bool u_kmView;
        uniform float u_kmOpacity;
        uniform bool u_kmSmear;
        uniform vec2 u_kmSmearStep;
        uniform float u_kmSmearRate;
        uniform float u_kmSmearKeep;
        uniform bool u_kmSmearWet;
        uniform bool u_kmFlow;
        float kmHash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
        float kmNoise(vec2 p) {
            vec2 i = floor(p), f = fract(p);
            f = f * f * (3.0 - 2.0 * f);
            return mix(mix(kmHash(i), kmHash(i + vec2(1.0, 0.0)), f.x),
                mix(kmHash(i + vec2(0.0, 1.0)), kmHash(i + vec2(1.0, 1.0)), f.x), f.y);
        }
        ${KM_COMPOSITE_GLSL}
        vec4 kmView(vec2 uv) {
            vec4 layer = texture(u_canvasTexture, uv);
            if (!u_kmView) return layer;
            return kmComposite(texture(u_kmBelow, uv), layer, layer.a * u_kmOpacity, 0);
        }
        // Colour and coverage that, laid plainly over below and then paper, show what
        // (rgb, alpha) shows over paper. "Over" is linear, so this is exact where it
        // can be: coverage starts at the stroke's own (e0) and rises only as far as
        // needed to darken a channel to what the stroke shows. It never rises to
        // lighten: where the stroke thins the paint (lower alpha than below), this
        // layer cannot take paint off the layers under it, and covering them with
        // pale paint instead would turn into white pigment the next dab mixes in.
        vec4 kmBake(vec4 below, vec3 rgb, float alpha, float e0) {
            if (below.a <= 0.0) return vec4(rgb, e0);
            vec3 shown = mix(vec3(1.0), rgb, alpha);
            vec3 under = mix(vec3(1.0), below.rgb, below.a);
            vec3 down = mix(vec3(0.0), 1.0 - shown / max(under, 0.0001), step(shown + 0.00001, under));
            float e = clamp(max(e0, max(down.r, max(down.g, down.b))), 0.0, 1.0);
            if (e <= 0.0) return vec4(rgb, 0.0);
            return vec4(clamp((shown - under * (1.0 - e)) / e, 0.0, 1.0), e);
        }
        vec4 sampleSmudgeColor(vec2 center, float radius, float angle) {
            vec3 col = vec3(0.0);
            float totalW = 0.0;

            vec2 uv0 = center / u_resolution;
            uv0.y = 1.0 - uv0.y;
            vec4 s0 = kmView(uv0);
            float w0 = 0.4 * s0.a;
            col += s0.rgb * w0; totalW += w0;

            float r1 = radius * 0.4;
            for (int i = 0; i < 4; i++) {
                float a = angle + float(i) * 1.5707963;
                vec2 offset = vec2(cos(a), -sin(a)) * r1;
                vec2 uv = (center + offset) / u_resolution;
                uv.y = 1.0 - uv.y;
                uv = clamp(uv, 0.0, 1.0);
                vec4 s = kmView(uv);
                float w = 0.1 * s.a;
                col += s.rgb * w; totalW += w;
            }

            for (int i = 0; i < 8; i++) {
                float a = angle + float(i) * 0.7853982;
                vec2 offset = vec2(cos(a), -sin(a)) * radius;
                vec2 uv = (center + offset) / u_resolution;
                uv.y = 1.0 - uv.y;
                uv = clamp(uv, 0.0, 1.0);
                vec4 s = kmView(uv);
                float w = 0.025 * s.a;
                col += s.rgb * w; totalW += w;
            }

            return vec4(col / max(totalW, 0.001), totalW);
        }

        // XYZ→RGB 矩阵（列优先）
        const mat3 XYZ_TO_RGB = mat3(
             3.2409699419045226, -0.9692436362808796,  0.05563007969699366,
            -1.537383177570094,   1.8759675015077202, -0.20397695888897652,
            -0.4986107602930034,  0.04155505740717559, 1.0569715142428786
        );

        // CMF 权重（38波长，每4个打包为vec4，共10组）
        const vec4 CMF_X_0 = vec4(0.0000646920,0.0002194099,0.0011205744,0.0037666134);
        const vec4 CMF_X_1 = vec4(0.0118805536,0.0232864424,0.0345594182,0.0372237901);
        const vec4 CMF_X_2 = vec4(0.0324183761,0.0212332056,0.0104909908,0.0032958376);
        const vec4 CMF_X_3 = vec4(0.0005070352,0.0009486742,0.0062737181,0.0168646242);
        const vec4 CMF_X_4 = vec4(0.0286896490,0.0426748125,0.0562547481,0.0694703973);
        const vec4 CMF_X_5 = vec4(0.0830531517,0.0861260963,0.0904661377,0.0850038651);
        const vec4 CMF_X_6 = vec4(0.0709066691,0.0506288916,0.0354739619,0.0214682103);
        const vec4 CMF_X_7 = vec4(0.0125164568,0.0068045816,0.0034645658,0.0014976098);
        const vec4 CMF_X_8 = vec4(0.0007697005,0.0004073681,0.0001690104,0.0000952245);
        const vec4 CMF_X_9 = vec4(0.0000490310,0.0000199961,0.0,0.0);

        const vec4 CMF_Y_0 = vec4(0.0000018443,0.0000062053,0.0000310096,0.0001047484);
        const vec4 CMF_Y_1 = vec4(0.0003536405,0.0009514714,0.0022822632,0.0042073290);
        const vec4 CMF_Y_2 = vec4(0.0066887984,0.0098883960,0.0152494514,0.0214183109);
        const vec4 CMF_Y_3 = vec4(0.0334229302,0.0513100135,0.0704020839,0.0878387073);
        const vec4 CMF_Y_4 = vec4(0.0942490536,0.0979566703,0.0941521857,0.0867810237);
        const vec4 CMF_Y_5 = vec4(0.0788565339,0.0635267026,0.0537414168,0.0426460644);
        const vec4 CMF_Y_6 = vec4(0.0316173493,0.0208852059,0.0138601101,0.0081026402);
        const vec4 CMF_Y_7 = vec4(0.0046301023,0.0024913800,0.0012593034,0.0005416465);
        const vec4 CMF_Y_8 = vec4(0.0002779529,0.0001471081,0.0000610327,0.0000343873);
        const vec4 CMF_Y_9 = vec4(0.0000177060,0.0000072210,0.0,0.0);

        const vec4 CMF_Z_0 = vec4(0.0003050171,0.0010368067,0.0053131363,0.0179543926);
        const vec4 CMF_Z_1 = vec4(0.0570775815,0.1136516189,0.1733587262,0.1962065756);
        const vec4 CMF_Z_2 = vec4(0.1860823707,0.1399504754,0.0891745294,0.0478962114);
        const vec4 CMF_Z_3 = vec4(0.0281456254,0.0161376623,0.0077591019,0.0042961484);
        const vec4 CMF_Z_4 = vec4(0.0020055092,0.0008614711,0.0003690387,0.0001914287);
        const vec4 CMF_Z_5 = vec4(0.0001495556,0.0000923109,0.0000681349,0.0000288264);
        const vec4 CMF_Z_6 = vec4(0.0000157672,0.0000039406,0.0000015840,0.0);
        const vec4 CMF_Z_7 = vec4(0.0,0.0,0.0,0.0);
        const vec4 CMF_Z_8 = vec4(0.0,0.0,0.0,0.0);
        const vec4 CMF_Z_9 = vec4(0.0,0.0,0.0,0.0);

        float compand(float x) {
            x = max(0.0, x);
            return x > 0.0031308 ? 1.055 * pow(x, 1.0/2.4) - 0.055 : x * 12.92;
        }

        // 3D LUT 布局：32(R) × 32(G) × 320(B 方向，含 10 个 band × 32 切片)
        // XY 方向硬件 bilinear；Z 方向跨 band 边界的污染与旧 2D-tiled 实现等价（baking 系统性误差，观感一致）
        void sampleLUT(vec3 c,
            out vec4 R0, out vec4 R1, out vec4 R2, out vec4 R3, out vec4 R4,
            out vec4 R5, out vec4 R6, out vec4 R7, out vec4 R8, out vec4 R9)
        {
            vec3 cc = clamp(c, 0.0, 1.0);
            // f.r / f.g 走硬件 bilinear（给 texel 中心留 0.5 偏移）
            float u = (cc.r * 31.0 + 0.5) / 32.0;
            float v = (cc.g * 31.0 + 0.5) / 32.0;
            float fb = cc.b * 31.0;

            #define SAMPLE_BAND(band) \
                texture(u_lut, vec3(u, v, (float(band) * 32.0 + fb + 0.5) / 320.0))

            R0 = SAMPLE_BAND(0); R0 *= R0;
            R1 = SAMPLE_BAND(1); R1 *= R1;
            R2 = SAMPLE_BAND(2); R2 *= R2;
            R3 = SAMPLE_BAND(3); R3 *= R3;
            R4 = SAMPLE_BAND(4); R4 *= R4;
            R5 = SAMPLE_BAND(5); R5 *= R5;
            R6 = SAMPLE_BAND(6); R6 *= R6;
            R7 = SAMPLE_BAND(7); R7 *= R7;
            R8 = SAMPLE_BAND(8); R8 *= R8;
            R9 = SAMPLE_BAND(9); R9 *= R9;
            #undef SAMPLE_BAND
        }

        vec3 reflectanceToRGB(
            vec4 R0, vec4 R1, vec4 R2, vec4 R3, vec4 R4,
            vec4 R5, vec4 R6, vec4 R7, vec4 R8, vec4 R9)
        {
            float X = dot(CMF_X_0,R0)+dot(CMF_X_1,R1)+dot(CMF_X_2,R2)+dot(CMF_X_3,R3)+dot(CMF_X_4,R4)
                     +dot(CMF_X_5,R5)+dot(CMF_X_6,R6)+dot(CMF_X_7,R7)+dot(CMF_X_8,R8)+dot(CMF_X_9,R9);
            float Y = dot(CMF_Y_0,R0)+dot(CMF_Y_1,R1)+dot(CMF_Y_2,R2)+dot(CMF_Y_3,R3)+dot(CMF_Y_4,R4)
                     +dot(CMF_Y_5,R5)+dot(CMF_Y_6,R6)+dot(CMF_Y_7,R7)+dot(CMF_Y_8,R8)+dot(CMF_Y_9,R9);
            float Z = dot(CMF_Z_0,R0)+dot(CMF_Z_1,R1)+dot(CMF_Z_2,R2)+dot(CMF_Z_3,R3)+dot(CMF_Z_4,R4)
                     +dot(CMF_Z_5,R5)+dot(CMF_Z_6,R6)+dot(CMF_Z_7,R7)+dot(CMF_Z_8,R8)+dot(CMF_Z_9,R9);
            vec3 lin = XYZ_TO_RGB * vec3(X, Y, Z);
            return vec3(compand(lin.r), compand(lin.g), compand(lin.b));
        }

        vec4 km_band(vec4 r1, vec4 r2, float conc1, float conc2, float totalConc) {
            vec4 rc1 = clamp(r1, 0.01, 1.0);
            vec4 rc2 = clamp(r2, 0.01, 1.0);
            vec4 ks1 = (1.0 - rc1) * (1.0 - rc1) / (2.0 * rc1);
            vec4 ks2 = (1.0 - rc2) * (1.0 - rc2) / (2.0 * rc2);
            vec4 km = (ks1 * conc1 + ks2 * conc2) / totalConc;
            return 1.0 + km - sqrt(max(vec4(0.0), km * km + 2.0 * km));
        }

        // 反射率→XYZ 中的 Y（亮度），用于 km_mix 的浓度加权
        float reflectanceToLuminance(
            vec4 R0, vec4 R1, vec4 R2, vec4 R3, vec4 R4,
            vec4 R5, vec4 R6, vec4 R7, vec4 R8, vec4 R9)
        {
            return dot(CMF_Y_0,R0)+dot(CMF_Y_1,R1)+dot(CMF_Y_2,R2)+dot(CMF_Y_3,R3)+dot(CMF_Y_4,R4)
                  +dot(CMF_Y_5,R5)+dot(CMF_Y_6,R6)+dot(CMF_Y_7,R7)+dot(CMF_Y_8,R8)+dot(CMF_Y_9,R9);
        }

        vec3 km_mix(vec3 c1, vec3 c2, float t) {
            vec4 A0,A1,A2,A3,A4,A5,A6,A7,A8,A9;
            vec4 B0,B1,B2,B3,B4,B5,B6,B7,B8,B9;
            sampleLUT(c1, A0,A1,A2,A3,A4,A5,A6,A7,A8,A9);
            sampleLUT(c2, B0,B1,B2,B3,B4,B5,B6,B7,B8,B9);

            // 浓度公式对齐 km-paint 的 spectral_mix：
            //   conc1 = (1-t)² × luminance1
            //   conc2 = t²     × luminance2
            // 其中 t² 让浓度按 KS 模型走（亮色覆盖暗色更需要"叠浓"），
            // luminance 加权让浓度按色素散射效率（≈感知亮度）算，
            // 而不是简单按 t 线性走。这是 KM 颜料模型物理正确的浓度形式，
            // 也是 km-paint 那边水彩"颜料相遇互动"感觉的关键。
            float lum1 = reflectanceToLuminance(A0,A1,A2,A3,A4,A5,A6,A7,A8,A9);
            float lum2 = reflectanceToLuminance(B0,B1,B2,B3,B4,B5,B6,B7,B8,B9);
            float conc1 = (1.0 - t) * (1.0 - t) * lum1;
            float conc2 = t * t * lum2;
            float totalConc = max(conc1 + conc2, 1e-6);

            vec3 result = reflectanceToRGB(
                km_band(A0,B0,conc1,conc2,totalConc),
                km_band(A1,B1,conc1,conc2,totalConc),
                km_band(A2,B2,conc1,conc2,totalConc),
                km_band(A3,B3,conc1,conc2,totalConc),
                km_band(A4,B4,conc1,conc2,totalConc),
                km_band(A5,B5,conc1,conc2,totalConc),
                km_band(A6,B6,conc1,conc2,totalConc),
                km_band(A7,B7,conc1,conc2,totalConc),
                km_band(A8,B8,conc1,conc2,totalConc),
                km_band(A9,B9,conc1,conc2,totalConc)
            );

            return clamp(result, 0.0, 1.0);
        }

        void main() {
            // 喷溅笔刷在 GPU 旋转纹理，模拟搅动感；角度为 0 时跳过（其他笔刷不旋转）
            vec2 brushUV = v_texCoord;
            if (u_smudgeAngle != 0.0) {
                vec2 centered = brushUV - 0.5;
                float s = sin(u_smudgeAngle);
                float c = cos(u_smudgeAngle);
                brushUV = vec2(c * centered.x - s * centered.y,
                               s * centered.x + c * centered.y) + 0.5;
            }
            vec4 brushSample = texture(u_brushTexture, brushUV);
            float brushAlpha = u_useFalloff < 0.5
                ? step(0.5, brushSample.a)
                : brushSample.a;

            if (brushAlpha < 0.01 && !u_kmFlow) discard;

            vec2 canvasUV = v_canvasCoord / u_resolution;
            canvasUV.y = 1.0 - canvasUV.y;
            vec4 canvasColor = kmView(canvasUV);
            vec4 kmLayer = texture(u_canvasTexture, canvasUV);

            float distToCenter = length(v_canvasCoord - u_currentPosition);
            float radialFalloff = (u_useFalloff > 0.5 && u_useFalloff < 1.5)
                ? 1.0 - smoothstep(0.0, u_brushRadius, distToCenter)
                : 1.0;

            float aBrush = radialFalloff * brushAlpha;
            if (u_kmSmear) {
                // Smudge drags paint: each dab takes the paint one step behind it and
                // mixes it into what lies under the brush. Paint and coverage travel
                // together, so dragging out of a stroke carries the stroke along and
                // dragging bare paper in thins it.
                vec2 pull = u_kmSmearStep;
                float flow = 1.0;
                vec4 here = kmView(canvasUV);
                if (u_kmFlow) {
                    // Wet flow, run over the whole canvas each frame while the paper
                    // dries: paint moves a little where the paper is wet, more the
                    // wetter it is, unevenly as paper fibres take water. Each pixel
                    // pulls from its own direction, and only from paper that is wet too.
                    float wetHere = texture(u_wetHeatmap, canvasUV).r;
                    if (wetHere < 0.02) discard;
                    // The frame sets the direction; a pixel only leans off it a little and
                    // the fibre varies smoothly, so the grain stays fine, not speckled.
                    // The grain belongs to paint soaking into paper: inside full-bodied
                    // paint the pixels flow together, or the mix shimmers as it settles.
                    float grain = 1.0 - smoothstep(0.5, 0.95, here.a);
                    float turn = (kmHash(floor(v_canvasCoord)) - 0.5) * 1.6 * grain;
                    float fibre = mix(0.5, kmNoise(v_canvasCoord / 5.0), grain);
                    float c = cos(turn), s = sin(turn);
                    pull = vec2(c * pull.x - s * pull.y, s * pull.x + c * pull.y) * mix(0.7, 1.3, fibre);
                    vec2 wetUV = (v_canvasCoord - pull) / u_resolution;
                    wetUV.y = 1.0 - wetUV.y;
                    float wetThere = texture(u_wetHeatmap, clamp(wetUV, 0.0, 1.0)).r;
                    flow = smoothstep(0.02, 0.2, wetHere) * step(0.02, wetThere) * mix(0.7, 1.3, fibre);
                }
                vec2 sourceUV = (v_canvasCoord - pull) / u_resolution;
                sourceUV.y = 1.0 - sourceUV.y;
                bool inside = sourceUV == clamp(sourceUV, 0.0, 1.0);
                vec4 carried = inside ? kmView(sourceUV) : here;
                // Paint pushed into thinner paint or bare paper spreads thin as it goes,
                // so a push fades out instead of running on. Within paint as thick as
                // itself nothing is lost, and paper dragged in thins as before.
                // Wet paint thins by the hop instead: paint arrives at a share of what
                // its neighbour holds, so it settles into a halo that pales outwards
                // however long the paper stays wet.
                if (carried.a > here.a) carried.a = u_kmSmearWet
                    ? max(here.a, carried.a * u_kmSmearKeep)
                    : here.a + (carried.a - here.a) * u_kmSmearKeep;
                vec4 layer = texture(u_canvasTexture, canvasUV);
                vec4 layerSource = inside ? texture(u_canvasTexture, sourceUV) : layer;
                // A clean brush pushes with its whole face, easing off only near the rim;
                // the tip texture decides where bristles touch.
                float face = 1.0 - smoothstep(0.6, 1.0, distToCenter / max(u_brushRadius, 0.0001));
                // A wet tip has no dry bristles to streak with.
                float touch = u_kmSmearWet ? 1.0 : brushAlpha;
                float k = clamp((u_kmFlow ? flow : touch * face) * u_kmSmearRate, 0.0, 1.0);
                // Water carries a little paint out of thick paint into wet paper, but
                // thick paint is a store: the thinner paint or paper beside it barely
                // washes it out. That holds for how much paint there is only: colours
                // below still mix both ways by the amounts present, or a hard one-way
                // edge forms wherever two colours differ slightly in body.
                float thin = u_kmSmearWet && carried.a < here.a ? k * 0.12 : k;
                float alpha = mix(here.a, carried.a, thin);
                float layerAlpha = mix(layer.a, layerSource.a, layerSource.a < layer.a ? thin : k);
                if (alpha <= 0.0 && layer.a <= 0.0) discard;
                // Each paint mixes in proportion to how much of it there is.
                float incoming = k * carried.a;
                float share = incoming / max(incoming + (1.0 - k) * here.a, 0.0001);
                // KM through the LUT does not return a colour mixed with itself exactly;
                // a drag runs a hundred dabs over the same pixels, so near-equal colours
                // mix plainly and only distinct ones go through KM.
                vec3 rgb = mix(here.rgb, carried.rgb, share);
                float distinct = smoothstep(0.02, 0.08, distance(here.rgb, carried.rgb));
                if (distinct > 0.0 && share > 0.0001 && share < 0.9999)
                    rgb = mix(rgb, km_mix(here.rgb, carried.rgb, share), distinct);
                if (u_kmView) {
                    // Paint dragged off the layers below lands on this layer: it takes
                    // the coverage that, over below, gives the coverage shown, so the
                    // dragged paint keeps its own colour rather than a thinner, darker one.
                    float opacity = max(u_kmOpacity, 0.0001);
                    vec4 below = texture(u_kmBelow, canvasUV);
                    float needed = clamp((alpha - below.a) / max(1.0 - below.a, 0.0001), 0.0, 1.0);
                    vec4 baked = kmBake(below, rgb, alpha, max(layerAlpha * opacity, needed));
                    outColor = vec4(baked.rgb, min(baked.a / opacity, 1.0));
                } else outColor = vec4(rgb, alpha);
                return;
            }

            // 涂抹模式：从画布采样混色，替代 JS 传入的固定颜色
            
            vec4 pigment = u_isSmudge > 0.5
                ? sampleSmudgeColor(v_canvasCoord, u_smudgeSampleRadius, u_smudgeAngle)
                : vec4(u_brushColor.rgb, 1.0);
            vec3 activeColor = pigment.rgb;

            // 涂抹模式下：热度图重映射混合强度，冷区=1%，热区=用户设定值
            float effectiveMixStrength = u_baseMixStrength;
            if (u_isSmudge > 0.5) {
                vec2 heatUV = v_canvasCoord / u_resolution;
                heatUV.y = 1.0 - heatUV.y;
                float heat = texture(u_smudgeHeatmap, heatUV).r;
                // 水彩 smudge pass：冷区涂抹强、热区涂抹弱（颜料已湿润，不需要推）
                // 普通涂抹工具：热区强、冷区弱
                if (u_isWatercolor > 0.5) {
                    effectiveMixStrength = mix(u_baseMixStrength, 0.01, heat);
                } else {
                    effectiveMixStrength = mix(0.01, u_baseMixStrength, heat);
                }
            }

            // 水彩笔：读取湿纸热度，派生三个蒙版
            vec2 wetUV = v_canvasCoord / u_resolution;
            wetUV.y = 1.0 - wetUV.y;
            float wetness = (u_isWatercolor > 0.5) ? texture(u_wetHeatmap, wetUV).r : 0.0;

            // 同向绘制时限制湿度上限为0.25，避免浓度过高
            const float maxWetnessLimit = 0.25;
            wetness = min(wetness, maxWetnessLimit);

            // 三个蒙版：冷区 / 交界沉积 / 热区
            float maskCold    = 1.0 - smoothstep(0.0, 0.4, wetness);

            float depositThresh = 0.5;
            float depositRaw = (u_isWatercolor > 0.5) ? texture(u_depositHeatmap, wetUV).r : 0.0;
            float maskDeposit = smoothstep(depositThresh, depositThresh + depositWidth, depositRaw);

            // 使用depositRaw来计算热区蒙版，但限制最大值，避免同一笔内过度累积
            float rawHotness = smoothstep(0.8, 1.0, depositRaw);
            float maskHot = min(rawHotness, maxHotWeight);

            if (u_isWatercolor > 0.5) {
                // 热区晕染：采样位置向外偏移，颜色往外渗
                // 已移除 bleedSample 热区晕染（笔触侧向推色），由 _applyWetBleed 每帧扩散 pass 代劳
            }

            vec3 finalColor;
            if (u_isWatercolor > 0.5) {
                // 浓度对齐 km-paint：km-paint 的 u_paintDensity = 0.77 × d^1.5
                // mixbox 这边 u_baseMixStrength 已在 JS 侧套过 0.85 × s^1.5（mixSliderToStrength），
                // 数学等价：wcStrength = (0.77/0.85) × u_baseMixStrength ≈ 0.906 × baseMix
                // FLOOR 对应 km-paint 的 0.77 × 0.3^1.5 ≈ 0.126（低浓度兜底，避免量化偏色）
                float wcStrength = max(0.906 * u_baseMixStrength, 0.77 * pow(0.3, 1.5));

                // ── 冷区：稀释混色（水彩不做 smudge 推色）──
                // 对齐 km-paint：不再乘 u_wetColdMix（原是白底多笔累积速率系数）。
                // 浓度因子直接传给 km_mix，不再平方。理由：
                //   km-paint 用 spectral_mix（KS 反射率混合，覆盖力比 km_mix 强）。
                //   早期为对齐低浓度（factor=0.127）下 km_mix 覆盖力过强而平方一次，
                //   但高浓度（factor=0.77）下反而是 spectral_mix 更强，再平方让 km_mix
                //   的覆盖力萎缩到 0.77²≈0.59，100% 滑条覆盖力不足。
                //   不平方时 100% 滑条 factor=0.77，与 km-paint 的 mixStrength 同值，
                //   视觉覆盖力差距来自 km_mix vs spectral_mix 的固有差异（mixbox 这边
                //   为保持 km 模式的"几何平均"语义，接受这点差距）。
                float coldPaint = maskCold * wcStrength;
                float coldT = aBrush * coldPaint;
                vec3 coldOut = km_mix(canvasColor.rgb, activeColor, coldT);

                // ── 热区：稀释晕染 ──
                float hotPaint = maskHot * wcStrength * u_wetBleedMix;
                float hotT = aBrush * hotPaint;
                vec3 hotOut = km_mix(canvasColor.rgb, activeColor, hotT);

                // ── 两路叠加（沉积区在松开时单独处理）──
                float totalMask = clamp(maskCold + maskHot, 0.0, 1.0);
                vec3 blended = (coldOut * maskCold + hotOut * maskHot)
                               / max(maskCold + maskHot, 0.001);
                finalColor = mix(canvasColor.rgb, blended, totalMask * aBrush);
            } else if (u_disableSmear > 0.5) {
                finalColor = km_mix(canvasColor.rgb, activeColor, aBrush * effectiveMixStrength);
            } else {
                float density = effectiveMixStrength * effectiveMixStrength;

                float smearReach = clamp(u_smearLen, 1.0, u_brushRadius) * 0.8;
                vec2 smearUV = (v_canvasCoord - u_smearDir * smearReach) / u_resolution;
                smearUV.y = 1.0 - smearUV.y;
                smearUV = clamp(smearUV, 0.0, 1.0);
                vec4 smearSample = kmView(smearUV);

                vec3 safeCanvasRGB = (canvasColor.a > 0.1) ? canvasColor.rgb : activeColor;
                vec3 safeSmearRGB  = (smearSample.a > 0.1) ? smearSample.rgb : safeCanvasRGB;

                vec3 smearTarget;
                if (u_smudgeMix > 0.0) {
                    smearTarget = km_mix(safeCanvasRGB, safeSmearRGB, aBrush * u_smudgeMix);
                } else {
                    smearTarget = km_mix(safeCanvasRGB, safeSmearRGB, aBrush * 0.6);
                }

                if (density > 0.98) {
                    finalColor = km_mix(canvasColor.rgb, activeColor, aBrush * effectiveMixStrength);
                } else if (density < 0.01) {
                    finalColor = smearTarget;
                } else {
                    vec3 paintResult = km_mix(canvasColor.rgb, activeColor, aBrush * effectiveMixStrength);
                    finalColor = km_mix(smearTarget, paintResult, density);
                }
            }

            
            float strength = u_isWatercolor > 0.5
                ? max(0.906 * effectiveMixStrength, 0.77 * pow(0.3, 1.5))
                : effectiveMixStrength;
            float coverage = clamp(aBrush * pigment.a * strength, 0.0, 1.0);
            if (coverage <= 0.0) discard;
            float alpha = coverage + canvasColor.a * (1.0 - coverage);
            // The existing same-layer KM result applies where pigment already
            // exists. Newly covered area contributes the source pigment alone.
            vec3 rgb = clamp(mix(activeColor, finalColor, canvasColor.a / alpha), 0.0, 1.0);
            float layerAlpha = coverage + kmLayer.a * (1.0 - coverage);
            if (u_kmView) {
                // canvasColor and rgb are what the layers show: store the colour that,
                // laid plainly over the layers below, shows rgb.
                float opacity = max(u_kmOpacity, 0.0001);
                vec4 baked = kmBake(texture(u_kmBelow, canvasUV), rgb, alpha, layerAlpha * opacity);
                outColor = vec4(baked.rgb, min(baked.a / opacity, 1.0));
            } else outColor = vec4(rgb, layerAlpha);
        }
        `;
    }

    // ─── LUT ─────────────────────────────────────

    _getExtraUniformNames() {
        return ['u_lut'];
    }

    // ─── 直通 RGBA 画布 ───────────────────────────

    setupTextures() {
        super.setupTextures();
        const gl = this.gl;
        // 直通 RGBA 必须按整像素取样：线性插值会在透明边缘把看不见的 RGB 混进涂抹和扩散的采样里。
        for (const texture of [this.textures.canvas, this.textures.temp]) {
            gl.bindTexture(gl.TEXTURE_2D, texture);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        }
        gl.bindTexture(gl.TEXTURE_2D, null);
    }

    /**
     * 画笔 pass 前把涂抹相关的开关传给着色器（u_kmSmear 分支，见 _buildFragmentShader）。
     * this._kmSmear 由 smudgeAlongPath / 湿流动在调用前设置，平时为 null。
     * u_kmView（画笔读下方图层的合成视图）由图层功能使用，单画布时关闭。
     */
    drawBrush(...args) {
        const gl = this.gl;
        if (this._kmUniformProgram !== this.program) {
            const at = name => gl.getUniformLocation(this.program, name);
            this._kmLoc = { view: at('u_kmView'), below: at('u_kmBelow'), opacity: at('u_kmOpacity'),
                smear: at('u_kmSmear'), smearStep: at('u_kmSmearStep'), smearRate: at('u_kmSmearRate'),
                smearKeep: at('u_kmSmearKeep'), smearWet: at('u_kmSmearWet'), flow: at('u_kmFlow') };
            if (!this._kmLoc.view || !this._kmLoc.smear || !this._kmLoc.smearKeep || !this._kmLoc.smearWet)
                throw new Error('KM brush shader lacks the smear / layer-view uniforms');
            this._kmUniformProgram = this.program;
        }
        const loc = this._kmLoc;
        gl.useProgram(this.program);
        const view = this._brushView ? this._brushView() : null;
        gl.uniform1i(loc.view, view ? 1 : 0);
        const smear = this._kmSmear;
        gl.uniform1i(loc.smear, smear ? 1 : 0);
        gl.uniform1i(loc.flow, smear?.flow ? 1 : 0);
        if (smear) {
            gl.uniform2f(loc.smearStep, smear.x, smear.y);
            gl.uniform1f(loc.smearRate, smear.rate);
            gl.uniform1f(loc.smearKeep, smear.keep);
            gl.uniform1i(loc.smearWet, smear.wet ? 1 : 0);
        }
        if (!view) return super.drawBrush(...args);
        // 图层：下方可见图层的合成结果绑到一个空闲纹理槽，画笔把它们与本层当同一张画布
        const unit = KMWebGLPainter.VIEW_UNIT;
        gl.uniform1i(loc.below, unit);
        gl.uniform1f(loc.opacity, view.opacity);
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, view.texture);
        // drawBrush 会把自己的拷贝目标绑在当前激活的纹理槽上
        gl.activeTexture(gl.TEXTURE0);
        try {
            return super.drawBrush(...args);
        } finally {
            const active = gl.getParameter(gl.ACTIVE_TEXTURE);
            gl.activeTexture(gl.TEXTURE0 + unit);
            gl.bindTexture(gl.TEXTURE_2D, null);
            gl.activeTexture(active);
            gl.useProgram(this.program);
            gl.uniform1i(loc.view, 0);
        }
    }

    // ─── 涂抹工具 ─────────────────────────────────

    /**
     * 涂抹：沿路径每隔几个像素落一点，每点把身后一步的颜料按比例 rate 带进笔下的颜料里
     * （着色器 u_kmSmear 分支）。笔刷经过时一个像素会被 footprint/step 个点扫到，所以一遍
     * 大约把颜料往前推 footprint × rate，路上遇到的颜色一起混：rate 就是一遍推多远（占笔刷的比例），
     * 与点距无关。推到更薄的颜料或白纸上时颜料也在约 spread 的距离里变薄，所以每次推都会渐渐消失。
     * 力度 0..100 同时拉长两者。
     * 笔尖随拖动方向转，所以有纹理的笔尖每根刷毛走在自己的线上、留下丝痕；圆笔尖抹得均匀。
     * 湿的（水彩）笔尖既不留丝痕也不推：每点从不同方向（按黄金角转）拉一小段，
     * 一遍下来笔下的颜色向四周柔和地渗开、相遇处混合，像湿颜料那样；同时把纸打湿（见 _wetPaper）。
     */
    smudgeAlongPath(x1, y1, x2, y2, size, strength, brushCanvas, wet = false) {
        const dx = x2 - x1, dy = y2 - y1;
        const distance = Math.hypot(dx, dy);
        if (!distance) return null;
        const footprint = size * 2;
        const spacing = Math.max(1, footprint * (wet ? 0.02 : 0.04));
        const steps = Math.ceil(distance / spacing);
        const step = { x: dx / steps, y: dy / steps };
        const travel = Math.hypot(step.x, step.y);
        const amount = Math.min(Math.max(strength, 0), 100) / 100;
        const rate = 0.15 + 0.65 * amount;
        const spread = footprint * (0.2 + 0.6 * amount) * (wet ? 1.5 : 1);
        const keep = Math.exp(-travel / spread);
        const angle = Math.atan2(dy, dx);
        // 原地打转不前进，所以与推不同，每点要按它代表的距离计数，步长多细结果都一样
        const run = footprint * 0.07;
        const wetRate = 1 - Math.pow(1 - rate, travel / (footprint * 0.04));
        let rect = null;
        try {
            for (let index = 1; index <= steps; index++) {
                if (wet) {
                    const turn = (this._kmSmearTurn = (this._kmSmearTurn || 0) + 1) * 2.399963;
                    this._kmSmear = { x: Math.cos(turn) * run, y: Math.sin(turn) * run, rate: wetRate, keep: 0.93, wet };
                } else this._kmSmear = { ...step, rate, keep, wet };
                const x = x1 + step.x * index, y = y1 + step.y * index;
                const dirty = this.drawBrush(x, y, footprint,
                    { r: 0, g: 0, b: 0 }, brushCanvas, true, { x: 0, y: 0 }, 0, false, 1.0, false, 0, 0, angle);
                if (dirty) rect = rect ? KMWebGLPainter._unionRect(rect, dirty) : dirty;
                // 水会渗出笔尖之外，所以湿区比笔刷宽
                if (wet) this._wetPaper(x, y, footprint * 1.6, brushCanvas);
            }
        } finally {
            this._kmSmear = null;
        }
        return rect;
    }

    /**
     * 湿涂抹像水彩笔那样打湿纸面，之后几帧里已有的颜料顺着湿处渗开（画家自己的湿纸 pass）。
     * 它不加颜色：_wetIsDrawing 保持关闭（这个开关管着上笔刷颜色的 pass），抬笔时也不做颜色沉积。
     */
    _wetPaper(x, y, size, brushCanvas) {
        if (this._kmSmudgeStart) {
            this._kmSmudgeStart = false;
            this.clearWetHeatmap();
            this.clearDepositHeatmap();
            this._wetHeatFrames = 0;
            this._wetHeatCap = undefined;
            this._wetPaperActive = true;
            this._wetIsDrawing = false;
            // 渗开 pass 只在设了湿颜色时运行，它并不读这个颜色
            this._wetColor = this._wetColor || { r: 0, g: 0, b: 0 };
            this._kmWetSmudge = true;
            this.startHeatmapFadeOut();
        }
        if (this._wetHeatCap === undefined) this._wetHeatCap = this._wetHeatCapBase ?? WET_HEAT_CAP_STEP;
        this.updateWetHeatmap(x, y, size, brushCanvas, true);
    }

    /**
     * 画家每帧的渗开 pass 只是把水彩笔的散点抹匀；真正让水彩笔颜色扩散的，是它不断往湿区里上的颜色。
     * 涂抹不上颜色，所以在它的水变干之前改由已有颜料流动：每帧对全画布跑一遍画笔着色器的涂抹分支
     * （u_kmFlow），湿图说哪里湿就在哪里移动并按 KM 混合颜料。湿图本身、它的扩散和变干仍归画家。
     */
    _applyWetBleed() {
        if (!this._kmWetSmudge) return super._applyWetBleed();
        if (!this.lastBrushCanvas) return;
        const turn = (this._kmSmearTurn = (this._kmSmearTurn || 0) + 1) * 2.399963;
        const reach = 6 * (this._wetSizeScale ?? 1);
        const { width, height } = this.canvas;
        this._kmSmear = { x: Math.cos(turn) * reach, y: Math.sin(turn) * reach, rate: 0.6, keep: 0.9, wet: true, flow: true };
        try {
            this.drawBrush(width / 2, height / 2, 2 * Math.max(width, height), { r: 0, g: 0, b: 0 }, this.lastBrushCanvas, true);
        } finally {
            this._kmSmear = null;
        }
    }

    captureSmudgeSnapshot() {
        this._kmSmudgeStart = true;
        return super.captureSmudgeSnapshot();
    }

    /**
     * 水彩笔落笔时清湿图，但沉积图留给它自己抬笔时的 pass；湿涂抹没有那个 pass，
     * 所以它留下的沉积图在下一笔开始前在这里清掉。
     */
    clearWetHeatmap() {
        super.clearWetHeatmap();
        if (this._kmWetSmudge) {
            this._kmWetSmudge = false;
            this.clearDepositHeatmap();
        }
    }

    async _loadLUT() {
        const LUT_URL = 'assets/km-lut.png';

        // LUT 纹理模块级单例：一旦上传过整个会话复用，切引擎不重建
        if (KMWebGLPainter._lutTexture) {
            this.textures.lut = KMWebGLPainter._lutTexture;
            if (!this._externalTextures) this._externalTextures = new Set();
            this._externalTextures.add(this.textures.lut);
            return;
        }

        let decoded = KMWebGLPainter._decodedLUTCache;
        if (!decoded) {
            try {
                const u8 = await this._fetchBinary(LUT_URL);
                decoded = this._decodePNG(u8);
            } catch (err) {
                console.warn('⚠️ KM LUT 首次加载失败，尝试绕过缓存重新拉取:', err);
                const u8 = await this._fetchBinary(LUT_URL, { cache: 'reload' });
                decoded = this._decodePNG(u8);
            }
            KMWebGLPainter._decodedLUTCache = decoded;
        }
        this._uploadLUTPixels(decoded.width, decoded.height, decoded.pixels);
        KMWebGLPainter._lutTexture = this.textures.lut;
        if (!this._externalTextures) this._externalTextures = new Set();
        this._externalTextures.add(this.textures.lut);
        console.log('✅ KM LUT 加载完成（assets/km-lut.png）');
    }

    async _fetchBinary(url, init) {
        const resp = await fetch(url, init);
        if (!resp.ok) throw new Error(`fetch ${url} 失败: HTTP ${resp.status}`);
        const buf = await resp.arrayBuffer();
        return new Uint8Array(buf);
    }

    _uploadLUTPixels(width, height, pixels) {
        // PNG 尺寸 1024×320，row-major。内存布局与 32×32×320 的 3D 纹理
        // (x=r, y=g, z=band*32+b) 完全一致（详见 sampleLUT 注释），直接当 3D 数据上传。
        const gl = this.gl;
        const tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_3D, tex);
        gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA, 32, 32, 320, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
        gl.bindTexture(gl.TEXTURE_3D, null);
        // 释放旧纹理，避免重试时泄漏
        if (this.textures.lut) gl.deleteTexture(this.textures.lut);
        this.textures.lut = tex;
    }

    _bindLUT() {
        const gl = this.gl;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.textures.canvas);
        gl.uniform1i(this.locations.u_canvasTexture, 0);

        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.currentBrushTexture);
        gl.uniform1i(this.locations.u_brushTexture, 1);

        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_3D, this.textures.lut);
        gl.uniform1i(this.locations.u_lut, 2);
    }

    // ─── PNG 解码器（绕开浏览器颜色管理）────────────

    _decodePNG(u8) {
        const u32 = (b, o) => ((b[o]<<24)|(b[o+1]<<16)|(b[o+2]<<8)|b[o+3])>>>0;

        let width = 0, height = 0;
        const idatChunks = [];
        let pos = 8;
        while (pos < u8.length) {
            const len  = u32(u8, pos);
            const type = String.fromCharCode(u8[pos+4],u8[pos+5],u8[pos+6],u8[pos+7]);
            const data = u8.subarray(pos+8, pos+8+len);
            if      (type === 'IHDR') { width = u32(data, 0); height = u32(data, 4); }
            else if (type === 'IDAT') { idatChunks.push(data); }
            else if (type === 'IEND') { break; }
            pos += 12 + len;
        }

        let totalLen = idatChunks.reduce((s, c) => s + c.length, 0);
        const zlibData = new Uint8Array(totalLen);
        let off = 0;
        for (const c of idatChunks) { zlibData.set(c, off); off += c.length; }

        const raw = this._inflate(zlibData, width, height);

        const rowBytes = width * 4;
        const pixels = new Uint8Array(width * height * 4);
        for (let y = 0; y < height; y++) {
            const filterType = raw[y * (rowBytes + 1)];
            const src = y * (rowBytes + 1) + 1;
            const dst = y * rowBytes;
            const prev = y > 0 ? pixels.subarray((y-1)*rowBytes, y*rowBytes) : null;
            for (let x = 0; x < rowBytes; x++) {
                const a = x >= 4 ? pixels[dst + x - 4] : 0;
                const b = prev ? prev[x] : 0;
                const c = (prev && x >= 4) ? prev[x - 4] : 0;
                let val = raw[src + x];
                if      (filterType === 1) val = (val + a) & 0xff;
                else if (filterType === 2) val = (val + b) & 0xff;
                else if (filterType === 3) val = (val + ((a + b) >> 1)) & 0xff;
                else if (filterType === 4) {
                    const p = a + b - c;
                    const pa = Math.abs(p-a), pb = Math.abs(p-b), pc = Math.abs(p-c);
                    val = (val + (pa<=pb && pa<=pc ? a : pb<=pc ? b : c)) & 0xff;
                }
                pixels[dst + x] = val;
            }
        }
        return { width, height, pixels };
    }

    _inflate(zlib, width, height) {
        const deflate = zlib.subarray(2, zlib.length - 4);
        const rowBytes = width * 4;
        const out = new Uint8Array(height * (rowBytes + 1));
        let inPos = 0, outPos = 0;

        let bitBuf = 0, bitLen = 0;
        const readBits = (n) => {
            while (bitLen < n) { bitBuf |= deflate[inPos++] << bitLen; bitLen += 8; }
            const val = bitBuf & ((1<<n)-1); bitBuf >>= n; bitLen -= n; return val;
        };

        const fixedLitLen = new Array(288);
        for (let i=0;i<144;i++) fixedLitLen[i]=8;
        for (let i=144;i<256;i++) fixedLitLen[i]=9;
        for (let i=256;i<280;i++) fixedLitLen[i]=7;
        for (let i=280;i<288;i++) fixedLitLen[i]=8;
        const fixedDist = new Array(32).fill(5);

        const buildTree2 = (lens) => {
            const maxLen = lens.reduce((a,b)=>Math.max(a,b),0);
            if (maxLen === 0) return { symTable: new Int32Array(0), lenTable: new Int32Array(0), maxLen: 0 };
            const counts = new Int32Array(maxLen+1);
            for (const l of lens) if (l) counts[l]++;
            const nextCode = new Int32Array(maxLen+1);
            for (let i = 1; i < maxLen; i++) nextCode[i+1] = (nextCode[i]+counts[i])<<1;
            const size = 1<<maxLen;
            const symTable = new Int32Array(size).fill(-1);
            const lenTable = new Int32Array(size);
            for (let s = 0; s < lens.length; s++) {
                const l = lens[s]; if (!l) continue;
                let code = nextCode[l]++;
                let rev = 0;
                for (let i = 0; i < l; i++) { rev=(rev<<1)|(code&1); code>>=1; }
                for (let i = rev; i < size; i += (1<<l)) { symTable[i]=s; lenTable[i]=l; }
            }
            return { symTable, lenTable, maxLen };
        };

        const peekRead = (tree) => {
            while (bitLen < tree.maxLen) {
                if (inPos < deflate.length) { bitBuf |= deflate[inPos++] << bitLen; bitLen += 8; }
                else break;
            }
            const idx = bitBuf & ((1<<tree.maxLen)-1);
            const sym = tree.symTable[idx];
            const l   = tree.lenTable[idx];
            bitBuf >>= l; bitLen -= l;
            return sym;
        };

        const lenExtra  = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
        const lenBase   = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
        const distExtra = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
        const distBase  = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];

        const inflate_block = (litTree, distTree) => {
            while (true) {
                const sym = peekRead(litTree);
                if (sym < 256) {
                    out[outPos++] = sym;
                } else if (sym === 256) {
                    break;
                } else {
                    const li = sym - 257;
                    const length = lenBase[li] + readBits(lenExtra[li]);
                    const di = peekRead(distTree);
                    const dist = distBase[di] + readBits(distExtra[di]);
                    let copyPos = outPos - dist;
                    for (let i = 0; i < length; i++) out[outPos++] = out[copyPos++];
                }
            }
        };

        while (true) {
            const bfinal = readBits(1);
            const btype  = readBits(2);
            if (btype === 0) {
                bitBuf = 0; bitLen = 0;
                const len = deflate[inPos] | (deflate[inPos+1]<<8); inPos+=4;
                out.set(deflate.subarray(inPos, inPos+len), outPos);
                inPos += len; outPos += len;
            } else if (btype === 1) {
                inflate_block(buildTree2(fixedLitLen), buildTree2(fixedDist));
            } else if (btype === 2) {
                const hlit  = readBits(5) + 257;
                const hdist = readBits(5) + 1;
                const hclen = readBits(4) + 4;
                const clOrder = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
                const clLens = new Array(19).fill(0);
                for (let i = 0; i < hclen; i++) clLens[clOrder[i]] = readBits(3);
                const clTree = buildTree2(clLens);
                const allLens = [];
                while (allLens.length < hlit + hdist) {
                    const s = peekRead(clTree);
                    if (s < 16) { allLens.push(s); }
                    else if (s === 16) { const rep = readBits(2)+3; for(let i=0;i<rep;i++) allLens.push(allLens[allLens.length-1]); }
                    else if (s === 17) { const rep = readBits(3)+3; for(let i=0;i<rep;i++) allLens.push(0); }
                    else              { const rep = readBits(7)+11; for(let i=0;i<rep;i++) allLens.push(0); }
                }
                inflate_block(buildTree2(allLens.slice(0,hlit)), buildTree2(allLens.slice(hlit)));
            }
            if (bfinal) break;
        }
        return out;
    }
}

// 画笔读下方合成视图时占用的纹理槽（避开画笔 pass 自己用的 0..8）
KMWebGLPainter.VIEW_UNIT = 9;
KMWebGLPainter._unionRect = (a, b) => {
    const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
    return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
};

window.KMWebGLPainter = KMWebGLPainter;
console.log('KMWebGLPainter 加载成功');
