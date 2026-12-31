// N-API addon for the data world: LoadLibrary DLLs compiled from systems and run them in parallel over SharedArrayBuffer columns.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <napi.h>
#include <uv.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <climits>
#include <condition_variable>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <system_error>
#include <thread>
#include <vector>

using RunFn = void (*)(void** cols, const int32_t* mask, int32_t req, int start, int end, float dt, const double* params, uint32_t seed, uint32_t tick);
using AbiCountFn = int32_t (*)();
using AbiColTypeFn = int32_t (*)(int32_t idx);

struct LoadedDll {
  HMODULE mod = nullptr;
  RunFn fn = nullptr;
  int32_t expectedCols = -1;
  int32_t expectedParams = -1;
  std::vector<napi_typedarray_type> colTypes;
  int parallelAt = INT_MAX;
};

struct Job {
  RunFn fn = nullptr;
  void** cols = nullptr;
  const int32_t* mask = nullptr;
  int32_t req = 0;
  int count = 0;
  float dt = 0.0f;
  const double* params = nullptr;
  uint32_t seed = 0;
  uint32_t tick = 0;
  int first = 0;
  int chunk = 0;

  void range(int start, int end) const {
    if (start < end) fn(cols, mask, req, start, end, dt, params, seed, tick);
  }

  void partition(int id) const {
    const int64_t start = first + int64_t(id) * chunk;
    if (start < count) range(static_cast<int>(start), static_cast<int>(std::min<int64_t>(start + chunk, count)));
  }
};

class ThreadPool {
public:
  explicit ThreadPool(int totalThreads) : total_(std::max(1, totalThreads)) {}

  ~ThreadPool() { shutdown(); }

  void shutdown() {
    {
      std::lock_guard<std::mutex> lk(mu_);
      if (stop_) return;
      stop_ = true;
      gen_++;
    }
    for (size_t i = 0; i < threads_.size(); ++i) wake_[i].notify_one();
    for (auto& t : threads_) {
      if (t.joinable()) t.join();
    }
    threads_.clear();
  }

  int threadCount() const { return total_; }
  size_t workerCount() const { return threads_.size(); }

  int lastWorkers() const { return lastWorkers_; }

  void run(Job& j, LoadedDll& kernel, int workerLimit) {
    lastWorkers_ = 0;
    const int requested = std::min(total_ - 1, workerLimit);
    if (requested <= 0 || j.count < 4096) return j.range(0, j.count);

    // Once this kernel justified a broadcast, identical or larger jobs can
    // dispatch immediately. Smaller jobs may still be cheaper on the caller.
    if (j.count < kernel.parallelAt) {
      // Time useful work, never a speculative replay. Keep the original row
      // indices for masks and seeded kernels. A broadcast and barrier on the
      // reference host cost 60-100 us even for a trivial kernel.
      using Clock = std::chrono::steady_clock;
      constexpr int probeRows = 256;
      constexpr double dispatchUs = 80.0;
      // Confirm on a second block before remembering a threshold. A cold
      // page or one interruption must not pin a light kernel to the pool.
      for (int probe = 0; probe < 2; ++probe) {
        const auto start = Clock::now();
        j.range(j.first, j.first + probeRows);
        j.first += probeRows;
        const auto elapsed = std::chrono::duration<double, std::micro>(Clock::now() - start).count();
        if (elapsed * (j.count - j.first) < dispatchUs * probeRows) return j.range(j.first, j.count);
      }
      kernel.parallelAt = j.count;
    }

    // Only the owning JS thread submits jobs. Grow lazily, without changing
    // the environment's capacity or retiring workers between worlds.
    if (threads_.empty()) {
      threads_.reserve(total_ - 1);
      wake_ = std::make_unique<std::condition_variable[]>(total_ - 1);
    }
    while (static_cast<int>(threads_.size()) < requested) {
      const int id = static_cast<int>(threads_.size()) + 1;
      try {
        threads_.emplace_back([this, id]() { workerLoop(id); });
      } catch (const std::system_error&) {
        // Never wait for a participant that could not start.
        total_ = id;
        break;
      }
    }
    lastWorkers_ = std::min(requested, static_cast<int>(threads_.size()));
    if (!lastWorkers_) return j.range(j.first, j.count);

    j.chunk = 1 + (j.count - j.first - 1) / (lastWorkers_ + 1);
    {
      std::lock_guard<std::mutex> lk(mu_);
      job_ = j;
      active_ = lastWorkers_;
      remaining_.store(lastWorkers_, std::memory_order_relaxed);
      gen_++;
    }
    for (int i = 0; i < lastWorkers_; ++i) wake_[i].notify_one();

    j.partition(0);

    if (remaining_.load(std::memory_order_acquire) > 0) {
      std::unique_lock<std::mutex> lk(doneMu_);
      doneCv_.wait(lk, [this]() { return remaining_.load(std::memory_order_acquire) == 0; });
    }
  }

private:
  void workerLoop(int id) {
    uint64_t seen = 0;
    while (true) {
      Job j;
      {
        std::unique_lock<std::mutex> lk(mu_);
        // A spare can miss several generations. Neither a spurious wake nor
        // starting during pool growth may consume a previous job's pointers.
        wake_[id - 1].wait(lk, [this, seen, id]() { return stop_ || (id <= active_ && gen_ != seen); });
        if (stop_) return;
        seen = gen_;
        j = job_;
      }
      j.partition(id);
      if (remaining_.fetch_sub(1, std::memory_order_acq_rel) == 1) {
        std::lock_guard<std::mutex> lk(doneMu_);
        doneCv_.notify_one();
      }
    }
  }

