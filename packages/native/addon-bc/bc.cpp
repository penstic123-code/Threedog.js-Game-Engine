// threedog_bc.node: RGBA8 image -> mip chain -> BC7 / BC5 / BC4 blocks (bc7enc + rgbcx, MIT or Unlicense).
// encodeTexture(rgba: Uint8Array, w, h, { format: 'bc7'|'bc5'|'bc4', srgb?: bool, normal?: bool }) -> { levels: [{ width, height, data: Buffer }] }
// Mips are made here (not in JS) because the filter depends on what the texels mean: colors average in linear light, normals are renormalized per level.
#include <napi.h>
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <mutex>
#include <string>
#include <thread>
#include <vector>
#include "bc7enc.h"
#include "rgbcx.h"

namespace {

struct Img { int w, h; std::vector<uint8_t> px; };   // RGBA8

float srgbToLin(uint8_t v) {   // exact sRGB EOTF, 256-entry table built once
  static float t[256]; static std::once_flag f;
  std::call_once(f, [] { for (int i = 0; i < 256; i++) { float c = i / 255.f; t[i] = c <= 0.04045f ? c / 12.92f : std::pow((c + 0.055f) / 1.055f, 2.4f); } });
  return t[v];
}
uint8_t linToSrgb(float c) {
  c = std::min(1.f, std::max(0.f, c));
  float s = c <= 0.0031308f ? c * 12.92f : 1.055f * std::pow(c, 1 / 2.4f) - 0.055f;
  return (uint8_t)(s * 255.f + 0.5f);
}

// Next mip: 2x2 box (clamped at odd edges). srgb: RGB averaged in linear light (alpha always linear). normal: xyz decoded, averaged, renormalized.
Img downsample(const Img& s, bool srgb, bool normal) {
  Img d{ std::max(1, s.w / 2), std::max(1, s.h / 2), {} };
  d.px.resize((size_t)d.w * d.h * 4);
  for (int y = 0; y < d.h; y++) for (int x = 0; x < d.w; x++) {
    int x0 = std::min(s.w - 1, x * 2), x1 = std::min(s.w - 1, x * 2 + 1), y0 = std::min(s.h - 1, y * 2), y1 = std::min(s.h - 1, y * 2 + 1);
    const uint8_t* p[4] = { &s.px[((size_t)y0 * s.w + x0) * 4], &s.px[((size_t)y0 * s.w + x1) * 4], &s.px[((size_t)y1 * s.w + x0) * 4], &s.px[((size_t)y1 * s.w + x1) * 4] };
    uint8_t* o = &d.px[((size_t)y * d.w + x) * 4];
    if (normal) {
      float v[3] = { 0, 0, 0 };
      for (auto q : p) for (int c = 0; c < 3; c++) v[c] += q[c] / 127.5f - 1.f;
      float len = std::sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
      if (len < 1e-6f) { v[0] = 0; v[1] = 0; v[2] = 1; len = 1; }
      for (int c = 0; c < 3; c++) o[c] = (uint8_t)std::min(255.f, std::max(0.f, (v[c] / len * 0.5f + 0.5f) * 255.f + 0.5f));
    } else {
      for (int c = 0; c < 3; c++) {
        if (srgb) o[c] = linToSrgb((srgbToLin(p[0][c]) + srgbToLin(p[1][c]) + srgbToLin(p[2][c]) + srgbToLin(p[3][c])) * 0.25f);
        else o[c] = (uint8_t)((p[0][c] + p[1][c] + p[2][c] + p[3][c] + 2) / 4);
      }
    }
    o[3] = (uint8_t)((p[0][3] + p[1][3] + p[2][3] + p[3][3] + 2) / 4);
  }
  return d;
}

enum Fmt { BC7, BC5, BC4 };
size_t blockBytes(Fmt f) { return f == BC7 || f == BC5 ? 16 : 8; }

// Encodes one level; block rows are split over threads. Edge blocks past the image repeat the last texel (clamp), so a 2x2 or 1x1 mip still fills a 4x4 block.
std::vector<uint8_t> encodeLevel(const Img& im, Fmt fmt, bool srgb) {
  int bw = (im.w + 3) / 4, bh = (im.h + 3) / 4;
  size_t bb = blockBytes(fmt);
  std::vector<uint8_t> out((size_t)bw * bh * bb);
  bc7enc_compress_block_params prm;
  bc7enc_compress_block_params_init(&prm);
  if (srgb) bc7enc_compress_block_params_init_perceptual_weights(&prm); else bc7enc_compress_block_params_init_linear_weights(&prm);
  // shortcut: fixed quality (all modes, uber 0, 64 partitions), no per-texture tuning; raise m_uber_level when bake time allows
  prm.m_uber_level = 0;
  auto rows = [&](int y0, int y1) {
    uint8_t blk[64];
    for (int by = y0; by < y1; by++) for (int bx = 0; bx < bw; bx++) {
      for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++) {
        int x = std::min(im.w - 1, bx * 4 + i), y = std::min(im.h - 1, by * 4 + j);
        memcpy(blk + (j * 4 + i) * 4, &im.px[((size_t)y * im.w + x) * 4], 4);
      }
      void* dst = &out[((size_t)by * bw + bx) * bb];
      if (fmt == BC7) bc7enc_compress_block(dst, blk, &prm);
      else if (fmt == BC5) rgbcx::encode_bc5(dst, blk, 0, 1, 4);
      else rgbcx::encode_bc4(dst, blk, 4);
    }
  };
  unsigned n = std::max(1u, std::min(std::thread::hardware_concurrency(), (unsigned)bh));
  if ((size_t)bw * bh < 256) n = 1;   // tiny mips: thread start costs more than the work
  std::vector<std::thread> th;
  for (unsigned t = 0; t < n; t++) th.emplace_back(rows, (int)((int64_t)bh * t / n), (int)((int64_t)bh * (t + 1) / n));
  for (auto& t : th) t.join();
  return out;
}

