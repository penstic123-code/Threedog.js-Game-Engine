// Graphics pipeline creation using the global SM 6.6 bindless root signature.
#include "common.h"
using namespace nvrhi;

static Format vertexFormat(const std::string& f) {
    static const std::map<std::string, Format> m = {
        {"float32", Format::R32_FLOAT}, {"float32x2", Format::RG32_FLOAT}, {"float32x3", Format::RGB32_FLOAT}, {"float32x4", Format::RGBA32_FLOAT},
        {"uint32", Format::R32_UINT}, {"uint32x2", Format::RG32_UINT}, {"uint32x3", Format::RGB32_UINT}, {"uint32x4", Format::RGBA32_UINT},
        {"sint32", Format::R32_SINT}, {"sint32x2", Format::RG32_SINT}, {"sint32x3", Format::RGB32_SINT}, {"sint32x4", Format::RGBA32_SINT},
        {"uint8x2", Format::RG8_UINT}, {"uint8x4", Format::RGBA8_UINT}, {"sint8x2", Format::RG8_SINT}, {"sint8x4", Format::RGBA8_SINT},
        {"unorm8x2", Format::RG8_UNORM}, {"unorm8x4", Format::RGBA8_UNORM}, {"snorm8x2", Format::RG8_SNORM}, {"snorm8x4", Format::RGBA8_SNORM},
        {"uint16x2", Format::RG16_UINT}, {"uint16x4", Format::RGBA16_UINT}, {"sint16x2", Format::RG16_SINT}, {"sint16x4", Format::RGBA16_SINT},
        {"unorm16x2", Format::RG16_UNORM}, {"unorm16x4", Format::RGBA16_UNORM}, {"snorm16x2", Format::RG16_SNORM}, {"snorm16x4", Format::RGBA16_SNORM},
        {"float16x2", Format::RG16_FLOAT}, {"float16x4", Format::RGBA16_FLOAT}};
    auto it = m.find(f);
    if (it == m.end()) fail("vertex format '" + f + "'");
    return it->second;
}

static BlendFactor blendFactor(const std::string& f) {
    static const std::map<std::string, BlendFactor> m = {
        {"zero", BlendFactor::Zero}, {"one", BlendFactor::One}, {"src", BlendFactor::SrcColor}, {"one-minus-src", BlendFactor::InvSrcColor},
        {"src-alpha", BlendFactor::SrcAlpha}, {"one-minus-src-alpha", BlendFactor::InvSrcAlpha}, {"dst", BlendFactor::DstColor}, {"one-minus-dst", BlendFactor::InvDstColor},
        {"dst-alpha", BlendFactor::DstAlpha}, {"one-minus-dst-alpha", BlendFactor::InvDstAlpha}, {"src-alpha-saturated", BlendFactor::SrcAlphaSaturate},
        {"constant", BlendFactor::ConstantColor}, {"one-minus-constant", BlendFactor::InvConstantColor}};
    auto it = m.find(f);
    if (it == m.end()) fail("blend factor '" + f + "'");
    return it->second;
}

static BlendOp blendOp(const std::string& f) {
    static const std::map<std::string, BlendOp> m = {{"add", BlendOp::Add}, {"subtract", BlendOp::Subtract}, {"reverse-subtract", BlendOp::ReverseSubtract}, {"min", BlendOp::Min}, {"max", BlendOp::Max}};
    auto it = m.find(f);
    if (it == m.end()) fail("blend op '" + f + "'");
    return it->second;
}

SamplerAddressMode samplerAddressMode(const std::string& s) {
    if (s == "repeat") return SamplerAddressMode::Wrap;
    if (s == "mirror-repeat") return SamplerAddressMode::Mirror;
    if (s == "clamp-to-edge") return SamplerAddressMode::Clamp;
    fail("sampler address mode '" + s + "'");
}

ComparisonFunc comparisonFunc(const std::string& f) {
    static const std::map<std::string, ComparisonFunc> m = {
        {"never", ComparisonFunc::Never}, {"less", ComparisonFunc::Less}, {"equal", ComparisonFunc::Equal}, {"less-equal", ComparisonFunc::LessOrEqual},
        {"greater", ComparisonFunc::Greater}, {"not-equal", ComparisonFunc::NotEqual}, {"greater-equal", ComparisonFunc::GreaterOrEqual}, {"always", ComparisonFunc::Always}};
    auto it = m.find(f);
    if (it == m.end()) fail("compare function '" + f + "'");
    return it->second;
}

