/**
 * MixboxWebGLPainter — Mixbox 物理混色引擎
 * 继承 BaseWebGLPainter，只包含 Mixbox 专有部分：
 *  - 含 mixbox_lerp 的片段着色器
 *  - mixbox LUT 纹理加载
 *  - LUT 绑定到纹理槽 0
 */
class MixboxWebGLPainter extends BaseWebGLPainter {

    async init() {
        await super.init();
        console.log('✅ MixboxWebGLPainter 初始化完成');
    }

    // ─── 片段着色器 ───────────────────────────────

    _buildFragmentShader() {
        return `#version 300 es
        precision highp float;

        in vec2 v_texCoord;
        in vec2 v_canvasCoord;
        out vec4 outColor;

        uniform sampler2D u_canvasTexture;
        uniform sampler2D u_brushTexture;
        uniform sampler2D mixbox_lut;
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
        ${DRAG_GLSL}

        const float maxHotWeight = 0.25;
        const float depositWidth = 0.2;

        ${mixbox.glsl()}

        // This canvas is opaque, paper included. The smudge works on paint over paper, as
        // on the KM canvas: a colour splits into a pigment (rgb) and how much of the white
        // paper it covers (a). Bare paper is then no paint at all rather than white paint,
        // so paint dragged out over it thins like a glaze instead of turning milky.
        // A colour whose deepest channel reaches FULL_PAINT is paint covering the paper
        // whole, its pigment the colour itself: two such paints mix exactly as Mixbox mixes
        // them and nothing is lost however many dabs pass. Only paler colours are a glaze,
        // of a pigment that deep. Splitting every colour into its purest pigment instead
        // shifts the hue a little on each dab, and a drag runs a hundred.
        const float FULL_PAINT = 0.5;
        vec4 offPaper(vec3 colour) {
            vec3 dark = 1.0 - colour;
            float cover = min(max(max(dark.r, dark.g), dark.b) / FULL_PAINT, 1.0);
            return cover > 0.0001 ? vec4(1.0 - dark / cover, cover) : vec4(1.0, 1.0, 1.0, 0.0);
        }
        vec3 onPaper(vec4 paint) {
            return 1.0 - (1.0 - paint.rgb) * paint.a;
        }

        // 13点环形采样，从实时画布采样（搅动效果）
        // 颜色与白色的距离（0=纯白，1=最远离白色）
        float colorness(vec3 rgb) {
            return length(vec3(1.0) - rgb);
        }

        vec3 sampleSmudgeColor(vec2 center, float radius, float angle) {
            vec3 col = vec3(0.0);
            float totalW = 0.0;

            // 中心点，权重 0.4
            vec2 uv0 = center / u_resolution;
            uv0.y = 1.0 - uv0.y;
            vec3 s0 = texture(u_canvasTexture, uv0).rgb;
            float w0 = 0.4 * colorness(s0);
            col += s0 * w0; totalW += w0;

            // 内环 4点，半径 * 0.4，权重各 0.1
            float r1 = radius * 0.4;
            for (int i = 0; i < 4; i++) {
                float a = angle + float(i) * 1.5707963;
                vec2 offset = vec2(cos(a), -sin(a)) * r1;
                vec2 uv = (center + offset) / u_resolution;
                uv.y = 1.0 - uv.y;
                uv = clamp(uv, 0.0, 1.0);
                vec3 s = texture(u_canvasTexture, uv).rgb;
                float w = 0.1 * colorness(s);
                col += s * w; totalW += w;
            }

            // 外环 8点，半径 * 1.0，权重各 0.025
            for (int i = 0; i < 8; i++) {
                float a = angle + float(i) * 0.7853982;
                vec2 offset = vec2(cos(a), -sin(a)) * radius;
                vec2 uv = (center + offset) / u_resolution;
                uv.y = 1.0 - uv.y;
                uv = clamp(uv, 0.0, 1.0);
                vec3 s = texture(u_canvasTexture, uv).rgb;
                float w = 0.025 * colorness(s);
                col += s * w; totalW += w;
            }

            if (totalW < 0.001) return vec3(1.0); // 全是白色，返回白色
            return col / totalW;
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

            if (brushAlpha < 0.01 && !u_wetFlow) discard;

            vec2 canvasUV = v_canvasCoord / u_resolution;
            canvasUV.y = 1.0 - canvasUV.y;
            vec4 canvasColor = texture(u_canvasTexture, canvasUV);

            float distToCenter = length(v_canvasCoord - u_currentPosition);
            float radialFalloff = (u_useFalloff > 0.5 && u_useFalloff < 1.5)
                ? 1.0 - smoothstep(0.0, u_brushRadius, distToCenter)
                : 1.0;

            float aBrush = radialFalloff * brushAlpha;
            if (u_drag) {
                // Smudge drags paint as on the KM canvas: each dab takes the colour one
                // step behind it and mixes it into what lies under the brush, so dragging
                // out of a stroke carries the stroke along and dragging paper in thins it.
                vec2 pull = u_dragStep;
                float flow = 1.0;
                vec4 here = offPaper(canvasColor.rgb);
                if (u_wetFlow) {
                    pull = wetFlowPull(pull, here.a, flow);
                    if (flow <= 0.0) discard;
                }
                vec2 sourceUV = (v_canvasCoord - pull) / u_resolution;
                sourceUV.y = 1.0 - sourceUV.y;
                vec4 carried = sourceUV == clamp(sourceUV, 0.0, 1.0)
                    ? offPaper(texture(u_canvasTexture, sourceUV).rgb) : here;
                // Paint pushed into thinner paint or bare paper spreads thin as it goes,
                // so a push fades out instead of running on. Wet paint thins by the hop
                // instead, settling into a halo that pales outwards.
                if (carried.a > here.a) carried.a = u_dragWet
                    ? max(here.a, carried.a * u_dragKeep)
                    : here.a + (carried.a - here.a) * u_dragKeep;
                // A clean brush pushes with its whole face, easing off only near the rim;
                // the tip texture decides where bristles touch. A wet tip has no dry
                // bristles to streak with.
                float face = 1.0 - smoothstep(0.6, 1.0, distToCenter / max(u_brushRadius, 0.0001));
                float touch = u_dragWet ? 1.0 : brushAlpha;
                float k = clamp((u_wetFlow ? flow : touch * face) * u_dragRate, 0.0, 1.0);
                // Water carries a little paint out of thick paint into wet paper, but the
                // thinner paint or paper beside thick paint barely washes it out.
                float thin = u_dragWet && carried.a < here.a ? k * 0.12 : k;
                float alpha = mix(here.a, carried.a, thin);
                // Each paint mixes in proportion to how much of it there is.
                float incoming = k * carried.a;
                float share = incoming / max(incoming + (1.0 - k) * here.a, 0.0001);
                // A drag runs a hundred dabs over the same pixels: near-equal colours mix
                // plainly so rounding in the pigment mix cannot creep, distinct ones mix as paint.
                vec3 pigment = mix(here.rgb, carried.rgb, share);
                float distinct = smoothstep(0.02, 0.08, distance(here.rgb, carried.rgb));
                if (distinct > 0.0 && share > 0.0001 && share < 0.9999)
                    pigment = mix(pigment, mixbox_lerp(here.rgb, carried.rgb, share), distinct);
                outColor = vec4(onPaper(vec4(pigment, alpha)), 1.0);
                return;
            }

            // 涂抹模式：从画布采样混色，替代 JS 传入的固定颜色
            vec3 activeColor = (u_isSmudge > 0.5)
                ? sampleSmudgeColor(v_canvasCoord, u_smudgeSampleRadius, u_smudgeAngle)
                : u_brushColor.rgb;

            // 涂抹模式下：热度图重映射混合强度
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
            // 使用maxHotWeight限制最大热区效果强度
            float maskHot = min(rawHotness, maxHotWeight);

            if (u_isWatercolor > 0.5) {
                // 热区晕染：采样位置向外偏移，颜色往外渗
                // 已移除 bleedSample 热区晕染（笔触侧向推色），由 _applyWetBleed 每帧扩散 pass 代劳

            }

            vec3 outRGB;
            if (u_isWatercolor > 0.5) {
                // ── 冷区：稀释混色（水彩不做 smudge 推色）──
                // mixbox_lerp 在 latent 空间是线性插值，中段 t=0.5 时覆盖力比 km_mix 强，
                // 表现为"和旧像素融合差、单笔覆盖"。对 t 做 pow(_, 1.3) 软化：满浓度 t=1 不变，
                // 中段被压低（0.5→0.41，0.7→0.62），多笔累积感更明显，更像水彩。
                float coldPaint = maskCold * u_baseMixStrength * u_wetColdMix;
                float coldT = pow(aBrush * coldPaint, 1.3);
                vec3 coldOut = mixbox_lerp(canvasColor.rgb, activeColor, coldT);

                // ── 热区：稀释晕染 ──
                float hotPaint = maskHot * u_baseMixStrength * u_wetBleedMix;
                float hotT = pow(aBrush * hotPaint, 1.3);
                vec3 hotOut = mixbox_lerp(canvasColor.rgb, activeColor, hotT);

                // ── 两路叠加（沉积区在松开时单独处理）──
                float totalMask = clamp(maskCold + maskHot, 0.0, 1.0);
                vec3 blended = (coldOut * maskCold + hotOut * maskHot)
                               / max(maskCold + maskHot, 0.001);
                outRGB = mix(canvasColor.rgb, blended, totalMask * aBrush);
            } else if (u_disableSmear > 0.5) {
                outRGB = mixbox_lerp(canvasColor.rgb, activeColor, aBrush * effectiveMixStrength);
            } else {
                float density = effectiveMixStrength * effectiveMixStrength;

                float smearReach = clamp(u_smearLen, 1.0, u_brushRadius) * 0.8;
                vec2 smearUV = (v_canvasCoord - u_smearDir * smearReach) / u_resolution;
                smearUV.y = 1.0 - smearUV.y;
                smearUV = clamp(smearUV, 0.0, 1.0);
                vec4 smearSample = texture(u_canvasTexture, smearUV);

                vec3 safeCanvasRGB = (canvasColor.a > 0.1) ? canvasColor.rgb : activeColor;
                vec3 safeSmearRGB  = (smearSample.a > 0.1) ? smearSample.rgb : safeCanvasRGB;

                // 涂抹模式（u_smudgeMix > 0）：把后方颜色与当前颜色做物理混色，
                // u_smudgeMix 控制后方颜色参与比例，保留当前位置颜色感
                vec3 smearTarget;
                if (u_smudgeMix > 0.0) {
                    smearTarget = mixbox_lerp(safeCanvasRGB, safeSmearRGB, aBrush * u_smudgeMix);
                } else {
                    smearTarget = mixbox_lerp(safeCanvasRGB, safeSmearRGB, aBrush * 0.6);
                }

                if (density > 0.98) {
                    outRGB = mixbox_lerp(canvasColor.rgb, activeColor, aBrush * effectiveMixStrength);
                } else if (density < 0.01) {
                    outRGB = smearTarget;
                } else {
                    vec3 paintResult = mixbox_lerp(canvasColor.rgb, activeColor, aBrush * effectiveMixStrength);
                    outRGB = mixbox_lerp(smearTarget, paintResult, density);
                }
            }

            outColor = vec4(outRGB, 1.0);
        }
        `;
    }

    // ─── LUT ─────────────────────────────────────

    _getExtraUniformNames() {
        return ['mixbox_lut'];
    }

    async _loadLUT() {
        this.textures.lut = mixbox.lutTexture(this.gl);
        // mixbox.lutTexture 是模块级单例（同一 gl 全局只建一张），dispose 不能 deleteTexture
        // 否则下次 init 时 mixbox 缓存里的纹理 ID 已经失效，shader 采样得全 0，物理混色失效
        if (!this._externalTextures) this._externalTextures = new Set();
        this._externalTextures.add(this.textures.lut);
    }

    _bindLUT() {
        const gl = this.gl;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.textures.lut);
        gl.uniform1i(this.locations.mixbox_lut, 0);

        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.textures.canvas);
        gl.uniform1i(this.locations.u_canvasTexture, 1);

        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, this.currentBrushTexture);
        gl.uniform1i(this.locations.u_brushTexture, 2);
    }
}

window.MixboxWebGLPainter = MixboxWebGLPainter;
console.log('MixboxWebGLPainter 加载成功');