Napi::Value EncodeTexture(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 4 || !info[0].IsTypedArray() || !info[1].IsNumber() || !info[2].IsNumber() || !info[3].IsObject())
    { Napi::TypeError::New(env, "encodeTexture(rgba: Uint8Array, width, height, { format, srgb, normal })").ThrowAsJavaScriptException(); return env.Null(); }
  auto arr = info[0].As<Napi::Uint8Array>();
  int w = info[1].As<Napi::Number>().Int32Value(), h = info[2].As<Napi::Number>().Int32Value();
  if (w < 1 || h < 1 || arr.ByteLength() != (size_t)w * h * 4)
    { Napi::RangeError::New(env, "encodeTexture: rgba must be width*height*4 bytes (got " + std::to_string(arr.ByteLength()) + " for " + std::to_string(w) + "x" + std::to_string(h) + ")").ThrowAsJavaScriptException(); return env.Null(); }
  auto o = info[3].As<Napi::Object>();
  std::string f = o.Get("format").IsString() ? o.Get("format").As<Napi::String>().Utf8Value() : "";
  Fmt fmt;
  if (f == "bc7") fmt = BC7; else if (f == "bc5") fmt = BC5; else if (f == "bc4") fmt = BC4;
  else { Napi::TypeError::New(env, "encodeTexture: format must be 'bc7', 'bc5' or 'bc4' (got '" + f + "')").ThrowAsJavaScriptException(); return env.Null(); }   // Throw 之后必须 return，否则 fmt 未初始化
  bool srgb = o.Get("srgb").ToBoolean(), normal = o.Get("normal").ToBoolean();

  static std::once_flag once;
  std::call_once(once, [] { bc7enc_compress_block_init(); rgbcx::init(); });

  Img cur{ w, h, std::vector<uint8_t>(arr.Data(), arr.Data() + arr.ByteLength()) };
  auto levels = Napi::Array::New(env);
  for (uint32_t i = 0;; i++) {
    auto data = encodeLevel(cur, fmt, srgb);
    auto lv = Napi::Object::New(env);
    lv.Set("width", cur.w); lv.Set("height", cur.h);
    lv.Set("data", Napi::Buffer<uint8_t>::Copy(env, data.data(), data.size()));
    levels.Set(i, lv);
    if (cur.w == 1 && cur.h == 1) break;
    cur = downsample(cur, srgb, normal);
  }
  auto res = Napi::Object::New(env);
  res.Set("levels", levels);
  return res;
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("encodeTexture", Napi::Function::New(env, EncodeTexture));
  exports.Set("version", Napi::String::New(env, "bc7enc_rdo+rgbcx 1"));   // bumped by hand when the encoder or its settings change: part of the bake cache key
  return exports;
}
}  // namespace
NODE_API_MODULE(threedog_bc, Init)