  int total_;
  int lastWorkers_ = 0;
  std::vector<std::thread> threads_;
  std::mutex mu_;
  int active_ = 0;
  std::unique_ptr<std::condition_variable[]> wake_;
  std::mutex doneMu_;
  std::condition_variable doneCv_;
  uint64_t gen_ = 0;
  bool stop_ = false;
  Job job_;
  std::atomic<int> remaining_{0};
};

struct AddonState {
  ThreadPool pool;
  std::vector<LoadedDll> dlls;
  AddonState() : pool(static_cast<int>(uv_available_parallelism())) {}
  ~AddonState() {
    pool.shutdown();
    for (auto& d : dlls) {
      if (d.mod) FreeLibrary(d.mod);
    }
  }
};

static std::wstring utf8ToWide(const std::string& s) {
  if (s.empty()) return {};
  int len = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
  std::wstring out(len, L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), out.data(), len);
  return out;
}

static const char* typedArrayName(napi_typedarray_type t) {
  switch (t) {
    case napi_int8_array: return "Int8Array";
    case napi_uint8_array: return "Uint8Array";
    case napi_uint8_clamped_array: return "Uint8ClampedArray";
    case napi_int16_array: return "Int16Array";
    case napi_uint16_array: return "Uint16Array";
    case napi_int32_array: return "Int32Array";
    case napi_uint32_array: return "Uint32Array";
    case napi_float32_array: return "Float32Array";
    case napi_float64_array: return "Float64Array";
    case napi_bigint64_array: return "BigInt64Array";
    case napi_biguint64_array: return "BigUint64Array";
    default: return "TypedArray";
  }
}

static bool abiCodeToNapiType(int32_t code, napi_typedarray_type* out) {
  switch (code) {
    case 1: *out = napi_float32_array; return true;
    case 2: *out = napi_float64_array; return true;
    case 3: *out = napi_int32_array; return true;
    case 4: *out = napi_uint32_array; return true;
    case 5: *out = napi_uint8_array; return true;
    default: return false;
  }
}

// Returns the data pointer of a TypedArray, or throws when val is not one, has the wrong element type, or holds fewer than minElems elements.
// Why: a bad pointer, wrong element width, or short column/params array would read/write out of bounds in compiled C++.
static void* getTypedArrayPtr(
  napi_env env,
  napi_value val,
  size_t minElems,
  const char* what,
  bool checkType = false,
  napi_typedarray_type expectedType = napi_uint8_array
) {
  napi_typedarray_type type;
  size_t length = 0;
  void* data = nullptr;
  napi_status st = napi_get_typedarray_info(env, val, &type, &length, &data, nullptr, nullptr);
  if (st != napi_ok) { // an empty array may legitimately have a null data pointer
    throw Napi::Error::New(env, std::string("exec: ") + what + " is not a TypedArray");
  }
  if (checkType && type != expectedType) {
    throw Napi::Error::New(
      env,
      std::string("exec: ") + what + " expected " + typedArrayName(expectedType) + ", got " + typedArrayName(type)
    );
  }
  if (length < minElems) {
    throw Napi::Error::New(env, std::string("exec: ") + what + " has " + std::to_string(length) + " elements, need at least " + std::to_string(minElems));
  }
  return data;
}