static StencilOp stencilOp(const std::string& f) {
    static const std::map<std::string, StencilOp> m = {
        {"keep", StencilOp::Keep}, {"zero", StencilOp::Zero}, {"replace", StencilOp::Replace},
        {"invert", StencilOp::Invert}, {"increment-clamp", StencilOp::IncrementAndClamp},
        {"decrement-clamp", StencilOp::DecrementAndClamp}, {"increment-wrap", StencilOp::IncrementAndWrap},
        {"decrement-wrap", StencilOp::DecrementAndWrap}};
    auto it = m.find(f);
    if (it == m.end()) fail("stencil op '" + f + "'");
    return it->second;
}

static std::string optStr(const Napi::Value& v, const char* def) {
    return v.IsString() ? v.As<Napi::String>().Utf8Value() : std::string(def);
}

Napi::Value CreatePipeline(const Napi::CallbackInfo& i) {
    auto o = i[0].As<Napi::Object>();
    GraphicsPipelineDesc d;
    d.VS = get<IShader>((uint32_t)num(at(o, "vs")));
    if (at(o, "fs").IsNumber()) d.PS = get<IShader>((uint32_t)num(at(o, "fs")));
    d.bindingLayouts = { g_pushLayout, g_resLayout, g_sampLayout };

    std::vector<VertexAttributeDesc> attrs;   // semantic "LOC<n>X": D3D12 input layouts always start semantic index at 0, so each location gets its own name
    auto vb = at(o, "vertexBuffers").As<Napi::Array>();
    for (uint32_t b = 0; b < vb.Length(); b++) {
        auto e = vb.Get(b).As<Napi::Object>(); auto as = at(e, "attributes").As<Napi::Array>();
        for (uint32_t k = 0; k < as.Length(); k++) {
            auto a = as.Get(k).As<Napi::Object>(); VertexAttributeDesc v;
            v.name = "LOC" + std::to_string((uint32_t)num(at(a, "shaderLocation"))) + "X"; v.format = vertexFormat(str(at(a, "format"))); v.bufferIndex = b;
            v.offset = (uint32_t)num(at(a, "offset")); v.elementStride = (uint32_t)num(at(e, "arrayStride")); v.isInstanced = optStr(at(e, "stepMode"), "vertex") == "instance";
            attrs.push_back(v);
        }
    }
    if (attrs.size() > c_MaxVertexAttributes) fail("too many vertex attributes (max 16)");
    d.inputLayout = g_nv->createInputLayout(attrs.data(), (uint32_t)attrs.size());
    if (!attrs.empty() && !d.inputLayout) fail("createInputLayout failed");

    auto pr = at(o, "primitive").As<Napi::Object>();
    std::string topo = optStr(at(pr, "topology"), "triangle-list"), cull = optStr(at(pr, "cullMode"), "none");
    d.primType = topo == "triangle-list" ? PrimitiveType::TriangleList : topo == "triangle-strip" ? PrimitiveType::TriangleStrip
               : topo == "line-list" ? PrimitiveType::LineList : topo == "line-strip" ? PrimitiveType::LineStrip
               : topo == "point-list" ? PrimitiveType::PointList : (fail("topology '" + topo + "'"), PrimitiveType::TriangleList);
    d.renderState.rasterState.cullMode = cull == "none" ? RasterCullMode::None : cull == "front" ? RasterCullMode::Front : RasterCullMode::Back;
    d.renderState.rasterState.frontCounterClockwise = optStr(at(pr, "frontFace"), "ccw") == "ccw";
    d.renderState.rasterState.depthClipEnable = true;
    d.renderState.rasterState.scissorEnable = true;
    if (at(o, "depthBias").IsNumber()) d.renderState.rasterState.depthBias = (int)num(at(o, "depthBias"));
    if (at(o, "depthBiasSlopeScale").IsNumber()) d.renderState.rasterState.slopeScaledDepthBias = (float)num(at(o, "depthBiasSlopeScale"));

    FramebufferInfo fi;
    if (at(o, "sampleCount").IsNumber()) fi.sampleCount = std::max<uint32_t>(1, (uint32_t)num(at(o, "sampleCount")));
    d.renderState.rasterState.multisampleEnable = fi.sampleCount > 1;
    auto ts = at(o, "targets").As<Napi::Array>();
    if (ts.Length() > c_MaxRenderTargets) fail("too many render targets (max 8)");
    for (uint32_t k = 0; k < ts.Length(); k++) {
        auto t = ts.Get(k).As<Napi::Object>(); fi.addColorFormat(textureFormat(str(at(t, "format"))));
        auto& rt = d.renderState.blendState.targets[k]; rt.colorWriteMask = (ColorMask)(uint32_t)num(at(t, "writeMask"));
        auto bl = at(t, "blend");
        if (bl.IsObject()) {
            auto b = bl.As<Napi::Object>(); auto c = at(b, "color").As<Napi::Object>(), a = at(b, "alpha").As<Napi::Object>();
            rt.blendEnable = true; rt.blendOp = blendOp(optStr(at(c, "operation"), "add")); rt.srcBlend = blendFactor(optStr(at(c, "srcFactor"), "one")); rt.destBlend = blendFactor(optStr(at(c, "dstFactor"), "zero"));
            rt.blendOpAlpha = blendOp(optStr(at(a, "operation"), "add")); rt.srcBlendAlpha = blendFactor(optStr(at(a, "srcFactor"), "one")); rt.destBlendAlpha = blendFactor(optStr(at(a, "dstFactor"), "zero"));
        }
    }
    if (at(o, "alphaToCoverage").IsBoolean()) d.renderState.blendState.alphaToCoverageEnable = at(o, "alphaToCoverage").As<Napi::Boolean>().Value();
    auto& ds = d.renderState.depthStencilState;
    if (at(o, "depthFormat").IsString()) {
        fi.setDepthFormat(textureFormat(str(at(o, "depthFormat"))));
        ds.depthTestEnable = true; ds.depthWriteEnable = at(o, "depthWrite").As<Napi::Boolean>().Value(); ds.depthFunc = comparisonFunc(optStr(at(o, "depthCompare"), "always"));
    } else ds.depthTestEnable = ds.depthWriteEnable = false;
    if (at(o, "stencil").IsObject()) {
        auto st = at(o, "stencil").As<Napi::Object>();
        ds.stencilEnable = true;
        if (at(st, "readMask").IsNumber()) ds.stencilReadMask = (uint8_t)num(at(st, "readMask"));
        if (at(st, "writeMask").IsNumber()) ds.stencilWriteMask = (uint8_t)num(at(st, "writeMask"));
        if (at(st, "ref").IsNumber()) ds.stencilRefValue = (uint8_t)num(at(st, "ref"));
        auto loadFace = [](const Napi::Value& v, DepthStencilState::StencilOpDesc& out) {
            if (!v.IsObject()) return;
            auto f = v.As<Napi::Object>();
            out.stencilFunc = comparisonFunc(optStr(at(f, "compare"), "always"));
            out.failOp = stencilOp(optStr(at(f, "failOp"), "keep"));
            out.depthFailOp = stencilOp(optStr(at(f, "depthFailOp"), "keep"));
            out.passOp = stencilOp(optStr(at(f, "passOp"), "keep"));
        };
        loadFace(at(st, "front"), ds.frontFaceStencil);
        loadFace(at(st, "back"), ds.backFaceStencil);
    }

    auto pso = g_nv->createGraphicsPipeline(d, fi);
    if (!pso) { dumpDebug(); fail("createGraphicsPipeline failed"); }
    return Napi::Number::New(i.Env(), put(pso, HandleKind::GraphicsPipeline));
}

IGraphicsPipeline* fullscreenPipeline(FullscreenPass& p, const char* name, const BindingLayoutDesc& layoutDesc,
                                      const char* psSrc, Format targetFormat, bool depthTarget) {
    const std::string n = name;
    if (!p.layout) {
        p.layout = g_nv->createBindingLayout(layoutDesc);
        if (!p.layout) fail("createBindingLayout(" + n + ") failed");
        const char* vsSrc = R"(
float4 main(uint id : SV_VertexID) : SV_Position {
    float2 p = float2((id << 1) & 2, id & 2);
    return float4(p * float2(2.0, -2.0) + float2(-1.0, 1.0), 0.0, 1.0);
})";
        auto vsBin = compileHlsl(vsSrc, "main", "vs_6_6");
        auto psBin = compileHlsl(psSrc, "main", "ps_6_6");
        p.vs = g_nv->createShader(ShaderDesc(ShaderType::Vertex), vsBin.data(), vsBin.size());
        p.ps = g_nv->createShader(ShaderDesc(ShaderType::Pixel), psBin.data(), psBin.size());
        if (!p.vs || !p.ps) fail("createShader(" + n + ") failed");
    }
    auto& pso = p.pso[(int)targetFormat];
    if (!pso) {
        GraphicsPipelineDesc pd;
        pd.VS = p.vs; pd.PS = p.ps;
        pd.bindingLayouts = { p.layout };
        pd.primType = PrimitiveType::TriangleList;
        pd.renderState.rasterState.cullMode = RasterCullMode::None;
        pd.renderState.depthStencilState.depthTestEnable = depthTarget;
        pd.renderState.depthStencilState.depthWriteEnable = depthTarget;
        pd.renderState.depthStencilState.depthFunc = ComparisonFunc::Always;
        FramebufferInfo fi;
        if (depthTarget) fi.setDepthFormat(targetFormat); else fi.addColorFormat(targetFormat);
        pso = g_nv->createGraphicsPipeline(pd, fi);
        if (!pso) fail("createGraphicsPipeline(" + n + ") failed");
    }
    return pso.Get();
}