static Napi::Value LoadDll(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  auto* state = static_cast<AddonState*>(info.Data());
  if (info.Length() < 1 || !info[0].IsString()) {
    throw Napi::TypeError::New(env, "load: expected DLL path string");
  }
  std::string path = info[0].As<Napi::String>().Utf8Value();
  std::wstring wpath = utf8ToWide(path);

  HMODULE mod = LoadLibraryW(wpath.c_str());
  if (!mod) {
    throw Napi::Error::New(env, "LoadLibraryW failed for " + path + " (err=" + std::to_string(GetLastError()) + ")");
  }
  auto fn = reinterpret_cast<RunFn>(GetProcAddress(mod, "run"));
  if (!fn) {
    FreeLibrary(mod);
    throw Napi::Error::New(env, "GetProcAddress('run') failed for " + path);
  }
  LoadedDll entry{mod, fn, -1, -1, {}};
  auto ncolFn = reinterpret_cast<AbiCountFn>(GetProcAddress(mod, "td_abi_ncol"));
  auto nparamsFn = reinterpret_cast<AbiCountFn>(GetProcAddress(mod, "td_abi_nparams"));
  auto colTypeFn = reinterpret_cast<AbiColTypeFn>(GetProcAddress(mod, "td_abi_col_type"));
  if (ncolFn) {
    int32_t expected = ncolFn();
    if (expected >= 0) {
      entry.expectedCols = expected;
      if (colTypeFn) {
        entry.colTypes.reserve(static_cast<size_t>(expected));
        for (int32_t i = 0; i < expected; i++) {
          napi_typedarray_type t = napi_uint8_array;
          const int32_t code = colTypeFn(i);
          if (!abiCodeToNapiType(code, &t)) {
            FreeLibrary(mod);
            throw Napi::Error::New(env, "load: unsupported td_abi_col_type code " + std::to_string(code) + " at column " + std::to_string(i));
          }
          entry.colTypes.push_back(t);
        }
      }
    }
  }
  if (nparamsFn) {
    int32_t expected = nparamsFn();
    if (expected >= 0) entry.expectedParams = expected;
  }
  int handle = static_cast<int>(state->dlls.size());
  state->dlls.push_back(std::move(entry));
  return Napi::Number::New(env, handle);
}

static void UnloadDll(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  auto* state = static_cast<AddonState*>(info.Data());
  if (info.Length() < 1 || !info[0].IsNumber()) {
    throw Napi::TypeError::New(env, "unload: expected numeric handle");
  }
  int handle = info[0].As<Napi::Number>().Int32Value();
  if (handle >= 0 && handle < static_cast<int>(state->dlls.size())) {
    auto& d = state->dlls[handle];
    if (d.mod) {
      FreeLibrary(d.mod);
      d.mod = nullptr;
      d.fn = nullptr;
      d.expectedCols = -1;
      d.expectedParams = -1;
      d.colTypes.clear();
    }
  }
}

static void ExecDll(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  auto* state = static_cast<AddonState*>(info.Data());
  if (info.Length() < 9 || !info[0].IsNumber() || !info[1].IsArray() || !info[3].IsNumber() || !info[4].IsNumber() || !info[5].IsNumber() || !info[7].IsNumber() || !info[8].IsNumber()) {
    throw Napi::Error::New(env, "exec: invalid argument types (expected handle, cols[], mask, req, count, dt, params, seed, tick)");
  }
  int handle = info[0].As<Napi::Number>().Int32Value();
  if (handle < 0 || handle >= static_cast<int>(state->dlls.size()) || !state->dlls[handle].fn) {
    throw Napi::Error::New(env, "Invalid native system handle");
  }
  auto& dll = state->dlls[handle];

  Napi::Array colsArr = info[1].As<Napi::Array>();
  uint32_t ncol = colsArr.Length();
  if (dll.expectedCols >= 0 && static_cast<int32_t>(ncol) < dll.expectedCols) {
    throw Napi::Error::New(env, "exec: expected at least " + std::to_string(dll.expectedCols) + " columns, got " + std::to_string(ncol));
  }
  void* stackCols[64];
  std::vector<void*> heapCols;
  void** colPtrs = stackCols;
  if (ncol > 64) {
    heapCols.resize(ncol);
    colPtrs = heapCols.data();
  }
  int count = info[4].As<Napi::Number>().Int32Value();
  if (count < 0) throw Napi::Error::New(env, "exec: count must not be negative");
  size_t n = static_cast<size_t>(count);
  for (uint32_t i = 0; i < ncol; i++) {
    bool checkColType = i < dll.colTypes.size();
    napi_typedarray_type expectedColType = checkColType ? dll.colTypes[i] : napi_uint8_array;
    colPtrs[i] = getTypedArrayPtr(env, colsArr.Get(i), n, ("column " + std::to_string(i)).c_str(), checkColType, expectedColType);
  }

  const auto* mask = static_cast<const int32_t*>(getTypedArrayPtr(env, info[2], n, "mask", true, napi_int32_array));
  int32_t req = info[3].As<Napi::Number>().Int32Value();
  float dt = info[5].As<Napi::Number>().FloatValue();

  size_t minParams = dll.expectedParams >= 0 ? static_cast<size_t>(dll.expectedParams) : 0;
  if (info.Length() >= 10 && info[9].IsNumber()) {
    int32_t explicitMin = info[9].As<Napi::Number>().Int32Value();
    if (explicitMin > 0 && static_cast<size_t>(explicitMin) > minParams) minParams = static_cast<size_t>(explicitMin);
  }
  const auto* params = static_cast<const double*>(getTypedArrayPtr(env, info[6], minParams, "params", true, napi_float64_array));
  uint32_t seed = info[7].As<Napi::Number>().Uint32Value();
  uint32_t tick = info[8].As<Napi::Number>().Uint32Value();

  Job j{dll.fn, colPtrs, mask, req, count, dt, params, seed, tick};
  // Argument ten is the legacy minimum params length. An omitted worker
  // limit retains full parallelism, zero executes only on the caller.
  const int limit = info.Length() > 10 && info[10].IsNumber() ? info[10].As<Napi::Number>().Int32Value() : INT_MAX;
  state->pool.run(j, dll, limit);
}

static Napi::Value GetThreadCount(const Napi::CallbackInfo& info) {
  auto* state = static_cast<AddonState*>(info.Data());
  return Napi::Number::New(info.Env(), state->pool.threadCount());
}

static Napi::Value GetWorkerCount(const Napi::CallbackInfo& info) {
  auto* state = static_cast<AddonState*>(info.Data());
  return Napi::Number::New(info.Env(), static_cast<double>(state->pool.workerCount()));
}

static Napi::Value GetLastWorkers(const Napi::CallbackInfo& info) {
  auto* state = static_cast<AddonState*>(info.Data());
  return Napi::Number::New(info.Env(), state->pool.lastWorkers());
}

static Napi::Object Init(Napi::Env env, Napi::Object exports) {
  auto* state = new AddonState();
  napi_add_env_cleanup_hook(env, [](void* arg) { delete static_cast<AddonState*>(arg); }, state);

  exports.Set("load", Napi::Function::New(env, LoadDll, "load", state));
  exports.Set("unload", Napi::Function::New(env, UnloadDll, "unload", state));
  exports.Set("exec", Napi::Function::New(env, ExecDll, "exec", state));
  exports.Set("threadCount", Napi::Function::New(env, GetThreadCount, "threadCount", state));
  exports.Set("workerCount", Napi::Function::New(env, GetWorkerCount, "workerCount", state));
  exports.Set("lastWorkers", Napi::Function::New(env, GetLastWorkers, "lastWorkers", state));
  return exports;
}

NODE_API_MODULE(data_core_native, Init)
